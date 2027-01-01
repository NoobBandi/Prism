//! `note_ai_start` / `note_ai_stop`: "Ask AI" on selected words of a note
//! (`prism_engine::note_ai`; the mock answers by itself). One at a time: a new
//! one ends the one before. The answer comes in `note_ai` events, see
//! `docs/BRIDGE.md`.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::EventSink;

/// Sends one `note_ai` event of the request it was made for.
pub type Send1 = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Default)]
pub struct NoteAi {
    going: Mutex<Option<(u64, tokio::task::AbortHandle)>>,
    count: AtomicU64,
}

impl NoteAi {
    /// `make` gives the work; what it returns is the last event.
    pub fn start<F: Future<Output = Value> + Send + 'static>(&self, sink: &EventSink, make: impl FnOnce(Send1) -> F) -> Value {
        let id = self.count.fetch_add(1, Ordering::Relaxed) + 1;
        let sink = sink.clone();
        let send: Send1 = Arc::new(move |mut e: Value| {
            e["type"] = "note_ai".into();
            e["id"] = id.into();
            sink(json!({ "thread_id": Value::Null, "event": e }));
        });
        let work = make(send.clone());
        let task = tokio::spawn(async move { send(work.await) });
        if let Some((_, before)) = self.going.lock().unwrap().replace((id, task.abort_handle())) {
            before.abort();
        }
        json!({ "id": id })
    }

    /// Dropping the work ends the request at the provider, too.
    pub fn stop(&self, args: &Value) -> Value {
        let mut going = self.going.lock().unwrap();
        if going.as_ref().is_some_and(|(id, _)| args.get("id").and_then(Value::as_u64) == Some(*id)) {
            going.take().unwrap().1.abort();
        }
        Value::Null
    }
}

/// The mock's answer, in pieces. A wish with "error" in it fails; one with a
/// question mark is answered, with a changed text too when it has "better" or
/// "錯字" in it; "三個" asks for new text; "untold" comes without its kind.
/// For a whole note, the task "fix" and "錯字" change single places: each "因該", "來不急" and "[]" in it.
pub async fn mock(args: Value, send: Send1) -> Value {
    let s = |k: &str| args[k].as_str().unwrap_or("").to_string();
    let (text, wish) = (s("text"), s("wish"));
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    if wish.contains("error") {
        return json!({ "t": "error", "error": { "code": "rate_limited", "message": "rate limited", "provider": s("provider") } });
    }
    let (own, whole) = (s("task") == "ask" && !wish.contains("untold"), args["whole"] == true);
    let question = own && wish.contains(['?', '？']);
    let both = question && ["better", "錯字"].iter().any(|w| wish.contains(w));
    if whole && (s("task") == "fix" || wish.contains("錯字")) {
        let mut edits: Vec<Value> = Vec::new();
        for line in text.lines() {
            for (from, to) in [("因該", "應該"), ("來不急", "來不及"), ("（刪）", "")] {
                edits.extend(line.matches(from).map(|_| json!({ "from": from, "to": to, "why": if to.is_empty() { "多餘" } else { "錯字" } })));
            }
        }
        let say = if edits.is_empty() { "沒有錯字。" } else if question { "有幾個錯字。" } else { "" };
        for n in 0..edits.len() {
            send(json!({ "t": "text", "say": say, "text": "", "kind": null, "edits": edits[..n] }));
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        }
        return json!({ "t": "done", "say": say, "text": "", "kind": null, "edits": edits, "cut": false, "usage": { "input_tokens": 420, "output_tokens": 30 } });
    }
    let say = if question { format!("在講「{}」。", text.chars().take(12).collect::<String>()) } else { String::new() };
    let kind = (own && (!question || both)).then_some(if whole || wish.contains("三個") { "new" } else { "change" });
    let answer = match s("task").as_str() {
        "shorter" => text.chars().take(text.chars().count().div_ceil(2)).collect(),
        "translate" => format!("({}) {text}", s("language")),
        "ask" if question && !both => String::new(),
        "ask" if wish.contains("三個") => "1. 甲\n2. 乙\n3. 丙".into(),
        "ask" if whole => format!("{text}\n\n{text}（{wish}）"),
        "ask" => format!("{text}（{wish}）"),
        _ => format!("{text}（改過）"),
    };
    let (said, all): (Vec<char>, Vec<char>) = (say.chars().collect(), answer.chars().collect());
    let total = said.len() + all.len();
    for n in (4..total).step_by((total / 80).max(4)) {
        let part = |c: &[char], n: usize| c[..n.min(c.len())].iter().collect::<String>();
        let k = kind.filter(|_| n > said.len());
        send(json!({ "t": "text", "say": part(&said, n), "text": part(&all, n.saturating_sub(said.len())), "kind": k }));
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    json!({ "t": "done", "say": say, "text": answer, "kind": kind, "cut": false, "usage": { "input_tokens": 420, "output_tokens": total } })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn one_at_a_time_and_only_the_one_that_is_meant_stops() {
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink: EventSink = {
            let seen = seen.clone();
            Arc::new(move |e| seen.lock().unwrap().push(e["event"].clone()))
        };
        let ai = NoteAi::default();
        let wait = |ms, word: &'static str| move |_: Send1| async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            json!({ "t": "done", "text": word })
        };
        ai.start(&sink, wait(30, "first"));
        assert_eq!(ai.start(&sink, wait(30, "second"))["id"], 2);
        ai.stop(&json!({ "id": 1 }));
        tokio::time::sleep(Duration::from_millis(120)).await;
        ai.start(&sink, wait(30, "third"));
        ai.stop(&json!({ "id": 3 }));
        tokio::time::sleep(Duration::from_millis(120)).await;
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert_eq!((&seen[0]["text"], &seen[0]["id"], &seen[0]["type"]), (&json!("second"), &json!(2), &json!("note_ai")));
    }
}

//! The composer's microphone: starts `prism-dictate` (the Mac's own speech
//! recognition, `app/src-tauri/dictate`) for each dictation and passes what it
//! hears to the page as `dictation` events. Where the program isn't there or
//! says it can't (another system, macOS before 26), the page has no microphone.

use crate::EventSink;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;

/// The last words are recognised within this after "stop".
const FINISH: Duration = Duration::from_secs(10);

pub fn handles(cmd: &str) -> bool {
    matches!(cmd, "dictation_status" | "dictation_start" | "dictation_stop" | "dictation_cancel")
}

/// How a dictation is to end.
enum End {
    Finish,
    Drop,
}

#[derive(Default)]
pub struct Dictation {
    /// The one that is going: a new one ends it.
    going: Mutex<Option<(u64, oneshot::Sender<End>)>>,
    count: AtomicU64,
}

/// Beside the app's own program; `PRISM_DICTATE` names another (tests).
fn program() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("PRISM_DICTATE") {
        return Some(p.into());
    }
    if !cfg!(target_os = "macos") {
        return None;
    }
    let p = std::env::current_exe().ok()?.with_file_name("prism-dictate");
    p.is_file().then_some(p)
}

fn helper(verb: &str, lang: &str) -> Option<Command> {
    let mut c = Command::new(program()?);
    c.args([verb, lang]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    Some(c)
}

impl Dictation {
    pub async fn call(&self, sink: &EventSink, cmd: &str, args: &Value) -> Result<Value, String> {
        let lang = args.get("lang").and_then(Value::as_str).filter(|l| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')).unwrap_or("en");
        match cmd {
            "dictation_status" => Ok(status(lang).await),
            "dictation_start" => self.start(sink, lang),
            "dictation_stop" => Ok(self.end(args, End::Finish)),
            _ => Ok(self.end(args, End::Drop)),
        }
    }

    fn start(&self, sink: &EventSink, lang: &str) -> Result<Value, String> {
        let mut child = helper("listen", lang).ok_or("dictation isn't available here")?.spawn().map_err(|e| e.to_string())?;
        let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else { return Err("no pipes to prism-dictate".into()) };
        let id = self.count.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        // (The one before it, if any: its sender goes, which drops it.)
        *self.going.lock().unwrap() = Some((id, tx));
        let sink = sink.clone();
        tokio::spawn(async move {
            let send = move |mut e: Value| {
                e["type"] = "dictation".into();
                e["id"] = id.into();
                sink(json!({ "thread_id": Value::Null, "event": e }));
            };
            run(child, input, BufReader::new(output), rx, Arc::new(send)).await;
        });
        Ok(json!({ "id": id }))
    }

    /// Only the dictation that is meant: a late click doesn't end the next one.
    fn end(&self, args: &Value, how: End) -> Value {
        let mut going = self.going.lock().unwrap();
        if going.as_ref().is_some_and(|(id, _)| args.get("id").and_then(Value::as_u64) == Some(*id)) {
            let _ = going.take().unwrap().1.send(how);
        }
        Value::Null
    }
}

async fn status(lang: &str) -> Value {
    let no = json!({ "available": false, "installed": false });
    let Some(mut c) = helper("status", lang) else { return no };
    match tokio::time::timeout(Duration::from_secs(10), c.output()).await {
        Ok(Ok(o)) if o.status.success() => serde_json::from_slice(&o.stdout).unwrap_or(no),
        _ => no,
    }
}

async fn run(mut child: Child, mut input: ChildStdin, output: BufReader<tokio::process::ChildStdout>, end: oneshot::Receiver<End>, send: Arc<dyn Fn(Value) + Send + Sync>) {
    let mut lines = output.lines();
    let mut ended = false;
    let late = tokio::time::sleep(Duration::from_secs(24 * 3600));
    tokio::pin!(late, end);
    loop {
        tokio::select! {
            how = &mut end, if !ended => {
                ended = true;
                if !matches!(how, Ok(End::Finish)) {
                    let _ = child.kill().await;
                    return;
                }
                let _ = input.write_all(b"stop\n").await;
                late.as_mut().reset(tokio::time::Instant::now() + FINISH);
            }
            () = &mut late => {
                let _ = child.kill().await;
                return send(json!({ "t": "error", "code": "failed", "message": "timed out" }));
            }
            line = lines.next_line() => {
                let Ok(Some(line)) = line else {
                    return send(json!({ "t": "error", "code": "failed", "message": "prism-dictate ended" }));
                };
                let Ok(e) = serde_json::from_str::<Value>(&line) else { continue };
                let last = matches!(e["t"].as_str(), Some("done" | "error"));
                send(e);
                if last {
                    let _ = child.kill().await;
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_dictation_from_start_to_end() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("helper");
        std::fs::write(&p, "#!/bin/sh\n[ $1 = status ] && { echo '{\"available\":true,\"installed\":true}'; exit; }\necho '{\"t\":\"ready\"}'\nread x\necho \"{\\\"t\\\":\\\"text\\\",\\\"final\\\":\\\"$2 $x\\\"}\"\necho '{\"t\":\"done\"}'\nsleep 60\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("PRISM_DICTATE", &p);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: EventSink = Arc::new(move |v| tx.send(v["event"].clone()).unwrap());
        let d = Dictation::default();
        let ask = |cmd: &'static str, a: Value| { let (d, sink) = (&d, &sink); async move { d.call(sink, cmd, &a).await.unwrap() } };
        assert_eq!(ask("dictation_status", json!({ "lang": "en" })).await["available"], true);
        // The first is dropped by the second; ending it late does nothing.
        assert_eq!(ask("dictation_start", json!({ "lang": "en" })).await["id"], 1);
        assert_eq!(ask("dictation_start", json!({ "lang": "en; rm x" })).await["id"], 2);
        ask("dictation_cancel", json!({ "id": 1 })).await;
        let mut got = vec![];
        while let Some(e) = rx.recv().await {
            if e["id"] == 2 && e["t"] == "ready" {
                ask("dictation_stop", json!({ "id": 2 })).await;
            }
            assert!(e["type"] == "dictation" && (e["id"] == 2 || e["t"] == "ready"), "{e}");
            if e["id"] == 2 {
                got.push(e["t"].as_str().unwrap().to_string());
                if e["t"] == "text" {
                    assert_eq!(e["final"], "en stop");
                }
                if e["t"] == "done" {
                    break;
                }
            }
        }
        assert_eq!(got, ["ready", "text", "done"]);
    }
}

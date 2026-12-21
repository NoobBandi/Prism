//! Searching what was said in conversations (⌘K): the person's messages and
//! the answers' text, not tool output or thinking. Pure functions over
//! [`SearchDoc`]s, so the engine can keep them cached per thread file and the
//! mock bridge can build them from its records.

use serde::{Deserialize, Serialize};

use crate::message::{Part, Role};
use crate::thread::ThreadRecord;

/// One place a query was found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub thread_id: String,
    pub title: String,
    /// RFC3339.
    pub updated_at: String,
    /// The group's name and id, for a group's conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    /// Index in the thread's `messages` of the message it was found in.
    pub message_index: usize,
    /// How many earlier messages of the thread also match (0 = the first).
    pub nth: usize,
    /// `user` or `assistant`.
    pub role: Role,
    /// Words around the match, on one line (`…` where cut).
    pub snippet: String,
    /// Where the match is in `snippet`, in characters (not bytes).
    pub mark_start: usize,
    pub mark_len: usize,
}

/// A conversation's searchable words.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SearchDoc {
    pub thread_id: String,
    pub title: String,
    pub updated_at: String,
    pub group: Option<String>,
    pub group_id: Option<String>,
    pub items: Vec<DocItem>,
}

/// One message's words: as written, and folded for matching (same characters, one for one).
#[derive(Debug, Clone, PartialEq)]
pub struct DocItem {
    pub message_index: usize,
    pub role: Role,
    pub text: String,
    folded: Vec<char>,
}

impl DocItem {
    pub fn new(message_index: usize, role: Role, text: String) -> Self {
        let folded = fold_chars(&text);
        Self { message_index, role, text, folded }
    }
}

/// A character folded for matching: lower case when that is one character
/// (so positions in the folded text are positions in the original).
fn fold_char(c: char) -> char {
    let mut l = c.to_lowercase();
    match (l.next(), l.next()) {
        (Some(x), None) => x,
        _ => c,
    }
}

fn fold_chars(s: &str) -> Vec<char> {
    s.chars().map(fold_char).collect()
}

/// The typed words of a composer message: `<attachment …>` blocks left out
/// (a whole attached file is not something the person said).
fn typed_words(text: &str) -> String {
    let mut out = Vec::new();
    let mut inside = false;
    for l in text.lines() {
        let t = l.trim();
        if inside {
            inside = t != "</attachment>";
            continue;
        }
        if t.starts_with("<attachment ") {
            inside = !t.ends_with("/>");
            continue;
        }
        out.push(l);
    }
    out.join("\n").trim().to_string()
}

impl SearchDoc {
    /// The words of a thread record: each user prompt (its typed words) and
    /// each answer's text. Compaction summaries, Keep-working wake messages
    /// and the summary's acknowledgement are not someone's words.
    pub fn from_record(rec: &ThreadRecord) -> Self {
        let mut items = Vec::new();
        for (i, m) in rec.messages.iter().enumerate() {
            let text: String = m
                .parts
                .iter()
                .filter_map(|p| match p {
                    Part::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            match m.role {
                Role::User => {
                    if text.starts_with("[Conversation summary]") || crate::persistent::is_wake_text(&text) {
                        continue;
                    }
                    let words = typed_words(&text);
                    if !words.is_empty() {
                        items.push(DocItem::new(i, Role::User, words));
                    }
                }
                Role::Assistant => {
                    if text.trim().is_empty() || text == "Understood. I will continue from this summary." {
                        continue;
                    }
                    items.push(DocItem::new(i, Role::Assistant, text));
                }
                _ => {}
            }
        }
        Self {
            thread_id: rec.id.clone(),
            title: rec.title.clone(),
            updated_at: rec.updated_at.clone(),
            group: rec.group.as_ref().map(|g| g.group.name.clone()),
            group_id: rec.group.as_ref().map(|g| g.group.id.clone()).filter(|id| !id.is_empty()),
            items,
        }
    }
}

/// Characters of context shown before and after a match.
const BEFORE: usize = 24;
const AFTER: usize = 64;

fn find(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// The words around `start..start+len` of `text`, on one line. Outside the
/// match, a table's `|` and its `---` rules are markup, not words: they go,
/// and runs of spaces become one. The match itself is kept as written, so
/// its length in the snippet is `len`.
fn snippet(text: &[char], start: usize, len: usize) -> (String, usize) {
    let from = start.saturating_sub(BEFORE);
    let to = (start + len + AFTER).min(text.len());
    let matched = start..start + len;
    let mut out: Vec<char> = Vec::new();
    let mut mark = 0;
    if from > 0 {
        out.push('…');
    }
    let mut i = from;
    while i < to {
        if i == start {
            mark = out.len();
            out.extend(text[matched.clone()].iter().map(|&c| if c.is_whitespace() { ' ' } else { c }));
            i = matched.end;
            continue;
        }
        let c = text[i];
        if c == '-' || c == ':' {
            let mut j = i;
            while j < to && !matched.contains(&j) && matches!(text[j], '-' | ':') {
                j += 1;
            }
            if j - i >= 3 && text[i..j].contains(&'-') {
                i = j;
                continue;
            }
        }
        let c = if c.is_whitespace() || c == '|' { ' ' } else { c };
        let after_space = matches!(out.last(), None | Some(' ') | Some('…'));
        if !(c == ' ' && after_space) {
            out.push(c);
        }
        i += 1;
    }
    while out.len() > mark + len && out.last() == Some(&' ') {
        out.pop();
    }
    if to < text.len() {
        out.push('…');
    }
    (out.into_iter().collect(), mark)
}

/// Search `docs` (newest conversations first is up to the caller) for
/// `query`, a phrase matched case-insensitively. At most `per_thread` hits
/// per conversation and `limit` in all, newest conversations first.
pub fn search_docs<'a>(docs: impl IntoIterator<Item = &'a SearchDoc>, query: &str, limit: usize, per_thread: usize) -> Vec<SearchHit> {
    let q = fold_chars(query.trim());
    if q.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut docs: Vec<&SearchDoc> = docs.into_iter().collect();
    docs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let mut out = Vec::new();
    for d in docs {
        let mut nth = 0;
        let mut mine = 0;
        for it in &d.items {
            let Some(at) = find(&it.folded, &q) else { continue };
            if mine < per_thread {
                let chars: Vec<char> = it.text.chars().collect();
                let (snippet, mark_start) = snippet(&chars, at, q.len());
                out.push(SearchHit {
                    thread_id: d.thread_id.clone(),
                    title: d.title.clone(),
                    updated_at: d.updated_at.clone(),
                    group: d.group.clone(),
                    group_id: d.group_id.clone(),
                    message_index: it.message_index,
                    nth,
                    role: it.role,
                    snippet,
                    mark_start,
                    mark_len: q.len(),
                });
                mine += 1;
                if out.len() >= limit {
                    return out;
                }
            }
            nth += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message::Message;

    fn rec(id: &str, updated: &str, messages: Vec<Message>) -> ThreadRecord {
        let json = format!(
            r#"{{"id": "{id}", "title": "T {id}", "cwd": "/w", "provider": "p", "model": "m",
            "effort": "medium", "mode": "build", "approval_policy": "always_ask",
            "created_at": "", "updated_at": "{updated}", "messages": []}}"#
        );
        let mut r: ThreadRecord = serde_json::from_str(&json).unwrap();
        r.messages = messages;
        r
    }

    #[test]
    fn finds_words_with_a_snippet_and_the_message() {
        let a = rec("a", "2026-12-01T00:00:00Z", vec![
            Message::user_text("How do I RUN TESTS here?\n<attachment name=\"x.txt\">\nrun tests inside the file\n</attachment>"),
            Message { role: Role::Assistant, parts: vec![Part::Reasoning { text: "run tests thinking".into(), signature: None }, Part::Text { text: "Use `cargo test` to run tests in every crate of the workspace, then read the summary line.".into() }], stats: None },
            Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: "c".into(), content: "run tests output".into(), is_error: false }], stats: None },
            Message::user_text("[Conversation summary] run tests"),
            Message::user_text("[Wake w1] run tests"),
        ]);
        let b = rec("b", "2026-12-05T00:00:00Z", vec![Message::user_text("測試怎麼跑？"), Message::assistant_text("用 cargo 跑測試就好。")]);
        let docs = [SearchDoc::from_record(&a), SearchDoc::from_record(&b)];

        let hits = search_docs(&docs, "run tests", 10, 3);
        assert_eq!(hits.len(), 2, "{hits:#?}");
        assert_eq!((hits[0].message_index, hits[0].nth, hits[0].role), (0, 0, Role::User));
        assert_eq!((hits[1].message_index, hits[1].nth, hits[1].role), (1, 1, Role::Assistant));
        // Case-insensitive; the mark is on the words as written.
        let s: Vec<char> = hits[0].snippet.chars().collect();
        let marked: String = s[hits[0].mark_start..hits[0].mark_start + hits[0].mark_len].iter().collect();
        assert_eq!(marked, "RUN TESTS");
        assert!(!hits[0].snippet.contains('\n'));
        // A long answer is cut around the match.
        let long = rec("c", "2026-12-06T00:00:00Z", vec![Message::assistant_text(format!("{} needle {}", "x".repeat(200), "y".repeat(200)))]);
        let docs2 = [SearchDoc::from_record(&long)];
        let h = &search_docs(&docs2, "NEEDLE", 5, 3)[0];
        assert!(h.snippet.starts_with('…') && h.snippet.ends_with('…'), "{}", h.snippet);
        let s: Vec<char> = h.snippet.chars().collect();
        assert_eq!(s[h.mark_start..h.mark_start + h.mark_len].iter().collect::<String>(), "needle");

        // Chinese, newest conversation first.
        let hits = search_docs(&docs, "測試", 10, 3);
        assert_eq!(hits.iter().map(|h| (h.thread_id.as_str(), h.message_index)).collect::<Vec<_>>(), [("b", 0), ("b", 1)]);
        // Limits: per thread and in all.
        assert_eq!(search_docs(&docs, "測試", 10, 1).len(), 1);
        assert_eq!(search_docs(&docs, "cargo", 1, 3).len(), 1);
        // Nothing for an empty query, a word that isn't there, thinking or tool output.
        assert!(search_docs(&docs, "  ", 10, 3).is_empty());
        assert!(search_docs(&docs, "thinking", 10, 3).is_empty());
        assert!(search_docs(&docs, "output", 10, 3).is_empty());
        assert!(search_docs(&docs, "inside the file", 10, 3).is_empty(), "attachments are not the person's words");
    }

    #[test]
    fn folding_keeps_positions() {
        // 'İ' lower-cases to two characters: kept as is, so offsets hold.
        let d = DocItem::new(0, Role::User, "İstanbul ÄBC".into());
        assert_eq!(d.folded.len(), d.text.chars().count());
        assert_eq!(find(&d.folded, &fold_chars("äbc")), Some(9));
    }

    #[test]
    fn table_markup_leaves_the_snippet() {
        let text = "| 項目 | vLLM 解碼 | CrocInfer 解碼 |\n| --- | :---: | ---: |\n| 提示 token | 1 | 2 |";
        let chars: Vec<char> = text.chars().collect();
        let at = text.chars().collect::<String>().find("CrocInfer").map(|b| text[..b].chars().count()).unwrap();
        let (s, mark) = snippet(&chars, at, 9);
        let got: Vec<char> = s.chars().collect();
        assert_eq!(got[mark..mark + 9].iter().collect::<String>(), "CrocInfer", "{s}");
        assert!(!s.contains('|') && !s.contains("---") && !s.contains("  "), "{s}");
        assert!(s.contains("vLLM 解碼 CrocInfer 解碼 提示 token 1 2"), "{s}");
    }
}

//! Compaction helpers (pure functions). The agent loop drives the process:
//! 1. [`trim_old_tool_outputs`] — cheap, no model call.
//! 2. If still too large (or forced): pick a [`choose_boundary`], summarize the
//!    older part with a model call built by [`summary_request`], then
//!    [`apply_summary`] to replace it with a single summary message.

use prism_protocol::{Message, ModelRequest, Part, Role};

use super::{estimate_message_tokens, estimate_text_tokens, truncate_output};

/// Prefix of the synthetic user message holding a conversation summary.
pub const SUMMARY_PREFIX: &str = "[Conversation summary] The earlier part of this conversation was compacted to save context. Summary:\n\n";
/// Acknowledgement inserted after the summary when the kept history starts with a user message
/// (keeps strict user/assistant alternation for picky chat templates).
pub const SUMMARY_ACK: &str = "Understood. I will continue from this summary.";
pub const TRIM_MARKER: &str = "[older tool output trimmed to save context]";

const TRIM_MIN_CHARS: usize = 400;
const TRIM_KEEP_CHARS: usize = 200;

/// Replace old, long tool results with a short stub. The newest tool outputs
/// totalling `protect_tokens` are left untouched. Returns whether anything
/// changed. Reasoning after the first change is dropped ([`drop_reasoning`]).
pub fn trim_old_tool_outputs(msgs: &mut [Message], protect_tokens: u64) -> bool {
    let first = trim_tool_outputs(msgs, protect_tokens);
    if let Some(i) = first {
        drop_reasoning(&mut msgs[i..]);
    }
    first.is_some()
}

/// Remove the reasoning (and the provider's verbatim copy, which carries it)
/// from assistant messages. Used on everything after an edit to the history:
/// Anthropic binds each thinking block to all that came before it, so after a
/// change those blocks would be refused; text and tool calls stay.
pub fn drop_reasoning(msgs: &mut [Message]) {
    for m in msgs.iter_mut().filter(|m| m.role == Role::Assistant) {
        m.parts.retain(|p| !matches!(p, Part::Reasoning { .. } | Part::Native { .. }));
    }
}

/// Trim old tool results; the index of the earliest message changed.
fn trim_tool_outputs(msgs: &mut [Message], protect_tokens: u64) -> Option<usize> {
    let mut seen = 0u64;
    let mut first = None;
    for (idx, m) in msgs.iter_mut().enumerate().rev() {
        if m.role != Role::Tool {
            continue;
        }
        for p in m.parts.iter_mut().rev() {
            if let Part::ToolResult { content, .. } = p {
                let t = estimate_text_tokens(content);
                seen += t;
                if seen <= protect_tokens
                    || content.len() < TRIM_MIN_CHARS
                    || content.ends_with(TRIM_MARKER)
                {
                    continue;
                }
                let head: String = content.chars().take(TRIM_KEEP_CHARS).collect();
                *content = format!("{head}\n…\n{TRIM_MARKER}");
                first = Some(idx);
            }
        }
    }
    first
}

/// Choose the index where the kept (recent) history starts. Everything before
/// it is summarized. Rules:
/// - never start at a `Tool` message (tool results stay with their calls);
/// - keep at most the last two user turns, and at most `keep_budget` tokens
///   (if even the latest step exceeds the budget, keep the latest step only);
/// - `None` if there is nothing to summarize.
pub fn choose_boundary(msgs: &[Message], keep_budget: u64) -> Option<usize> {
    if msgs.len() < 2 {
        return None;
    }
    let candidates: Vec<usize> = (1..msgs.len())
        .filter(|&i| matches!(msgs[i].role, Role::User | Role::Assistant))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    // Suffix token sums.
    let mut suffix = vec![0u64; msgs.len() + 1];
    for i in (0..msgs.len()).rev() {
        suffix[i] = suffix[i + 1] + estimate_message_tokens(&msgs[i]);
    }
    let earliest_fitting = candidates
        .iter()
        .copied()
        .find(|&i| suffix[i] <= keep_budget)
        .unwrap_or(*candidates.last().unwrap());
    let user_idx: Vec<usize> = (0..msgs.len())
        .filter(|&i| msgs[i].role == Role::User)
        .collect();
    if user_idx.len() < 2 && suffix[0] <= keep_budget {
        // A single turn that already fits: summarizing it would gain nothing.
        return None;
    }
    let mut boundary = earliest_fitting;
    if user_idx.len() >= 2 {
        let second_last = user_idx[user_idx.len() - 2];
        if second_last > 0 {
            boundary = boundary.max(second_last);
        }
    }
    if boundary == 0 {
        None
    } else {
        Some(boundary)
    }
}

/// Render messages as a plain-text transcript for the summarizer (tool outputs
/// shortened). If longer than `max_chars`, the oldest part is dropped.
pub fn render_transcript(msgs: &[Message], max_chars: usize) -> String {
    let mut out = String::new();
    for m in msgs {
        let who = match m.role {
            Role::System => "SYSTEM",
            Role::User => "USER",
            Role::Assistant => "ASSISTANT",
            Role::Tool => "TOOL",
        };
        for p in &m.parts {
            match p {
                Part::Text { text } => {
                    // Prism's own reminders to the model aren't part of the conversation.
                    if !text.trim().is_empty() && !text.starts_with("<system-reminder>") {
                        out.push_str(&format!("{who}: {}\n\n", text.trim()));
                    }
                }
                Part::Image { mime, .. } => out.push_str(&format!("{who}: [image {mime}]\n\n")),
                Part::Reasoning { .. } | Part::Native { .. } => {}
                Part::ToolCall {
                    name, arguments, ..
                } => {
                    let args = truncate_output(&arguments.to_string(), 600).0;
                    out.push_str(&format!("ASSISTANT called tool {name}({args})\n\n"));
                }
                Part::ToolResult {
                    content, is_error, ..
                } => {
                    let c = truncate_output(content, 1500).0;
                    let tag = if *is_error {
                        "TOOL ERROR"
                    } else {
                        "TOOL RESULT"
                    };
                    out.push_str(&format!("{tag}:\n{c}\n\n"));
                }
            }
        }
    }
    if out.len() > max_chars {
        let mut start = out.len() - max_chars;
        while !out.is_char_boundary(start) {
            start += 1;
        }
        out = format!(
            "[... oldest part of the transcript omitted ...]\n{}",
            &out[start..]
        );
    }
    out
}

const SUMMARY_SYSTEM: &str = "You compact the conversation history of a coding agent so it can continue its work with less context. \
Write a concise but complete summary in the same language and writing system as the user (Traditional Chinese stays Traditional Chinese). Include: the user's goals and requests (verbatim when short), \
important decisions and constraints, files read/created/modified (with paths) and what changed, commands run and their results, \
errors encountered and how they were resolved, and the current state / remaining next steps. \
Do not invent anything. Output only the summary.";

/// Build the summarization request for the older part of the history.
pub fn summary_request(model: &str, old: &[Message], max_transcript_chars: usize) -> ModelRequest {
    let transcript = render_transcript(old, max_transcript_chars);
    ModelRequest {
        model: model.to_string(),
        system: Some(SUMMARY_SYSTEM.to_string()),
        messages: vec![Message::user_text(format!(
            "<conversation>\n{transcript}</conversation>\n\nSummarize the conversation above following the instructions."
        ))],
        tools: vec![],
        effort: None,
        max_output_tokens: Some(4096),
        temperature: None,
        reasoning: None,
        compat: None,
        web_search: false,
        sampling: Default::default(),
        continue_final: false,
        conversation: None,
        paid_cache_writes: false,
    }
}

/// Replace `msgs[..boundary]` with one summary message. The kept turns lose
/// their reasoning: it was written with the full history before it.
pub fn apply_summary(msgs: &[Message], boundary: usize, summary: &str) -> Vec<Message> {
    let mut tail = msgs[boundary.min(msgs.len())..].to_vec();
    drop_reasoning(&mut tail);
    let mut out = Vec::with_capacity(tail.len() + 2);
    out.push(Message::user_text(format!(
        "{SUMMARY_PREFIX}{}",
        summary.trim()
    )));
    if tail.first().map(|m| m.role == Role::User).unwrap_or(false) {
        out.push(Message::assistant_text(SUMMARY_ACK));
    }
    out.extend(tail);
    out
}

/// How many messages at the start of `msgs` stand for a summarized part (0: none).
pub fn summary_len(msgs: &[Message]) -> usize {
    match msgs {
        [a, b, ..] if is_summary(a) && b.role == Role::Assistant && b.text() == SUMMARY_ACK => 2,
        [a, ..] if is_summary(a) => 1,
        _ => 0,
    }
}

/// Whether the message is a compaction summary.
pub fn is_summary(m: &Message) -> bool {
    m.role == Role::User && m.text().starts_with(SUMMARY_PREFIX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(id: &str) -> Message {
        Message {
            role: Role::Assistant,
            parts: vec![Part::ToolCall {
                id: id.into(),
                name: "read_file".into(),
                arguments: json!({"path": "a"}),
            }],
            stats: None,
        }
    }
    fn result(id: &str, content: &str) -> Message {
        Message {
            role: Role::Tool,
            parts: vec![Part::ToolResult {
                call_id: id.into(),
                content: content.into(),
                is_error: false,
            }],
            stats: None,
        }
    }

    fn history() -> Vec<Message> {
        let big = "x".repeat(4000);
        vec![
            Message::user_text("first task"),
            call("1"),
            result("1", &big),
            Message::assistant_text("done 1"),
            Message::user_text("second task"),
            call("2"),
            result("2", &big),
            Message::assistant_text("done 2"),
            Message::user_text("third task"),
            call("3"),
            result("3", &big),
        ]
    }

    #[test]
    fn trim_protects_recent() {
        let mut h = history();
        assert!(trim_old_tool_outputs(&mut h, 1500));
        let content = |m: &Message| match &m.parts[0] {
            Part::ToolResult { content, .. } => content.clone(),
            _ => unreachable!(),
        };
        assert!(content(&h[2]).ends_with(TRIM_MARKER));
        assert!(content(&h[6]).ends_with(TRIM_MARKER));
        assert!(!content(&h[10]).ends_with(TRIM_MARKER));
        // idempotent
        assert!(!trim_old_tool_outputs(&mut h, 1500));
    }

    #[test]
    fn boundary_never_on_tool_and_keeps_two_turns() {
        let h = history();
        let b = choose_boundary(&h, 1_000_000).unwrap();
        assert_eq!(b, 4, "keeps last two user turns");
        let b = choose_boundary(&h, 10).unwrap();
        assert_ne!(h[b].role, Role::Tool);
        assert_eq!(b, 9, "latest step only when nothing fits");
    }

    #[test]
    fn single_small_turn_is_not_compacted() {
        let h = vec![Message::user_text("hi"), Message::assistant_text("hello")];
        assert_eq!(choose_boundary(&h, 1_000), None);
        let big = history()[..4].to_vec();
        assert!(
            choose_boundary(&big, 10).is_some(),
            "one huge turn can still be split"
        );
    }

    #[test]
    fn apply_summary_alternation() {
        let h = history();
        let out = apply_summary(&h, 4, "sum");
        assert!(is_summary(&out[0]));
        assert_eq!(out[1].role, Role::Assistant);
        assert_eq!(out[2].text(), "second task");
        let out = apply_summary(&h, 9, "sum");
        assert_eq!(out.len(), 3);
        assert_eq!(out[1].role, Role::Assistant);
        assert_eq!(out[2].role, Role::Tool);
    }

    #[test]
    fn transcript_caps_size() {
        let h = history();
        let t = render_transcript(&h, 2000);
        assert!(t.len() < 2100);
        assert!(t.contains("omitted"));
    }
}

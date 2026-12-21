//! Context compaction through the agent loop.

#[path = "agent_support/mod.rs"]
mod support;

use prism_engine::context::compact::{is_summary, TRIM_MARKER};
use prism_engine::protocol::*;
use serde_json::json;
use support::*;

/// Three user turns, each with a large tool output.
fn long_history(turns: usize, output_chars: usize) -> Vec<Message> {
    let mut v = vec![];
    for i in 0..turns {
        v.push(Message::user_text(format!("task {i}")));
        v.push(Message {
            role: Role::Assistant,
            parts: vec![Part::ToolCall {
                id: format!("c{i}"),
                name: "echo".into(),
                arguments: json!({"text": "x"}),
            }],
            stats: None,
        });
        v.push(Message {
            role: Role::Tool,
            parts: vec![Part::ToolResult {
                call_id: format!("c{i}"),
                content: "y".repeat(output_chars),
                is_error: false,
            }],
            stats: None,
        });
        v.push(Message::assistant_text(format!("done {i}")));
    }
    v
}

#[tokio::test]
async fn auto_compaction_summarizes_before_request() {
    let mut h = start(
        vec![
            Step::Events(text("SUMMARY OF TASKS")),
            Step::Events(text("answer")),
        ],
        Opts {
            window: 3_000,
            messages: long_history(3, 6_000),
            ..Default::default()
        },
    );
    h.say("next task");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let (before, after) = evs
        .iter()
        .find_map(|e| match e {
            Event::Compacted {
                tokens_before,
                tokens_after,
            } => Some((*tokens_before, *tokens_after)),
            _ => None,
        })
        .expect("Compacted event");
    assert!(after < before, "{after} < {before}");

    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    // Summary request: no tools, transcript of the old part.
    assert!(reqs[0].tools.is_empty());
    assert!(reqs[0].messages[0].text().contains("task 0"));
    // Real request starts with the summary and keeps recent turns.
    let msgs = &reqs[1].messages;
    assert!(is_summary(&msgs[0]));
    assert!(msgs[0].text().contains("SUMMARY OF TASKS"));
    assert_eq!(msgs.last().unwrap().text(), "next task");
    assert!(
        msgs.iter().any(|m| m.text() == "task 2"),
        "previous turn kept intact"
    );
    assert!(!msgs.iter().any(|m| m.text() == "task 0"));
    assert_history_valid(msgs);
    assert_history_valid(&h.record().messages);
}

#[tokio::test]
async fn trimming_alone_can_be_enough() {
    // Window big enough that trimming old tool outputs gets under 50%.
    let mut h = start(
        vec![Step::Events(text("answer"))],
        Opts {
            window: 20_000,
            messages: long_history(4, 20_000),
            ..Default::default()
        },
    );
    h.say("next");
    let (evs, _) = h.until_turn_complete().await;
    assert!(evs.iter().any(|e| matches!(e, Event::Compacted { .. })));
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 1, "no summary call needed");
    let msgs = &reqs[0].messages;
    assert!(!is_summary(&msgs[0]));
    let trimmed = msgs
        .iter()
        .flat_map(tool_results)
        .filter(|(_, c, _)| c.ends_with(TRIM_MARKER))
        .count();
    assert!(trimmed >= 1);
    assert_history_valid(msgs);
}

#[tokio::test]
async fn forced_compact_op() {
    let mut h = start(
        vec![Step::Events(text("FORCED SUMMARY"))],
        Opts {
            messages: long_history(3, 100),
            ..Default::default()
        },
    );
    h.next().await; // SessionConfigured
    h.send(Op::Compact);
    let evs = h.until(|e| matches!(e, Event::Compacted { .. })).await;
    assert!(!evs.iter().any(|e| matches!(e, Event::TurnStarted { .. })));
    let rec = h.record();
    assert!(is_summary(&rec.messages[0]));
    assert!(rec.messages.iter().any(|m| m.text() == "task 1"));
    assert!(!rec.messages.iter().any(|m| m.text() == "task 0"));
    assert_history_valid(&rec.messages);
}

/// Saved notices are not part of the summary transcript; those of the
/// summarized turns go, the others keep pointing after the same turn.
#[tokio::test]
async fn compaction_never_sends_notices_and_moves_them() {
    let err = |at: usize, s: &str| ThreadNotice::error(at, s, None, String::new());
    let msgs = long_history(3, 100);
    let len = msgs.len();
    let mut h = start(
        vec![Step::Events(text("FORCED SUMMARY")), Step::Events(text("ok"))],
        Opts {
            messages: msgs,
            notices: vec![err(4, "NOTICE-EARLY"), err(len, "NOTICE-LATE")],
            ..Default::default()
        },
    );
    h.next().await; // SessionConfigured
    h.send(Op::Compact);
    h.until(|e| matches!(e, Event::Compacted { .. })).await;
    h.say("next");
    h.until(|e| matches!(e, Event::TurnComplete { .. })).await;
    let sent = serde_json::to_string(&h.provider.requests()).unwrap();
    assert!(!sent.contains("NOTICE-"), "a notice reached the model");
    let rec = h.record();
    let late = rec.notices.iter().find(|n| n.message == "NOTICE-LATE").expect("late notice kept");
    // Still right after "done 2", i.e. just before the new prompt "next".
    assert_eq!(rec.messages[late.at - 1].text(), "done 2");
    assert_eq!(rec.messages[late.at].text(), "next");
    assert!(rec.notices.iter().all(|n| n.at <= rec.messages.len()));
}

#[tokio::test]
async fn context_overflow_compacts_and_retries_once() {
    let mut h = start(
        vec![
            Step::ContextOverflow,
            Step::Events(text("SUM")),
            Step::Events(text("answer after retry")),
        ],
        Opts {
            messages: long_history(3, 100),
            ..Default::default()
        },
    );
    h.say("go");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::Warning { message } if message.contains("context length"))));
    assert!(evs.iter().any(|e| matches!(e, Event::Compacted { .. })));
    assert!(evs.iter().any(
        |e| matches!(e, Event::AssistantMessageComplete { text } if text == "answer after retry")
    ));
    assert_eq!(h.provider.requests().len(), 3);
}

#[tokio::test]
async fn context_overflow_twice_is_an_error() {
    let mut h = start(
        vec![
            Step::ContextOverflow,
            Step::Events(text("SUM")),
            Step::ContextOverflow,
        ],
        Opts {
            messages: long_history(3, 100),
            ..Default::default()
        },
    );
    h.say("go");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Error);
}

#[tokio::test]
async fn summary_failure_only_warns() {
    let mut h = start(
        vec![Step::HttpError, Step::Events(text("answer"))],
        Opts {
            window: 3_000,
            messages: long_history(3, 6_000),
            ..Default::default()
        },
    );
    h.say("next");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::Warning { message } if message.contains("summary failed"))));
    assert_history_valid(&h.record().messages);
}

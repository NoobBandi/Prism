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

fn part(parts: &[prism_protocol::ContextPart], id: &str) -> u64 {
    parts.iter().find(|p| p.id == id).map_or(0, |p| p.tokens)
}

/// What is left after a compaction is counted with the project's
/// instructions, which every request carries.
#[tokio::test]
async fn compaction_counts_the_project_instructions_and_the_messages() {
    let agents_md: &str = "Use tabs. ".repeat(2_000).leak();
    let mut h = start(
        vec![Step::Events(text("SUMMARY"))],
        Opts {
            messages: long_history(3, 100),
            files: vec![("AGENTS.md", agents_md)],
            ..Default::default()
        },
    );
    h.next().await; // SessionConfigured
    h.send(Op::Compact);
    h.until(|e| matches!(e, Event::Compacted { .. })).await;
    h.until(|e| matches!(e, Event::TokenUsage { .. })).await;
    let rec = h.record();
    let parts = rec.context_breakdown.clone().expect("breakdown");
    assert!(part(&parts, "memory") > 4_000, "{parts:?}");
    assert_eq!(part(&parts, "messages"), prism_engine::context::estimate_messages_tokens(&rec.messages));
    assert_eq!(parts.iter().filter(|p| p.id != "reserved").map(|p| p.tokens).sum::<u64>(), rec.context_tokens);
}

/// Until the next request a reopened conversation keeps the breakdown it was
/// saved with: its MCP servers may not have connected yet.
#[tokio::test]
async fn a_reopened_conversation_keeps_its_breakdown() {
    let saved = vec![
        prism_protocol::ContextPart { id: "mcp".into(), tokens: 900, items: vec![prism_protocol::ContextItem { label: "github".into(), tokens: 900 }] },
        prism_protocol::ContextPart { id: "messages".into(), tokens: 100, items: vec![] },
    ];
    let mut h = start(
        vec![],
        Opts {
            messages: long_history(1, 100),
            context: Some((1_000, saved.clone())),
            ..Default::default()
        },
    );
    let evs = h.until(|e| matches!(e, Event::TokenUsage { .. })).await;
    let Some(Event::TokenUsage { context_tokens, breakdown, .. }) = evs.last() else { panic!("{evs:?}") };
    assert_eq!((*context_tokens, breakdown.as_ref()), (1_000, Some(&saved)));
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

/// One huge prompt and a tool step, then the context is full: the summary
/// takes the prompt's place.
async fn folded_prompt(more: Vec<Step>) -> (Harness, String) {
    let big = format!("fix this page\n{}", "<div>x</div>\n".repeat(1_500));
    let mut steps = vec![
        Step::Events(calls(&[("c1", "echo", r#"{"text":"x"}"#)])),
        Step::ContextOverflow,
        Step::Events(text("SUM")),
        Step::Events(text("done")),
    ];
    steps.extend(more);
    let mut h = start(steps, Opts { window: 6_000, ..Default::default() });
    h.say(&big);
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(evs.iter().any(|e| matches!(e, Event::Compacted { .. })));
    let rec = h.record();
    assert!(is_summary(&rec.messages[0]) && !rec.messages.iter().any(|m| m.text() == big));
    assert_eq!(rec.folded.last().unwrap().text(), big);
    let sent = h.provider.requests();
    assert!(!sent.last().unwrap().messages.iter().any(|m| m.text() == big), "what was folded is not sent");
    (h, big)
}

#[tokio::test]
async fn a_folded_prompt_can_be_taken_back() {
    let (mut h, big) = folded_prompt(vec![]).await;
    h.send(Op::RewindToUserMessage { from_end: 0, original: big });
    // Refused: nothing is left to take back.
    h.send(Op::RewindToUserMessage { from_end: 0, original: "nope".into() });
    let evs = h.until(|e| matches!(e, Event::Error { .. })).await;
    assert_eq!(evs.iter().filter(|e| matches!(e, Event::Error { .. })).count(), 1);
    let rec = h.record();
    assert!(rec.messages.is_empty() && rec.folded.is_empty(), "{:?}", rec.messages);
    assert_eq!(rec.context_tokens, 0, "the full context goes with the messages");
}

#[tokio::test]
async fn a_folded_prompt_can_be_edited() {
    let (mut h, big) = folded_prompt(vec![Step::Events(text("short answer"))]).await;
    h.send(Op::EditUserMessage { from_end: 0, original: big, text: "just say hi".into() });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs.iter().any(|e| matches!(e, Event::Error { .. } | Event::Compacted { .. })));
    let texts: Vec<String> = h.record().messages.iter().map(|m| m.text()).collect();
    assert_eq!(texts, ["just say hi", "short answer"]);
}

#[tokio::test]
async fn a_folded_prompt_can_be_answered_again() {
    let (mut h, big) = folded_prompt(vec![Step::Events(text("second answer"))]).await;
    h.send(Op::Regenerate { original: big.clone(), adjust: None, restore_checkpoint: None });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs.iter().any(|e| matches!(e, Event::Error { .. })));
    let rec = h.record();
    let texts: Vec<String> = rec.messages.iter().map(|m| m.text()).collect();
    assert_eq!(texts, [big, "second answer".into()]);
    assert_eq!((rec.replies[0].at, rec.replies[0].count()), (0, 2));
}

/// The words of a folded prompt can't be changed in place (the summary was
/// made from the old ones), and another prompt's text never matches it.
#[tokio::test]
async fn a_folded_prompt_is_only_brought_back_for_what_cuts_after_it() {
    let (mut h, big) = folded_prompt(vec![]).await;
    let before = h.record();
    h.send(Op::SaveUserMessage { from_end: 0, original: big, text: "other".into() });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    h.send(Op::RewindToUserMessage { from_end: 0, original: "not it".into() });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    let after = h.record();
    assert_eq!((after.messages, after.folded), (before.messages, before.folded));
}

/// Prompts before the kept turns, too; the later one stays an ordinary one.
#[tokio::test]
async fn the_prompt_before_the_kept_turns_can_be_taken_back() {
    let mut h = start(
        vec![Step::Events(text("SUM")), Step::Events(text("answer"))],
        Opts { window: 3_000, messages: long_history(3, 6_000), ..Default::default() },
    );
    h.say("next task");
    h.until_turn_complete().await;
    let rec = h.record();
    let live = rec.messages.iter().filter(|m| m.role == Role::User && !is_summary(m)).count();
    let last = rec.folded.last().unwrap().text();
    h.send(Op::RewindToUserMessage { from_end: live, original: last.clone() });
    h.send(Op::RewindToUserMessage { from_end: 9, original: "nope".into() });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    let now = h.record();
    assert_eq!(now.messages, rec.folded[..rec.folded.len() - 1]);
    assert!(!now.messages.iter().any(|m| m.text() == last || is_summary(m)));
    assert_history_valid(&now.messages);
}

#[test]
fn rounds_a_server_adds_up_are_not_the_length_of_the_conversation() {
    use prism_engine::context::input_of_one_round;
    // One round, however rough the estimate; then two and four.
    assert_eq!(input_of_one_round(8_317, 7_000), 8_317);
    assert_eq!(input_of_one_round(8_317, 11_000), 8_317);
    assert_eq!(input_of_one_round(17_370, 8_317), 8_685);
    assert_eq!(input_of_one_round(400_000, 100_000), 100_000);
    assert_eq!(input_of_one_round(500, 0), 500);
}

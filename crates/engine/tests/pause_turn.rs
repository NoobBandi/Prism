//! A provider that pauses its own tool loop (Anthropic `pause_turn`): the
//! paused message is kept and sent back, and the turn goes on.

#[path = "agent_support/mod.rs"]
mod support;

use prism_engine::protocol::*;
use support::*;

#[tokio::test]
async fn a_paused_turn_goes_on() {
    let paused = vec![
        StreamEvent::TextDelta { text: "Searching…".into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 50, output_tokens: 5, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::PauseTurn },
    ];
    let mut h = start(vec![Step::Events(paused.clone()), Step::Events(paused), Step::Events(text("Here is what I found."))], Opts::default());
    h.say("look it up");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 3, "two continuations");
    // Each continuation carries the paused messages, in order.
    assert_eq!(reqs[1].messages.last().unwrap().text(), "Searching…");
    assert_eq!(reqs[2].messages.len(), 3);
    assert!(evs.iter().any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "Here is what I found.")));
    let rec = h.record();
    assert_eq!(rec.messages.len(), 4);
    assert_eq!(rec.messages[3].text(), "Here is what I found.");
}

#[tokio::test]
async fn other_stops_without_tool_calls_still_end_the_turn() {
    let mut h = start(vec![Step::Events(text("done"))], Opts::default());
    h.say("hi");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(h.provider.requests().len(), 1);
}

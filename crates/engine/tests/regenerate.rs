//! Answering again (「重新生成」), switching between the kept answers and
//! 「只儲存」, against the scripted mock provider.

#[path = "agent_support/mod.rs"]
mod support;

use prism_engine::protocol::*;
use support::*;

/// A plain regenerate keeps the old answer as version 1, runs from the same
/// prompt (nothing new in the history, no extra user message) and the
/// switcher brings either answer back into the conversation.
#[tokio::test]
async fn regenerate_keeps_the_old_answer_and_switches() {
    let mut h = start(vec![Step::Events(text("one")), Step::Events(text("answer A")), Step::Events(text("answer B"))], Opts::default());
    h.next().await;
    h.say("first");
    h.until_turn_complete().await;
    h.say("second");
    h.until_turn_complete().await;

    // A stale UI (wrong prompt text) changes nothing.
    h.send(Op::Regenerate { original: "first".into(), adjust: None, restore_checkpoint: None });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    assert_eq!(h.record().messages.len(), 4);

    h.send(Op::Regenerate { original: "second".into(), adjust: None, restore_checkpoint: None });
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let rec = h.record();
    assert_eq!(rec.messages.iter().map(|m| m.text()).collect::<Vec<_>>(), ["first", "one", "second", "answer B"]);
    let v = &rec.replies[0];
    assert_eq!((v.at, v.current.n, v.current.adjust, v.count()), (2, 2, None, 2));
    assert_eq!(v.others[0].messages[0].text(), "answer A");
    // The model saw the same prompt, without the old answer and without any instruction.
    let req = h.provider.requests().pop().unwrap();
    assert_eq!(req.messages.len(), 3);
    assert_eq!(req.messages[2].text(), "second");

    // ‹ 1/2 ›: back to the first answer, then forward again.
    h.send(Op::SelectReply { original: "second".into(), version: 1 });
    h.send(Op::SelectReply { original: "second".into(), version: 9 });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    let rec = h.record();
    assert_eq!(rec.messages.last().unwrap().text(), "answer A");
    assert_eq!(rec.replies[0].current.n, 1);
    // The conversation continues from the answer shown.
    h.say("third");
    h.until_turn_complete().await;
    let req = h.provider.requests().pop().unwrap();
    assert_eq!(req.messages[3].text(), "answer A");
    // Answers of an earlier prompt can't be switched (only the latest prompt's).
    h.send(Op::SelectReply { original: "second".into(), version: 2 });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    assert_eq!(h.record().messages[3].text(), "answer A");
}

/// An adjustment is an instruction for that run only: in the request, not in
/// the history, recorded with the new answer.
#[tokio::test]
async fn regenerate_with_an_adjustment_is_for_that_run_only() {
    let mut h = start(vec![Step::Events(text("long answer")), Step::Events(text("short")), Step::Events(text("next"))], Opts::default());
    h.next().await;
    h.say("explain");
    h.until_turn_complete().await;
    h.send(Op::Regenerate { original: "explain".into(), adjust: Some(Adjust::Concise), restore_checkpoint: None });
    h.until_turn_complete().await;
    let req = h.provider.requests().pop().unwrap();
    let prompt = &req.messages[0];
    assert_eq!(prompt.role, Role::User);
    let ins = Adjust::Concise.instruction().unwrap();
    assert!(prompt.text().starts_with("explain") && prompt.text().contains(ins), "{:?}", prompt.text());
    let rec = h.record();
    assert_eq!(rec.messages[0].text(), "explain", "the instruction is not stored");
    assert_eq!(rec.messages.iter().filter(|m| m.role == Role::User).count(), 1, "no extra user message");
    assert_eq!(rec.replies[0].current.adjust, Some(Adjust::Concise));
    // The next turn is plain again.
    h.say("more");
    h.until_turn_complete().await;
    let req = h.provider.requests().pop().unwrap();
    assert!(!req.messages.iter().any(|m| m.text().contains(ins)));
}

/// A turn that changed files: its first checkpoint is recorded, restored
/// before answering again when asked; a checkpoint that isn't the
/// conversation's stops it with nothing changed.
#[tokio::test]
async fn regenerate_restores_the_turns_checkpoint_first() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a.txt","content":"x"}"#)])),
            Step::Events(calls(&[("c2", "write_file", r#"{"path":"b.txt","content":"y"}"#)])),
            Step::Events(text("wrote two files")),
            Step::Events(text("did it differently")),
        ],
        Opts { policy: ApprovalPolicy::FullAuto, ..Default::default() },
    );
    h.next().await;
    h.say("write files");
    h.until_turn_complete().await;
    let rec = h.record();
    assert_eq!(rec.checkpoints.len(), 2);
    assert_eq!(rec.turn_checkpoint.as_deref(), Some(rec.checkpoints[0].id.as_str()), "the turn's first checkpoint");

    h.send(Op::Regenerate { original: "write files".into(), adjust: None, restore_checkpoint: Some("nope".into()) });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    assert!(h.record().replies.is_empty(), "nothing happened");
    assert!(h.checkpoints.restored.lock().unwrap().is_empty());

    let cp = rec.turn_checkpoint.clone().unwrap();
    h.send(Op::Regenerate { original: "write files".into(), adjust: Some(Adjust::Rephrase), restore_checkpoint: Some(cp.clone()) });
    let evs = h.until(|e| matches!(e, Event::TurnStarted { .. })).await;
    assert!(evs.iter().any(|e| matches!(e, Event::CheckpointRestored { checkpoint_id } if *checkpoint_id == cp)), "restored before the turn");
    h.until_turn_complete().await;
    assert_eq!(*h.checkpoints.restored.lock().unwrap(), vec![cp.clone()]);
    let rec = h.record();
    assert_eq!(rec.messages.last().unwrap().text(), "did it differently");
    assert!(rec.file_changes.is_empty() && rec.turn_checkpoint.is_none(), "the new answer changed nothing");
    let old = &rec.replies[0].others[0];
    assert_eq!(old.checkpoint.as_deref(), Some(cp.as_str()), "the old answer keeps its checkpoint");
    assert_eq!(old.messages.iter().flat_map(|m| m.tool_calls()).count(), 2);
    assert_history_valid(&rec.messages);
    assert_history_valid(&old.messages);
}

/// Rewinding or editing an earlier prompt drops the answers kept after it;
/// 「只儲存」 changes the words only.
#[tokio::test]
async fn kept_answers_follow_rewinds_and_save_only_edits() {
    let mut h = start(vec![Step::Events(text("A0")), Step::Events(text("A1")), Step::Events(text("A2")), Step::Events(text("B1"))], Opts::default());
    h.next().await;
    h.say("q0");
    h.until_turn_complete().await;
    h.say("q1");
    h.until_turn_complete().await;
    h.send(Op::Regenerate { original: "q1".into(), adjust: None, restore_checkpoint: None });
    h.until_turn_complete().await;
    h.say("q2");
    h.until_turn_complete().await;
    assert_eq!(h.record().replies.len(), 1);

    // 只儲存: the earlier prompt's words change, its answers (and the rest) stay.
    h.send(Op::SaveUserMessage { from_end: 1, original: "q1".into(), text: "q1, reworded".into() });
    h.send(Op::SaveUserMessage { from_end: 0, original: "stale".into(), text: "x".into() });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    let rec = h.record();
    assert_eq!(rec.messages.iter().map(|m| m.text()).collect::<Vec<_>>(), ["q0", "A0", "q1, reworded", "A2", "q2", "B1"]);
    assert_eq!(rec.replies.len(), 1);

    // Rewinding to q2 keeps q1's answers; rewinding to q1 drops them.
    h.send(Op::RewindToUserMessage { from_end: 0, original: "q2".into() });
    h.send(Op::RewindToUserMessage { from_end: 9, original: "x".into() });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    assert_eq!(h.record().replies.len(), 1);
    h.send(Op::RewindToUserMessage { from_end: 0, original: "q1, reworded".into() });
    h.send(Op::RewindToUserMessage { from_end: 9, original: "x".into() });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    let rec = h.record();
    assert_eq!(rec.messages.len(), 2);
    assert!(rec.replies.is_empty());
}

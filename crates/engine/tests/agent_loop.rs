//! Agent loop tests against a scripted mock provider.

#[path = "agent_support/mod.rs"]
mod support;

use std::time::{Duration, Instant};

use prism_engine::protocol::*;
use support::*;

fn is_complete(e: &Event) -> bool {
    matches!(e, Event::TurnComplete { .. })
}

#[tokio::test]
async fn simple_text_turn() {
    let mut h = start(vec![Step::Events(text("Hello there"))], Opts::default());
    let first = h.next().await;
    match first {
        Event::SessionConfigured {
            thread_id,
            model,
            context_window,
            ..
        } => {
            assert_eq!(thread_id, "t1");
            assert_eq!(model, "mock-model");
            assert_eq!(context_window, Some(100_000));
        }
        e => panic!("first event must be SessionConfigured, got {e:?}"),
    }
    h.say("Say hello\nplease");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(matches!(evs[0], Event::TurnStarted { .. }));
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::TitleChanged { title } if title == "Say hello")));
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::TextDelta { delta } if delta == "Hello there")));
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "Hello there")));
    let usage = evs.iter().find_map(|e| match e {
        Event::TokenUsage {
            last,
            total,
            context_tokens,
            cost_usd,
            ..
        } => Some((*last, *total, *context_tokens, *cost_usd)),
        _ => None,
    });
    let (last, total, ctx, cost) = usage.expect("TokenUsage");
    assert_eq!(last.input_tokens, 100);
    assert_eq!(total.output_tokens, 10);
    assert_eq!(ctx, 110);
    assert!((cost.unwrap() - (100.0 * 1.0 + 10.0 * 2.0) / 1e6).abs() < 1e-12);

    let req = &h.provider.requests()[0];
    assert!(req.system.as_ref().unwrap().contains("BUILD"));
    // The six test tools + spawn_agent (subagents are on by default).
    assert_eq!(req.tools.len(), 7);
    assert!(req.tools.iter().any(|t| t.name == "spawn_agent"));
    assert_eq!(req.effort, Some(Effort::Medium));
    assert_eq!(
        req.max_output_tokens,
        Some(32_768),
        "catalog output limit, capped"
    );

    let rec = h.record();
    assert_eq!(rec.messages.len(), 2);
    assert_eq!(rec.title, "Say hello");
    assert_eq!(rec.total_usage.input_tokens, 100);
}

#[tokio::test]
async fn read_only_tools_run_in_parallel_and_results_keep_order() {
    let mut h = start(
        vec![
            Step::Events(calls(&[
                ("c1", "echo", r#"{"text":"one","delay_ms":1000}"#),
                ("c2", "echo", r#"{"text":"two","delay_ms":1000}"#),
            ])),
            Step::Events(text("finished")),
        ],
        Opts::default(),
    );
    h.say("go");
    let t0 = Instant::now();
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(
        // In turn they'd take 2 s; the margin absorbs a slow CI runner.
        t0.elapsed() < Duration::from_millis(1800),
        "parallel run took {:?}",
        t0.elapsed()
    );
    let begins = evs
        .iter()
        .filter(|e| {
            matches!(
                e,
                Event::ToolCallBegin {
                    read_only: true,
                    ..
                }
            )
        })
        .count();
    let ends = evs
        .iter()
        .filter(|e| {
            matches!(
                e,
                Event::ToolCallEnd {
                    is_error: false,
                    ..
                }
            )
        })
        .count();
    assert_eq!((begins, ends), (2, 2));
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let msgs = &reqs[1].messages;
    assert_eq!(msgs.len(), 3);
    assert_history_valid(msgs);
    let r = tool_results(&msgs[2]);
    assert_eq!(r[0], ("c1".into(), "one".into(), false));
    assert_eq!(r[1], ("c2".into(), "two".into(), false));
}

#[tokio::test]
async fn approval_approve_checkpoints_then_runs() {
    let mut h = start(
        vec![
            Step::Events(calls(&[(
                "c1",
                "write_file",
                r#"{"path":"a.txt","content":"x"}"#,
            )])),
            Step::Events(text("ok")),
        ],
        Opts::default(),
    );
    h.say("write it");
    let evs = h
        .until(|e| matches!(e, Event::ApprovalRequest { .. }))
        .await;
    let (request_id, approval) = match evs.last().unwrap() {
        Event::ApprovalRequest {
            request_id,
            approval,
            tool,
            call_id,
            subagent,
        } => {
            assert!(subagent.is_none());
            assert_eq!(tool, "write_file");
            assert_eq!(call_id, "c1");
            (request_id.clone(), approval.clone())
        }
        _ => unreachable!(),
    };
    assert_eq!(
        approval,
        ApprovalKind::FileChange {
            path: "a.txt".into(),
            diff: "+x".into()
        }
    );
    assert!(
        h.writer.writes.lock().unwrap().is_empty(),
        "must not run before approval"
    );
    h.send(Op::Approval {
        request_id,
        decision: ApprovalDecision::Approve,
    });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let cp_idx = evs
        .iter()
        .position(|e| matches!(e, Event::CheckpointCreated { .. }))
        .expect("checkpoint");
    let end_idx = evs
        .iter()
        .position(|e| matches!(e, Event::ToolCallEnd { .. }))
        .unwrap();
    assert!(cp_idx < end_idx);
    assert_eq!(*h.writer.writes.lock().unwrap(), vec!["a.txt".to_string()]);
    assert_eq!(
        *h.checkpoints.labels.lock().unwrap(),
        vec!["before write_file a.txt".to_string()]
    );
    assert_eq!(h.record().checkpoints.len(), 1);
}

/// Checkpoints switched off in Settings: the change runs, no snapshot is
/// taken (so nothing to restore), and restoring takes no "before restore" one.
#[tokio::test]
async fn checkpoints_off_takes_no_snapshot() {
    let config = prism_engine::config::Config {
        approval_policy: ApprovalPolicy::FullAuto,
        checkpoints: prism_engine::config::CheckpointsConfig { enabled: false },
        ..Default::default()
    };
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a.txt","content":"x"}"#)])),
            Step::Events(text("ok")),
        ],
        Opts { policy: ApprovalPolicy::FullAuto, config, ..Default::default() },
    );
    h.say("write it");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(*h.writer.writes.lock().unwrap(), vec!["a.txt".to_string()]);
    assert!(!evs.iter().any(|e| matches!(e, Event::CheckpointCreated { .. })));
    assert!(h.checkpoints.labels.lock().unwrap().is_empty());
    assert!(h.record().checkpoints.is_empty());

    h.send(Op::RestoreCheckpoint { checkpoint_id: "cp9".into() });
    let evs = h.until(|e| matches!(e, Event::CheckpointRestored { .. })).await;
    assert!(!evs.iter().any(|e| matches!(e, Event::CheckpointCreated { .. })));
    assert!(h.checkpoints.labels.lock().unwrap().is_empty());
}

#[tokio::test]
async fn approval_deny_returns_error_to_model() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a.txt"}"#)])),
            Step::Events(text("ok, not writing")),
        ],
        Opts::default(),
    );
    h.say("write it");
    let evs = h
        .until(|e| matches!(e, Event::ApprovalRequest { .. }))
        .await;
    let Event::ApprovalRequest { request_id, .. } = evs.last().unwrap().clone() else {
        unreachable!()
    };
    h.send(Op::Approval {
        request_id,
        decision: ApprovalDecision::Deny,
    });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(evs.iter().any(|e| matches!(e, Event::ToolCallEnd { is_error: true, output, .. } if output.contains("denied"))));
    assert!(h.writer.writes.lock().unwrap().is_empty());
    assert!(h.checkpoints.labels.lock().unwrap().is_empty());
    let reqs = h.provider.requests();
    let r = tool_results(&reqs[1].messages[2]);
    assert!(r[0].2 && r[0].1.contains("denied"));
}

#[tokio::test]
async fn approval_abort_denies_and_ends_the_turn() {
    // "No, and tell Prism what to do instead": the call is denied, the rest of
    // the step is closed as cancelled without asking, no further model request
    // is made, and the person's next message starts a fresh turn.
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a.txt"}"#), ("c2", "write_file", r#"{"path":"b.txt"}"#)])),
            Step::Events(text("ok, only c.txt then")),
        ],
        Opts::default(),
    );
    h.say("write both");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Event::ApprovalRequest { request_id, call_id, .. } = evs.last().unwrap().clone() else {
        unreachable!()
    };
    assert_eq!(call_id, "c1");
    h.send(Op::Approval { request_id, decision: ApprovalDecision::Abort });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "c2 is not asked");
    let end = |id: &str| evs.iter().find_map(|e| match e {
        Event::ToolCallEnd { call_id, output, is_error, .. } if call_id == id => Some((output.clone(), *is_error)),
        _ => None,
    });
    let (c1, err1) = end("c1").expect("c1 closed");
    assert!(err1 && c1.contains("denied") && c1.contains("stopped the turn"), "{c1}");
    let (c2, err2) = end("c2").expect("c2 closed");
    assert!(err2 && c2.contains("cancelled"), "{c2}");
    assert!(h.writer.writes.lock().unwrap().is_empty());
    assert_eq!(h.provider.requests().len(), 1, "no model request after the stop");

    h.say("only write c.txt");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let r = tool_results(&reqs[1].messages[2]);
    assert!(r[0].2 && r[0].1.contains("stopped the turn"));
    assert!(r[1].2 && r[1].1.contains("cancelled"));
    assert_eq!(reqs[1].messages[3].text(), "only write c.txt");
}

#[tokio::test]
async fn approve_for_session_skips_later_prompts() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a.txt"}"#)])),
            Step::Events(calls(&[("c2", "write_file", r#"{"path":"b.txt"}"#)])),
            Step::Events(text("done")),
        ],
        Opts::default(),
    );
    h.say("write both");
    let evs = h
        .until(|e| matches!(e, Event::ApprovalRequest { .. }))
        .await;
    let Event::ApprovalRequest { request_id, .. } = evs.last().unwrap().clone() else {
        unreachable!()
    };
    h.send(Op::Approval {
        request_id,
        decision: ApprovalDecision::ApproveForSession,
    });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs
        .iter()
        .any(|e| matches!(e, Event::ApprovalRequest { .. })));
    assert_eq!(h.writer.writes.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn full_auto_runs_without_asking() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a.txt"}"#)])),
            Step::Events(text("done")),
        ],
        Opts {
            policy: ApprovalPolicy::FullAuto,
            ..Default::default()
        },
    );
    h.say("write");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs
        .iter()
        .any(|e| matches!(e, Event::ApprovalRequest { .. })));
    assert_eq!(h.writer.writes.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn interrupt_during_streaming_keeps_partial_text() {
    let mut h = start(
        vec![
            Step::EventsThenHang(vec![
                StreamEvent::ReasoningDelta {
                    text: "thinking".into(),
                },
                StreamEvent::TextDelta {
                    text: "partial ans".into(),
                },
            ]),
            Step::Events(text("second")),
        ],
        Opts::default(),
    );
    h.say("long task");
    h.until(|e| matches!(e, Event::TextDelta { .. })).await;
    let t0 = Instant::now();
    h.send(Op::Interrupt);
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert!(t0.elapsed() < Duration::from_millis(500));
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "partial ans")));
    // Thread is still usable and history contains the partial answer (text only).
    h.say("continue");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    let msgs = &reqs[1].messages;
    assert_eq!(msgs.len(), 3);
    assert_eq!(
        msgs[1].parts,
        vec![Part::Text {
            text: "partial ans".into()
        }]
    );
    assert_eq!(msgs[2].text(), "continue");
}

#[tokio::test]
async fn interrupt_while_waiting_for_approval_cancels_dangling_calls() {
    let mut h = start(
        vec![
            Step::Events(calls(&[
                ("c1", "write_file", r#"{"path":"a.txt"}"#),
                ("c2", "echo", r#"{"text":"x"}"#),
            ])),
            Step::Events(text("next")),
        ],
        Opts::default(),
    );
    h.say("do it");
    h.until(|e| matches!(e, Event::ApprovalRequest { .. }))
        .await;
    // Other ops while waiting are handled (setting change re-emits SessionConfigured).
    h.send(Op::SetEffort {
        effort: Effort::High,
    });
    h.until(|e| {
        matches!(
            e,
            Event::SessionConfigured {
                effort: Effort::High,
                ..
            }
        )
    })
    .await;
    h.send(Op::Interrupt);
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    let cancelled_ends = evs.iter().filter(|e| matches!(e, Event::ToolCallEnd { is_error: true, output, .. } if output.contains("cancelled"))).count();
    assert_eq!(cancelled_ends, 2);
    assert!(h.writer.writes.lock().unwrap().is_empty());
    let rec = h.record();
    assert_history_valid(&rec.messages);
    let r = tool_results(rec.messages.last().unwrap());
    assert_eq!(r.len(), 2);
    assert!(r.iter().all(|(_, c, e)| *e && c.contains("cancelled")));

    h.say("again");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    assert_eq!(reqs[1].effort, Some(Effort::High));
    assert_history_valid(&reqs[1].messages);
}

#[tokio::test]
async fn interrupt_during_tool_run() {
    let mut h = start(
        vec![Step::Events(calls(&[("c1", "slow", "{}")]))],
        Opts {
            policy: ApprovalPolicy::FullAuto,
            ..Default::default()
        },
    );
    h.say("slow");
    h.until(|e| matches!(e, Event::ToolCallBegin { .. })).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let t0 = Instant::now();
    h.send(Op::Interrupt);
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert!(t0.elapsed() < Duration::from_millis(500));
    assert_history_valid(&h.record().messages);
}

#[tokio::test]
async fn interjection_is_appended_before_next_request() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "echo", r#"{"text":"x","delay_ms":300}"#)])),
            Step::Events(text("ok")),
        ],
        Opts::default(),
    );
    h.say("first");
    h.until(|e| matches!(e, Event::ToolCallBegin { .. })).await;
    h.say("also do this");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let msgs = &reqs[1].messages;
    assert_eq!(msgs.len(), 4);
    assert_eq!(msgs[2].role, Role::Tool);
    assert_eq!(msgs[3].text(), "also do this");
}

#[tokio::test]
async fn interjection_after_final_answer_continues_turn() {
    let mut h = start(
        vec![
            Step::Delayed(text("answer"), 300),
            Step::Events(text("handled")),
        ],
        Opts::default(),
    );
    h.say("first");
    h.until(|e| matches!(e, Event::TextDelta { .. })).await;
    h.say("one more thing");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(
        !evs.iter().any(|e| matches!(e, Event::TurnStarted { .. })),
        "same turn"
    );
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let msgs = &reqs[1].messages;
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[1].text(), "answer");
    assert_eq!(msgs[2].text(), "one more thing");
}

#[tokio::test]
async fn invalid_json_and_unknown_tool_get_error_results() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "echo", "{not json"), ("c2", "nope", "{}")])),
            Step::Events(text("sorry")),
        ],
        Opts::default(),
    );
    h.say("x");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(
        evs.iter()
            .filter(|e| matches!(e, Event::ToolCallBegin { .. }))
            .count(),
        2
    );
    let reqs = h.provider.requests();
    let msgs = &reqs[1].messages;
    // Raw arguments preserved in the assistant message.
    let (_, _, args) = msgs[1].tool_calls().next().unwrap();
    assert_eq!(args["_raw"], "{not json");
    let r = tool_results(&msgs[2]);
    assert!(r[0].2 && r[0].1.contains("Invalid JSON"));
    assert!(r[1].2 && r[1].1.contains("Unknown tool"));
}

#[tokio::test]
async fn plan_mode_exposes_read_only_tools_and_rejects_writes() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "write_file", r#"{"path":"a"}"#)])),
            Step::Events(text("plan")),
        ],
        Opts {
            mode: AgentMode::Plan,
            policy: ApprovalPolicy::FullAuto,
            ..Default::default()
        },
    );
    h.say("plan it");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    let names: Vec<_> = reqs[0].tools.iter().map(|t| t.name.as_str()).collect();
    assert!(!names.contains(&"write_file") && !names.contains(&"slow"));
    assert!(names.contains(&"echo"));
    assert!(reqs[0].system.as_ref().unwrap().contains("PLAN"));
    assert!(h.writer.writes.lock().unwrap().is_empty());
    let r = tool_results(&reqs[1].messages[2]);
    assert!(r[0].2 && r[0].1.contains("plan mode"));
}

#[tokio::test]
async fn step_limit() {
    let config = prism_engine::config::Config {
        max_steps: 2,
        ..Default::default()
    };
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "echo", r#"{"text":"1"}"#)])),
            Step::Events(calls(&[("c2", "echo", r#"{"text":"2"}"#)])),
            Step::Events(calls(&[("c3", "echo", r#"{"text":"3"}"#)])),
        ],
        Opts {
            config,
            ..Default::default()
        },
    );
    h.say("loop");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::MaxSteps);
    assert_eq!(h.provider.requests().len(), 2);
    assert_history_valid(&h.record().messages);
}

/// Changing the step limit in Settings reaches a conversation that is already
/// open: the thread re-reads the host's settings before every model request.
#[tokio::test]
async fn step_limit_follows_settings_changed_mid_conversation() {
    let start_cfg = prism_engine::config::Config {
        max_steps: 2,
        ..Default::default()
    };
    let live = std::sync::Arc::new(std::sync::Mutex::new(start_cfg.clone()));
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "echo", r#"{"text":"1"}"#)])),
            Step::Events(calls(&[("c2", "echo", r#"{"text":"2"}"#)])),
            Step::Events(calls(&[("c3", "echo", r#"{"text":"3"}"#)])),
            Step::Events(calls(&[("c4", "echo", r#"{"text":"4"}"#)])),
            Step::Events(text("done")),
        ],
        Opts {
            config: start_cfg,
            policy: ApprovalPolicy::FullAuto,
            live_config: Some(live.clone()),
            ..Default::default()
        },
    );
    h.say("loop");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::MaxSteps);
    assert_eq!(h.provider.requests().len(), 2);

    // The user raises the limit in Settings; the same conversation continues.
    live.lock().unwrap().max_steps = 10;
    h.say("keep going");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(h.provider.requests().len(), 5);
    assert_history_valid(&h.record().messages);
}

#[tokio::test]
async fn provider_error_keeps_thread_usable() {
    let mut h = start(
        vec![Step::HttpError, Step::Events(text("recovered"))],
        Opts::default(),
    );
    h.say("x");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Error);
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::Error { message, .. } if message.contains("bad request"))));
    h.say("y");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
}

/// The error that ended a turn is saved at its place in the conversation,
/// survives a reload, is never part of a model request, and goes away with
/// the turn it belongs to when that turn is rewound.
#[tokio::test]
async fn provider_error_is_saved_in_place_and_never_sent() {
    let mut h = start(
        vec![Step::HttpError, Step::Events(text("recovered"))],
        Opts::default(),
    );
    h.say("x");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Error);

    // Saved (read back from disk) right after the prompt it answered.
    let rec = h.record();
    assert_eq!(rec.messages.len(), 1);
    assert_eq!(rec.notices.len(), 1);
    let n = &rec.notices[0];
    assert_eq!((n.at, n.kind), (1, NoticeKind::Error));
    assert!(n.message.contains("bad request"), "{}", n.message);
    let info = n.error.as_ref().expect("structured error kept");
    assert_eq!(info.status, Some(400));
    let json = std::fs::read_to_string(h.dir.path().join("threads/t1.json")).unwrap();
    assert!(json.contains("\"notices\""));

    // The next request carries the history only.
    h.say("y");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let sent = serde_json::to_string(&reqs[1]).unwrap();
    assert!(!sent.contains("bad request") && !sent.contains("http 400"), "error leaked into the request: {sent}");
    assert_eq!(reqs[1].messages.iter().map(|m| m.text()).collect::<Vec<_>>(), ["x", "y"]);
    let rec = h.record();
    assert_eq!(rec.messages.len(), 3);
    assert_eq!(rec.notices[0].at, 1, "stays between the failed turn and the next prompt");

    // Rewinding the later prompt keeps it; rewinding the failed one drops it.
    h.send(Op::RewindToUserMessage { from_end: 0, original: "y".into() });
    h.send(Op::RewindToUserMessage { from_end: 0, original: "x".into() });
    h.say("z");
    h.until_turn_complete().await;
    let rec = h.record();
    assert!(rec.notices.is_empty(), "{:?}", rec.notices);
}

/// A reopened conversation with a saved error: nothing of it is sent.
#[tokio::test]
async fn saved_error_is_not_sent_after_reopening() {
    let info = ProviderErrorInfo::new(ErrorCode::RateLimited).with_status(429).with_detail("SECRET-429-BODY");
    let mut h = start(
        vec![Step::Events(text("fine now"))],
        Opts {
            messages: vec![Message::user_text("first")],
            notices: vec![ThreadNotice::error(1, "rate limited (SECRET-429-BODY)", Some(&info), "t".into())],
            ..Default::default()
        },
    );
    h.say("again");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let sent = serde_json::to_string(&h.provider.requests()).unwrap();
    assert!(!sent.contains("SECRET-429-BODY"));
    let rec = h.record();
    assert_eq!(rec.notices.len(), 1);
    assert_eq!(rec.notices[0].at, 1);
}

#[tokio::test]
async fn tool_output_is_truncated() {
    let config = prism_engine::config::Config {
        tool_output_limit: 1000,
        ..Default::default()
    };
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "big", "{}")])),
            Step::Events(text("ok")),
        ],
        Opts {
            config,
            ..Default::default()
        },
    );
    h.say("big");
    let (evs, _) = h.until_turn_complete().await;
    let (out, truncated) = evs
        .iter()
        .find_map(|e| match e {
            Event::ToolCallEnd {
                output, truncated, ..
            } => Some((output.clone(), *truncated)),
            _ => None,
        })
        .unwrap();
    assert!(truncated);
    assert!(out.len() <= 1100);
    assert!(out.starts_with("line 0") && out.trim_end().ends_with("line 4999"));
    let r = tool_results(&h.provider.requests()[1].messages[2]);
    assert_eq!(r[0].1, out);
}

#[tokio::test]
async fn plan_update_from_tool_is_forwarded_and_saved() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "update_plan", "{}")])),
            Step::Events(text("ok")),
        ],
        Opts::default(),
    );
    h.say("plan");
    let (evs, _) = h.until_turn_complete().await;
    let pu = evs
        .iter()
        .position(|e| matches!(e, Event::PlanUpdate { .. }))
        .expect("plan update");
    let end = evs
        .iter()
        .position(|e| matches!(e, Event::ToolCallEnd { .. }))
        .unwrap();
    assert!(pu < end);
    assert_eq!(h.record().plan.len(), 1);
}

#[tokio::test]
async fn settings_ops_reemit_session_and_apply() {
    let mut h = start(vec![], Opts::default());
    h.next().await;
    h.send(Op::SetModel {
        provider: "mock2".into(),
        model: "other".into(),
    });
    let e = h.next().await;
    assert!(
        matches!(e, Event::SessionConfigured { ref provider, ref model, .. } if provider == "mock2" && model == "other")
    );
    h.send(Op::SetMode {
        mode: AgentMode::Plan,
    });
    assert!(matches!(
        h.next().await,
        Event::SessionConfigured {
            mode: AgentMode::Plan,
            ..
        }
    ));
    h.send(Op::SetApprovalPolicy {
        policy: ApprovalPolicy::FullAuto,
    });
    assert!(matches!(
        h.next().await,
        Event::SessionConfigured {
            approval_policy: ApprovalPolicy::FullAuto,
            ..
        }
    ));
    h.send(Op::SetEffort {
        effort: Effort::Off,
    });
    assert!(matches!(
        h.next().await,
        Event::SessionConfigured {
            effort: Effort::Off,
            ..
        }
    ));
    h.send(Op::SetModel {
        provider: "missing".into(),
        model: "x".into(),
    });
    assert!(matches!(h.next().await, Event::Error { .. }));
    h.say("hi");
    h.until_turn_complete().await;
    let req = &h.provider.requests()[0];
    assert_eq!(req.model, "other");
    assert_eq!(req.effort, Some(Effort::Off));
    let rec = h.record();
    assert_eq!(
        (rec.provider.as_str(), rec.mode),
        ("mock2", AgentMode::Plan)
    );
}

#[tokio::test]
async fn restore_checkpoint_op() {
    let mut h = start(vec![], Opts::default());
    h.next().await;
    h.send(Op::RestoreCheckpoint {
        checkpoint_id: "cp9".into(),
    });
    assert!(
        matches!(h.next().await, Event::CheckpointCreated { checkpoint } if checkpoint.label.starts_with("before restore"))
    );
    assert!(
        matches!(h.next().await, Event::CheckpointRestored { checkpoint_id } if checkpoint_id == "cp9")
    );
    assert_eq!(
        *h.checkpoints.restored.lock().unwrap(),
        vec!["cp9".to_string()]
    );
}

#[tokio::test]
async fn agents_md_is_in_system_prompt() {
    let mut h = start(vec![], Opts::default());
    std::fs::write(
        h.dir.path().join("AGENTS.md"),
        "Always use tabs for indentation.",
    )
    .unwrap();
    h.say("hi");
    h.until_turn_complete().await;
    let sys = h.provider.requests()[0].system.clone().unwrap();
    assert!(sys.contains("Always use tabs for indentation."));
    assert!(sys.contains(&h.dir.path().display().to_string()));
}

#[tokio::test]
async fn shutdown_saves_and_completes() {
    let mut h = start(vec![], Opts::default());
    h.say("hi");
    h.until_turn_complete().await;
    h.send(Op::Shutdown);
    h.until(|e| matches!(e, Event::ShutdownComplete)).await;
    assert!(h.handle.events.recv().await.is_none());
    assert_eq!(h.record().messages.len(), 2);
    let _ = is_complete;
}

#[tokio::test]
async fn allow_listed_shell_runs_without_approval_or_checkpoint() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "shell", r#"{"command":"ls -la"}"#)])),
            Step::Events(calls(&[(
                "c2",
                "shell",
                r#"{"command":"python3 -m unittest"}"#,
            )])),
            Step::Events(text("ok")),
        ],
        Opts::default(),
    );
    h.say("look");
    let evs = h
        .until(|e| matches!(e, Event::ApprovalRequest { .. }))
        .await;
    assert_eq!(
        evs.iter()
            .filter(|e| matches!(e, Event::ApprovalRequest { .. }))
            .count(),
        1
    );
    let Event::ApprovalRequest {
        request_id,
        approval,
        ..
    } = evs.last().unwrap().clone()
    else {
        unreachable!()
    };
    assert!(
        matches!(approval, ApprovalKind::Command { ref command, .. } if command == "python3 -m unittest")
    );
    h.send(Op::Approval {
        request_id,
        decision: ApprovalDecision::Approve,
    });
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(
        *h.checkpoints.labels.lock().unwrap(),
        vec!["before shell: python3 -m unittest".to_string()]
    );
}

#[tokio::test]
async fn edit_user_message_truncates_and_reruns() {
    let mut h = start(
        vec![
            Step::Events(text("one")),
            Step::Events(text("two")),
            Step::Events(text("edited answer")),
        ],
        Opts::default(),
    );
    h.next().await;
    h.say("first question");
    h.until_turn_complete().await;
    h.say("second question");
    h.until_turn_complete().await;
    assert_eq!(h.record().messages.len(), 4);

    // Mismatched original text is rejected and history is untouched.
    h.send(Op::EditUserMessage {
        from_end: 1,
        original: "something else".into(),
        text: "x".into(),
    });
    let evs = h.until(|e| matches!(e, Event::Error { .. })).await;
    assert!(matches!(evs.last(), Some(Event::Error { .. })));
    assert_eq!(h.record().messages.len(), 4);

    // Editing the first prompt drops everything after it and reruns.
    h.send(Op::EditUserMessage {
        from_end: 1,
        original: "first question".into(),
        text: "first, edited".into(),
    });
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let rec = h.record();
    assert_eq!(rec.messages.len(), 2);
    assert_eq!(rec.messages[0].text(), "first, edited");
    assert_eq!(rec.messages[1].text(), "edited answer");
    let last_req = h.provider.requests().pop().unwrap();
    assert_eq!(
        last_req.messages.len(),
        1,
        "the model only sees the edited prompt"
    );

    // Out-of-range index is an error, not a panic.
    h.send(Op::EditUserMessage {
        from_end: 5,
        original: "first, edited".into(),
        text: "y".into(),
    });
    let evs = h.until(|e| matches!(e, Event::Error { .. })).await;
    assert!(matches!(evs.last(), Some(Event::Error { .. })));
}

#[tokio::test]
async fn rewind_drops_the_prompt_and_everything_after_it() {
    let mut h = start(
        vec![
            Step::Events(text("one")),
            Step::Events(text("two")),
            Step::Events(text("after rewind")),
        ],
        Opts::default(),
    );
    h.next().await;
    h.say("first question");
    h.until_turn_complete().await;
    h.say("second question");
    h.until_turn_complete().await;
    assert_eq!(h.record().messages.len(), 4);

    h.send(Op::RewindToUserMessage {
        from_end: 0,
        original: "second question".into(),
    });
    // Ops run in order: a rejected rewind afterwards proves the first one finished.
    h.send(Op::RewindToUserMessage {
        from_end: 9,
        original: "nope".into(),
    });
    h.until(|e| matches!(e, Event::Error { .. })).await;
    let rec = h.record();
    assert_eq!(rec.messages.len(), 2, "only the first exchange is left");
    assert_eq!(rec.messages[1].text(), "one");

    // The conversation continues from there.
    h.say("third question");
    h.until_turn_complete().await;
    let last_req = h.provider.requests().pop().unwrap();
    assert_eq!(last_req.messages.len(), 3);
}

/// The provider's verbatim blocks are kept with the assistant message (after
/// its other parts) and go back in the next request unchanged, in index order.
#[tokio::test]
async fn native_blocks_are_saved_and_sent_back() {
    let native = |index: u64, block: serde_json::Value| StreamEvent::NativeBlock { provider: "anthropic".into(), origin: "api.anthropic.com".into(), index, block };
    let mut first = vec![
        StreamEvent::ReasoningDelta { text: "hmm".into() },
        StreamEvent::ReasoningSignature { signature: "S".into() },
    ];
    first.extend(calls(&[("c1", "echo", r#"{"text":"x"}"#)]));
    // Out of order on purpose: the message keeps them by index.
    let at = first.len() - 2;
    first.insert(at, native(1, serde_json::json!({"type": "tool_use", "id": "c1", "name": "echo", "input": {"text": "x"}})));
    first.insert(at, native(0, serde_json::json!({"type": "thinking", "thinking": "hmm", "signature": "S"})));
    let mut h = start(vec![Step::Events(first), Step::Events(text("fine"))], Opts { policy: ApprovalPolicy::FullAuto, ..Default::default() });
    h.next().await;
    h.say("go");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let rec = h.record();
    let a = &rec.messages[1];
    assert!(matches!(a.parts.first(), Some(Part::Reasoning { .. })));
    match a.parts.last() {
        Some(Part::Native { provider, origin, content }) => {
            assert_eq!((provider.as_str(), origin.as_str()), ("anthropic", "api.anthropic.com"));
            assert_eq!(content[0]["type"], "thinking");
            assert_eq!(content[1]["type"], "tool_use");
        }
        p => panic!("expected the verbatim copy last, got {p:?}"),
    }
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    // Sent back unchanged (the reply's stats stay in the record).
    assert_eq!(reqs[1].messages[1].parts, a.parts);
    assert!(reqs[1].messages[1].stats.is_none() && a.stats.is_some());
}

/// A plan left with open steps while the model keeps working: after ten tool
/// calls a reminder follows the tool results, and stays in the history.
#[tokio::test]
async fn a_stale_plan_gets_a_reminder() {
    let ten: Vec<(String, &str, &str)> = (0..10).map(|i| (format!("e{i}"), "echo", r#"{"text":"x"}"#)).collect();
    let ten: Vec<(&str, &str, &str)> = ten.iter().map(|(a, b, c)| (a.as_str(), *b, *c)).collect();
    let mut h = start(
        vec![
            Step::Events(calls(&[("p1", "update_plan", "{}")])),
            Step::Events(calls(&ten)),
            Step::Events(text("done")),
        ],
        Opts { policy: ApprovalPolicy::FullAuto, ..Default::default() },
    );
    h.next().await;
    h.say("go");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let rec = h.record();
    let texts = |m: &Message| m.parts.iter().filter_map(|p| match p { Part::Text { text } => Some(text.clone()), _ => None }).collect::<Vec<_>>();
    assert_eq!(rec.messages[2].role, Role::Tool);
    assert!(texts(&rec.messages[2]).is_empty(), "the plan was just made");
    assert_eq!(rec.messages[4].role, Role::Tool);
    let t = texts(&rec.messages[4]);
    assert_eq!(t.len(), 1);
    assert!(t[0].contains("call update_plan now"));
    assert_eq!(h.provider.requests()[2].messages[4], rec.messages[4]);
    assert_history_valid(&rec.messages);
}

/// The model answers with steps of its plan still open: it is asked once to
/// update the plan, and the turn then ends.
#[tokio::test]
async fn an_open_plan_at_the_end_is_brought_up_to_date() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("p1", "update_plan", "{}")])),
            Step::Events(text("All done.")),
            Step::Events(calls(&[("p2", "update_plan", "{}")])),
            Step::Events(text("")),
        ],
        Opts { policy: ApprovalPolicy::FullAuto, ..Default::default() },
    );
    h.next().await;
    h.say("go");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let rec = h.record();
    assert_eq!(rec.messages[3].text(), "All done.");
    assert_eq!(rec.messages[4].role, Role::Tool);
    assert!(rec.messages[4].text().contains("call update_plan now"));
    // Asked once only: the plan (still open in this mock) doesn't loop.
    assert_eq!(h.provider.requests().len(), 4);
    assert_history_valid(&rec.messages);

    // A turn that didn't touch the plan isn't asked.
    h.provider.push(Step::Events(text("Sure.")));
    h.say("thanks");
    h.until_turn_complete().await;
    assert_eq!(h.provider.requests().len(), 5);
}

#[tokio::test]
async fn usage_says_what_fills_the_context() {
    let usage = Usage { input_tokens: 20_000, output_tokens: 10, ..Default::default() };
    let step = vec![
        StreamEvent::TextDelta { text: "Hi".into() },
        StreamEvent::Usage { usage },
        StreamEvent::Done { stop_reason: StopReason::EndTurn },
    ];
    let files = vec![("AGENTS.md", "Use tabs.")];
    let mut h = start(vec![Step::Events(step)], Opts { files, ..Default::default() });
    h.say("hello");
    let (evs, _) = h.until_turn_complete().await;
    let parts = evs
        .iter()
        .find_map(|e| match e {
            Event::TokenUsage { breakdown, .. } => breakdown.clone(),
            _ => None,
        })
        .expect("breakdown");
    let ids: Vec<&str> = parts.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, ["system", "memory", "tools", "messages", "reserved"]);
    assert_eq!(parts.iter().filter(|p| p.id != "reserved").map(|p| p.tokens).sum::<u64>(), 20_010);
    assert_eq!(parts[1].items[0].label, "AGENTS.md");
    assert_eq!(h.record().context_breakdown, Some(parts));
}

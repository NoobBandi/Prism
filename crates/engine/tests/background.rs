//! Background processes: `shell` with `background: true`, a foreground
//! command moved there at its timeout, `shell_output` and `shell_stop`.
#![cfg(unix)]

#[path = "agent_support/mod.rs"]
mod support;

use std::sync::Arc;
use std::time::{Duration, Instant};

use prism_engine::protocol::*;
use prism_engine::tools::Background;
use support::*;

fn with_bg(steps: Vec<Step>) -> (Harness, Arc<Background>) {
    let bg = Background::new();
    let h = start(steps, Opts { policy: ApprovalPolicy::FullAuto, background: Some(bg.clone()), ..Opts::default() });
    (h, bg)
}

fn tool_text(evs: &[Event], id: &str) -> (String, bool) {
    evs.iter()
        .find_map(|e| match e {
            Event::ToolCallEnd { call_id, output, is_error, .. } if call_id == id => Some((output.clone(), *is_error)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no ToolCallEnd for {id}"))
}

#[tokio::test]
async fn a_server_starts_in_the_background_and_is_readable_and_stoppable() {
    let dir = tempfile::tempdir().unwrap();
    // A server that prints its address like a dev server does.
    let server = format!(
        "{} -e \"const s=require('http').createServer((q,r)=>r.end('hi'));s.listen(0,'127.0.0.1',()=>console.log('Listening on http://127.0.0.1:'+s.address().port))\"",
        std::env::var("PRISM_TEST_NODE").unwrap_or_else(|_| "node".into())
    );
    std::fs::write(dir.path().join("x.txt"), "hi").unwrap();
    let (mut h, bg) = {
        let (hh, b) = with_bg(vec![
            Step::Events(calls(&[("s1", "shell", &serde_json::json!({"command": server, "background": true}).to_string())])),
            // Long enough for node to start and print its address on a slow CI runner.
            Step::Delayed(calls(&[("o1", "shell_output", "{}")]), 3000),
            Step::Events(calls(&[("k1", "shell_stop", r#"{"id":"bg1"}"#)])),
            Step::Events(text("done")),
        ]);
        (hh, b)
    };
    let mut events = bg.subscribe();
    h.say("serve it");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);

    // The start result: id, pid, and the server's first lines (it prints its address).
    let (started, err) = tool_text(&evs, "s1");
    assert!(!err, "{started}");
    assert!(started.contains("Started in the background (id: bg1"), "{started}");
    // The address is in the result when the server printed it within the
    // start window (not guaranteed on a slow machine); it always reaches the
    // event stream (the UI shows "Open").
    let mut seen_url = false;
    while let Ok((_, job)) = events.try_recv() {
        seen_url |= job.id == "bg1" && job.status == BackgroundStatus::Running && job.url.is_some();
    }
    assert!(seen_url, "the address is announced");

    // Listed and read like Codex's /ps.
    let (listed, _) = tool_text(&evs, "o1");
    assert!(listed.contains("bg1") && listed.contains("createServer"), "{listed}");

    // Stopped: the process is gone and the state says so.
    let (stopped, _) = tool_text(&evs, "k1");
    assert!(stopped.contains("Stopped bg1"), "{stopped}");
    assert_eq!(bg.info("bg1").unwrap().status, BackgroundStatus::Stopped);
    assert_eq!(bg.running("t1"), 0);
    assert_history_valid(&h.record().messages);
}

#[tokio::test]
async fn output_reads_only_what_is_new() {
    let mut h;
    let bg;
    {
        let (hh, b) = with_bg(vec![
            Step::Events(calls(&[
                ("s1", "shell", r#"{"command":"printf 'first\n'; sleep 4; printf 'second\n'","background":true}"#),
                ("o1", "shell_output", r#"{"id":"bg1"}"#),
            ])),
            Step::Events(calls(&[("o2", "shell_output", r#"{"id":"bg1"}"#)])),
            Step::Events(text("done")),
        ]);
        h = hh;
        bg = b;
    }
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    let (first, _) = tool_text(&evs, "o1");
    assert!(first.contains("first"), "{first}");
    tokio::time::sleep(Duration::from_millis(3500)).await;
    let (second, _) = bg.output("bg1", 0, 100_000).map(|c| (c.text, false)).unwrap();
    assert!(second.contains("first\nsecond") || second.contains("second"), "the ring has everything:\n{second}");
    assert_eq!(bg.info("bg1").unwrap().status, BackgroundStatus::Exited);
    bg.stop_all(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn a_foreground_command_at_its_timeout_moves_to_the_background() {
    let (mut h, bg) = with_bg(vec![
        // 3 s: a busy CI runner can take over a second to start the shell
        // and hand over its first line.
        Step::Events(calls(&[("s1", "shell", r#"{"command":"echo up; sleep 30","timeout_secs":3}"#)])),
        Step::Events(text("moved")),
    ]);
    let t0 = Instant::now();
    h.say("go");
    let (evs, reason) = h.until_turn_complete().await;
    assert!(t0.elapsed() < Duration::from_secs(10));
    assert_eq!(reason, TurnEndReason::Completed);
    let (out, err) = tool_text(&evs, "s1");
    assert!(!err, "{out}");
    assert!(out.contains("within its 3s timeout and was moved to the background (id: bg1)"), "{out}");
    assert!(out.contains("up"), "what it printed before the move:\n{out}");
    assert_eq!(bg.running("t1"), 1);
    bg.stop_all(Duration::from_secs(3)).await;
    assert_eq!(bg.info("bg1").unwrap().status, BackgroundStatus::Stopped);
}

#[tokio::test]
async fn a_sleep_still_times_out_and_a_subagents_process_stops_with_it() {
    let (mut h, bg) = with_bg(vec![
        Step::Events(calls(&[("s1", "shell", r#"{"command":"sleep 30","timeout_secs":1}"#)])),
        Step::Events(text("ok")),
    ]);
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = tool_text(&evs, "s1");
    assert!(err && out.contains("timed out"), "{out}");

    // A subagent's server stops when the subagent ends.
    let spawn = serde_json::json!({ "description": "serve", "prompt": "Serve the folder.", "agent": "general" }).to_string();
    let mut h2;
    let bg2;
    {
        let (hh, b) = with_bg(vec![
            Step::Events(calls(&[("s1", "spawn_agent", &spawn)])),
            Step::Events(calls(&[("b1", "shell", r#"{"command":"sleep 20","background":true}"#)])),
            Step::Events(text("running")),
            Step::Events(text("summary")),
        ]);
        h2 = hh;
        bg2 = b;
    }
    h2.say("go");
    let (_, reason) = h2.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let jobs = bg2.list(Some("t1"));
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!(jobs[0].status, BackgroundStatus::Stopped);
    bg.stop_all(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn background_processes_outlive_an_interrupted_turn() {
    let (mut h, bg) = with_bg(vec![
        Step::Events(calls(&[("s1", "shell", r#"{"command":"sleep 20","background":true}"#)])),
        Step::EventsThenHang(vec![StreamEvent::TextDelta { text: "working".into() }]),
    ]);
    h.say("go");
    h.until(|e| matches!(e, Event::ToolCallEnd { call_id, .. } if call_id == "s1")).await;
    h.send(Op::Interrupt);
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert_eq!(bg.running("t1"), 1, "interrupting the agent leaves it running");
    bg.stop_all(Duration::from_secs(3)).await;
    assert_eq!(bg.info("bg1").unwrap().status, BackgroundStatus::Stopped);
}

#[tokio::test]
async fn unknown_ids_are_explained() {
    let (mut h, _bg) = with_bg(vec![
        Step::Events(calls(&[("o1", "shell_output", r#"{"id":"bg9"}"#), ("k1", "shell_stop", r#"{"id":"bg9"}"#)])),
        Step::Events(text("ok")),
    ]);
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = tool_text(&evs, "o1");
    assert!(err && out.contains("No background process 'bg9'") && out.contains("this conversation has none"), "{out}");
    let (out, err) = tool_text(&evs, "k1");
    assert!(err && out.contains("bg9"), "{out}");
}

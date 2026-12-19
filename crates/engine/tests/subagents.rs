//! Subagents (`spawn_agent`) against a scripted mock provider. The parent and
//! its subagents share the provider, so scripts are consumed in request order.

#[path = "agent_support/mod.rs"]
mod support;

use std::time::{Duration, Instant};

use prism_engine::protocol::*;
use support::*;

fn spawn(id: &str, description: &str, prompt: &str, agent: &str) -> (String, String, String) {
    let args = serde_json::json!({ "description": description, "prompt": prompt, "agent": agent });
    (id.to_string(), "spawn_agent".to_string(), args.to_string())
}

fn spawn_calls(cs: &[(String, String, String)]) -> Vec<StreamEvent> {
    let refs: Vec<(&str, &str, &str)> = cs.iter().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str())).collect();
    calls(&refs)
}

fn tool_names(req: &ModelRequest) -> Vec<String> {
    req.tools.iter().map(|t| t.name.clone()).collect()
}

fn end_of<'a>(evs: &'a [Event], id: &str) -> (&'a str, bool) {
    evs.iter()
        .find_map(|e| match e {
            Event::ToolCallEnd { call_id, output, is_error, .. } if call_id == id => Some((output.as_str(), *is_error)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no ToolCallEnd for {id}"))
}

fn sub_event<'a>(e: &'a Event, id: &str) -> Option<&'a Event> {
    match e {
        Event::Subagent { call_id, event } if call_id == id => Some(event),
        _ => None,
    }
}

#[tokio::test]
async fn a_subagent_works_on_its_own_and_reports_back() {
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "find echo", "Use echo to say hi.", "explorer")])),
            Step::Events(calls(&[("e1", "echo", r#"{"text":"hi"}"#)])),
            Step::Events(text("Found it in a.rs")),
            Step::Events(text("All done")),
        ],
        Opts::default(),
    );
    h.say("look around");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);

    // The subagent's steps reach the front-end wrapped, tagged with the spawn call.
    assert!(evs.iter().any(|e| matches!(sub_event(e, "s1"), Some(Event::ToolCallBegin { name, .. }) if name == "echo")));
    assert!(evs.iter().any(|e| matches!(sub_event(e, "s1"), Some(Event::TurnComplete { reason: TurnEndReason::Completed, .. }))));
    assert!(!evs.iter().any(|e| matches!(sub_event(e, "s1"), Some(Event::ShutdownComplete))));
    // Only the report comes back to the parent.
    assert_eq!(end_of(&evs, "s1"), ("Found it in a.rs", false));

    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 4);
    assert!(tool_names(&reqs[0]).contains(&"spawn_agent".to_string()));
    let child = &reqs[1];
    assert!(child.system.as_deref().unwrap().contains("Prism subagent"));
    assert!(child.system.as_deref().unwrap().contains("READ-ONLY"));
    let names = tool_names(child);
    assert!(names.contains(&"echo".to_string()));
    assert!(!names.contains(&"spawn_agent".to_string()), "subagents can't start subagents");
    assert!(!names.contains(&"write_file".to_string()), "explorer is read-only");
    assert_eq!(child.messages[0].text(), "Use echo to say hi.", "the subagent starts with only its task");
    assert!(reqs[3].messages.iter().any(|m| m.parts.iter().any(|p| matches!(p, Part::ToolResult { call_id, content, .. } if call_id == "s1" && content == "Found it in a.rs"))));

    let rec = h.record();
    assert_history_valid(&rec.messages);
    let sub = &rec.subagents["s1"];
    assert_eq!((sub.agent.as_str(), sub.description.as_str()), ("explorer", "find echo"));
    assert_eq!(sub.mode, AgentMode::Plan);
    assert_eq!(sub.reason, Some(TurnEndReason::Completed));
    assert_eq!(sub.messages.len(), 4, "prompt, tool call, tool result, report");
    assert_eq!(sub.total_usage.input_tokens, 220);
    assert_eq!(rec.total_usage.input_tokens, 440, "the subagent's tokens count toward the conversation");
    assert!(h.checkpoints.labels.lock().unwrap().is_empty(), "read-only subagents need no checkpoint");
}

#[tokio::test]
async fn subagents_in_one_step_run_at_the_same_time() {
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "part a", "Do A.", "general"), spawn("s2", "part b", "Do B.", "general")])),
            Step::Delayed(text("one done"), 400),
            Step::Delayed(text("other done"), 400),
            Step::Events(text("both finished")),
        ],
        Opts::default(),
    );
    let t0 = Instant::now();
    h.say("do both");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(t0.elapsed() < Duration::from_millis(750), "ran one after the other: {:?}", t0.elapsed());
    let mut outs = vec![end_of(&evs, "s1").0.to_string(), end_of(&evs, "s2").0.to_string()];
    outs.sort();
    assert_eq!(outs, ["one done", "other done"]);
    let labels = h.checkpoints.labels.lock().unwrap().clone();
    assert_eq!(labels, ["before spawn_agent: part a, part b"], "one checkpoint before agents that may write");
    let rec = h.record();
    assert_history_valid(&rec.messages);
    assert_eq!(rec.subagents.len(), 2);
}

#[tokio::test]
async fn max_parallel_queues_the_rest() {
    let mut config = prism_engine::config::Config::default();
    config.agents.max_parallel = 1;
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "a", "A", "explorer"), spawn("s2", "b", "B", "explorer")])),
            Step::Delayed(text("first"), 300),
            Step::Delayed(text("second"), 300),
            Step::Events(text("done")),
        ],
        Opts { config, ..Opts::default() },
    );
    let t0 = Instant::now();
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    assert!(t0.elapsed() >= Duration::from_millis(600), "{:?}", t0.elapsed());
    assert_eq!(end_of(&evs, "s1").0, "first");
    assert_eq!(end_of(&evs, "s2").0, "second");
}

#[tokio::test]
async fn a_subagents_approval_is_asked_and_answered_through_the_conversation() {
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "write a", "Write a.txt.", "general")])),
            Step::Events(calls(&[("w1", "write_file", r#"{"path":"a.txt","content":"x"}"#)])),
            Step::Events(text("wrote a.txt")),
            // The parent writes too: "allow for this conversation" given to the subagent holds.
            Step::Events(calls(&[("w2", "write_file", r#"{"path":"b.txt","content":"y"}"#)])),
            Step::Events(text("ok")),
        ],
        Opts::default(),
    );
    h.say("write files");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    // The subagent's own tool row waits too.
    assert!(evs.iter().any(|e| matches!(sub_event(e, "s1"), Some(Event::ApprovalRequest { call_id, .. }) if call_id == "w1")));
    let request_id = match evs.last().unwrap() {
        Event::ApprovalRequest { request_id, call_id, tool, subagent, .. } => {
            assert_eq!((call_id.as_str(), tool.as_str()), ("s1", "write_file"));
            assert_eq!(subagent.as_ref().unwrap(), &SubagentRef { call_id: "w1".into(), label: "write a".into() });
            request_id.clone()
        }
        _ => unreachable!(),
    };
    assert!(h.writer.writes.lock().unwrap().is_empty());
    h.send(Op::Approval { request_id, decision: ApprovalDecision::ApproveForSession });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "the parent's own write was not asked again");
    assert_eq!(*h.writer.writes.lock().unwrap(), ["a.txt", "b.txt"]);
    assert_eq!(end_of(&evs, "s1"), ("wrote a.txt", false));
    assert_eq!(h.checkpoints.labels.lock().unwrap()[0], "before spawn_agent: write a");
    assert_history_valid(&h.record().messages);
}

#[tokio::test]
async fn deny_and_stop_on_a_subagents_request_ends_the_turn() {
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "write a", "Write a.txt.", "general")])),
            Step::Events(calls(&[("w1", "write_file", r#"{"path":"a.txt","content":"x"}"#)])),
            Step::Events(text("should not be asked")),
        ],
        Opts::default(),
    );
    h.say("write files");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { subagent: Some(_), .. })).await;
    let Event::ApprovalRequest { request_id, .. } = evs.last().unwrap().clone() else { unreachable!() };
    h.send(Op::Approval { request_id, decision: ApprovalDecision::Abort });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert!(h.writer.writes.lock().unwrap().is_empty());
    let (out, is_error) = end_of(&evs, "s1");
    assert!(is_error && out.contains("interrupted"), "{out}");
    assert_eq!(h.provider.requests().len(), 2, "the parent's step and the subagent's; nothing after the stop");
    assert_history_valid(&h.record().messages);
}

#[tokio::test]
async fn interrupting_the_turn_stops_its_subagents() {
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "long job", "Work forever.", "explorer")])),
            Step::EventsThenHang(vec![StreamEvent::TextDelta { text: "working".into() }]),
        ],
        Opts::default(),
    );
    h.say("start");
    h.until(|e| matches!(sub_event(e, "s1"), Some(Event::TextDelta { .. }))).await;
    h.send(Op::Interrupt);
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert!(evs.iter().any(|e| matches!(sub_event(e, "s1"), Some(Event::TurnComplete { reason: TurnEndReason::Interrupted, .. }))));
    let (out, is_error) = end_of(&evs, "s1");
    assert!(is_error && out.contains("interrupted"), "{out}");
    let rec = h.record();
    assert_history_valid(&rec.messages);
    assert_eq!(rec.subagents["s1"].reason, Some(TurnEndReason::Interrupted));
}

#[tokio::test]
async fn an_unknown_agent_is_refused_without_starting_anything() {
    let mut h = start(
        vec![
            Step::Events(spawn_calls(&[spawn("s1", "x", "Do X.", "wizard")])),
            Step::Events(text("sorry")),
        ],
        Opts::default(),
    );
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    let (out, is_error) = end_of(&evs, "s1");
    assert!(is_error && out.contains("Unknown agent 'wizard'"), "{out}");
    assert_eq!(h.provider.requests().len(), 2);
}

#[tokio::test]
async fn switched_off_subagents_are_not_offered() {
    let mut config = prism_engine::config::Config::default();
    config.agents.enabled = false;
    let mut h = start(
        vec![Step::Events(spawn_calls(&[spawn("s1", "x", "Do X.", "general")])), Step::Events(text("ok"))],
        Opts { config, ..Opts::default() },
    );
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    assert!(!tool_names(&h.provider.requests()[0]).contains(&"spawn_agent".to_string()));
    let (out, is_error) = end_of(&evs, "s1");
    assert!(is_error && out.contains("Unknown tool"), "{out}");
}

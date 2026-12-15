//! Tools that reach outside but can't change files (`web_fetch`): offered in
//! plan mode and to read-only subagents, still asked for, and no checkpoint
//! before them.

#[path = "agent_support/mod.rs"]
mod support;

use std::sync::Arc;

use async_trait::async_trait;
use prism_engine::protocol::*;
use prism_engine::tools::{DynTool, Tool, ToolContext, ToolError, ToolOutput, ToolRegistry};
use support::*;

/// Like web_fetch: needs approval, never touches files.
struct Fetch;
#[async_trait]
impl Tool for Fetch {
    fn name(&self) -> &str {
        "fetch"
    }
    fn description(&self) -> &str {
        "fetch a page"
    }
    fn parameters(&self) -> serde_json::Value {
        serde_json::json!({"type": "object", "properties": {"url": {"type": "string"}}})
    }
    fn is_read_only(&self) -> bool {
        false
    }
    fn changes_files(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::Other { description: format!("fetch {}", args["url"].as_str().unwrap_or("")) })
    }
    async fn run(&self, _args: serde_json::Value, _ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        Ok(ToolOutput::ok("the page"))
    }
}

fn with_fetch(o: Opts) -> Opts {
    Opts { extra_tools: Some(Arc::new(|| vec![Arc::new(Fetch) as DynTool])), ..o }
}

fn names(req: &ModelRequest) -> Vec<String> {
    req.tools.iter().map(|t| t.name.clone()).collect()
}

fn approve_next(evs: &[Event]) -> String {
    match evs.last() {
        Some(Event::ApprovalRequest { request_id, .. }) => request_id.clone(),
        e => panic!("expected an approval request, got {e:?}"),
    }
}

#[test]
fn plan_mode_offers_web_fetch_but_nothing_that_writes() {
    let plan = names_of(ToolRegistry::builtin().specs(AgentMode::Plan));
    for t in ["read_file", "list_dir", "grep", "repo_map", "update_plan", "web_fetch"] {
        assert!(plan.contains(&t.to_string()), "{t} missing from {plan:?}");
    }
    for t in ["write_file", "apply_patch", "shell"] {
        assert!(!plan.contains(&t.to_string()), "{t} offered in plan mode");
    }
    // The 9 file / shell / web tools, plus the 2 for background processes.
    assert_eq!(ToolRegistry::builtin().specs(AgentMode::Build).len(), 11);
}

fn names_of(specs: Vec<ToolSpec>) -> Vec<String> {
    specs.into_iter().map(|s| s.name).collect()
}

#[tokio::test]
async fn plan_mode_can_fetch_after_approval_without_a_checkpoint() {
    let mut h = start(
        vec![Step::Events(calls(&[("f1", "fetch", r#"{"url":"https://docs.example.com"}"#)])), Step::Events(text("read it"))],
        with_fetch(Opts { mode: AgentMode::Plan, ..Opts::default() }),
    );
    h.say("look it up");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let id = approve_next(&evs);
    h.send(Op::Approval { request_id: id, decision: ApprovalDecision::Approve });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(evs.iter().any(|e| matches!(e, Event::ToolCallEnd { call_id, output, is_error: false, .. } if call_id == "f1" && output == "the page")));
    let offered = names(&h.provider.requests()[0]);
    assert!(offered.contains(&"fetch".to_string()));
    assert!(!offered.contains(&"write_file".to_string()) && !offered.contains(&"shell".to_string()));
    assert!(h.checkpoints.labels.lock().unwrap().is_empty(), "fetching a page changes no files");
}

#[tokio::test]
async fn only_tools_that_change_files_get_a_checkpoint() {
    let mut h = start(
        vec![
            Step::Events(calls(&[("f1", "fetch", r#"{"url":"https://a.example"}"#)])),
            Step::Events(calls(&[("w1", "write_file", r#"{"path":"a.txt","content":"x"}"#)])),
            Step::Events(text("done")),
        ],
        with_fetch(Opts { policy: ApprovalPolicy::FullAuto, ..Opts::default() }),
    );
    h.say("fetch then write");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(*h.checkpoints.labels.lock().unwrap(), ["before write_file a.txt"]);
}

#[tokio::test]
async fn an_explorer_subagent_can_read_web_pages() {
    let spawn = serde_json::json!({ "description": "read the docs", "prompt": "Read https://docs.example.com.", "agent": "explorer" }).to_string();
    let mut h = start(
        vec![
            Step::Events(calls(&[("s1", "spawn_agent", &spawn)])),
            Step::Events(calls(&[("f1", "fetch", r#"{"url":"https://docs.example.com"}"#)])),
            Step::Events(text("The docs say X.")),
            Step::Events(text("summary")),
        ],
        with_fetch(Opts::default()),
    );
    h.say("research");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    match evs.last() {
        Some(Event::ApprovalRequest { call_id, tool, subagent: Some(s), .. }) => {
            assert_eq!((call_id.as_str(), tool.as_str(), s.call_id.as_str()), ("s1", "fetch", "f1"));
        }
        e => panic!("expected the subagent's approval request, got {e:?}"),
    }
    let id = approve_next(&evs);
    h.send(Op::Approval { request_id: id, decision: ApprovalDecision::Approve });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let child = &h.provider.requests()[1];
    let offered = names(child);
    assert!(offered.contains(&"fetch".to_string()), "{offered:?}");
    assert!(!offered.contains(&"write_file".to_string()));
    assert!(evs.iter().any(|e| matches!(e, Event::ToolCallEnd { call_id, output, .. } if call_id == "s1" && output == "The docs say X.")));
    assert!(h.checkpoints.labels.lock().unwrap().is_empty());
    assert_history_valid(&h.record().messages);
}

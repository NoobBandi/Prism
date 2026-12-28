//! Shared mocks for agent tests: scripted provider, mock tools, mock checkpointer.
#![allow(dead_code)]

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use prism_engine::agent::{self, Checkpointer, Services, ThreadEnv};
use prism_engine::config::Config;
use prism_engine::protocol::*;
use prism_engine::provider::{EventStream, Provider, ProviderError};
use prism_engine::tools::{Tool, ToolContext, ToolError, ToolOutput, ToolRegistry};
use prism_engine::ThreadHandle;
use serde_json::json;

pub enum Step {
    Events(Vec<StreamEvent>),
    /// Emit events, then never finish (for interrupt tests).
    EventsThenHang(Vec<StreamEvent>),
    /// Emit the first event, wait `ms`, then emit the rest.
    Delayed(Vec<StreamEvent>, u64),
    /// Wait `before` ms (the time to the first token), emit the first event,
    /// wait `after` ms, then emit the rest.
    Timed(Vec<StreamEvent>, u64, u64),
    ContextOverflow,
    HttpError,
    /// An HTTP error with this status and body.
    Refused(u16, &'static str),
}

#[derive(Default)]
pub struct MockProvider {
    pub scripts: Mutex<VecDeque<Step>>,
    pub requests: Mutex<Vec<ModelRequest>>,
    /// Says it continues a final assistant message (like vLLM).
    pub prefill: bool,
}

impl MockProvider {
    pub fn new(steps: Vec<Step>) -> Arc<Self> {
        Arc::new(Self { scripts: Mutex::new(steps.into()), requests: Mutex::new(vec![]), prefill: false })
    }
    pub fn push(&self, s: Step) {
        self.scripts.lock().unwrap().push_back(s);
    }
    pub fn requests(&self) -> Vec<ModelRequest> {
        self.requests.lock().unwrap().clone()
    }
}

#[async_trait]
impl Provider for MockProvider {
    fn id(&self) -> &str {
        "mock"
    }
    fn continues_final_message(&self) -> bool {
        self.prefill
    }
    async fn stream(&self, request: ModelRequest) -> Result<EventStream, ProviderError> {
        self.requests.lock().unwrap().push(request);
        let step = self.scripts.lock().unwrap().pop_front().unwrap_or_else(|| Step::Events(text("done")));
        match step {
            Step::Events(evs) => Ok(futures::stream::iter(evs.into_iter().map(Ok)).boxed()),
            Step::EventsThenHang(evs) => {
                Ok(futures::stream::iter(evs.into_iter().map(Ok)).chain(futures::stream::pending()).boxed())
            }
            Step::Delayed(mut evs, ms) => {
                let rest = evs.split_off(1.min(evs.len()));
                let first = futures::stream::iter(evs.into_iter().map(Ok));
                let delay = futures::stream::once(async move {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                })
                .filter_map(|_| async { None });
                Ok(first.chain(delay).chain(futures::stream::iter(rest.into_iter().map(Ok))).boxed())
            }
            Step::Timed(mut evs, before, after) => {
                let rest = evs.split_off(1.min(evs.len()));
                let wait = |ms: u64| {
                    futures::stream::once(async move {
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                    })
                    .filter_map(|_| async { None })
                };
                Ok(wait(before)
                    .chain(futures::stream::iter(evs.into_iter().map(Ok)))
                    .chain(wait(after))
                    .chain(futures::stream::iter(rest.into_iter().map(Ok)))
                    .boxed())
            }
            Step::ContextOverflow => Err(ProviderError::ContextLengthExceeded("too long".into())),
            Step::HttpError => Err(ProviderError::Http { status: 400, body: "bad request".into() }),
            Step::Refused(status, body) => Err(ProviderError::Http { status, body: body.into() }),
        }
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError> {
        Ok(vec![ModelInfo { id: "mock-model".into(), ..Default::default() }])
    }
}

pub fn text(t: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta { text: t.to_string() },
        StreamEvent::Usage { usage: Usage { input_tokens: 100, output_tokens: 10, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::EndTurn },
    ]
}

/// One assistant step calling the given tools `(id, name, args_json_string)`.
pub fn calls(cs: &[(&str, &str, &str)]) -> Vec<StreamEvent> {
    let mut v = vec![];
    for (id, name, args) in cs {
        v.push(StreamEvent::ToolCallStart { id: id.to_string(), name: name.to_string() });
        v.push(StreamEvent::ToolCallArgsDelta { id: id.to_string(), delta: args.to_string() });
        v.push(StreamEvent::ToolCallEnd { id: id.to_string() });
    }
    v.push(StreamEvent::Usage { usage: Usage { input_tokens: 120, output_tokens: 20, ..Default::default() } });
    v.push(StreamEvent::Done { stop_reason: StopReason::ToolUse });
    v
}

pub struct MockServices {
    pub provider: Arc<MockProvider>,
    pub window: u64,
    /// Settings as the host sees them now (None = threads keep their snapshot).
    pub live_config: Option<Arc<std::sync::Mutex<Config>>>,
}

#[async_trait]
impl Services for MockServices {
    fn provider(&self, provider_id: &str) -> anyhow::Result<Arc<dyn Provider>> {
        if provider_id == "missing" {
            anyhow::bail!("unknown provider 'missing'");
        }
        Ok(self.provider.clone())
    }
    fn current_config(&self) -> Option<Config> {
        self.live_config.as_ref().map(|c| c.lock().unwrap().clone())
    }
    async fn model_info(&self, provider_id: &str, model: &str) -> Option<ModelInfo> {
        Some(ModelInfo {
            id: model.into(),
            provider_id: Some(provider_id.into()),
            context_window: Some(self.window),
            max_output_tokens: Some(100_000),
            input_price_per_mtok: Some(1.0),
            output_price_per_mtok: Some(2.0),
            ..Default::default()
        })
    }
}

/// Read-only tool echoing `text` after `delay_ms`.
pub struct Echo;
#[async_trait]
impl Tool for Echo {
    fn name(&self) -> &str {
        "echo"
    }
    fn description(&self) -> &str {
        "echo"
    }
    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object", "properties": {"text": {"type": "string"}, "delay_ms": {"type": "integer"}}})
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        unreachable!()
    }
    async fn run(&self, args: serde_json::Value, _ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let d = args["delay_ms"].as_u64().unwrap_or(0);
        if d > 0 {
            tokio::time::sleep(Duration::from_millis(d)).await;
        }
        Ok(ToolOutput::ok(args["text"].as_str().unwrap_or("").to_string()))
    }
}

/// Mutating tool recording writes (does not touch disk).
#[derive(Default)]
pub struct Writer {
    pub writes: Mutex<Vec<String>>,
}
#[async_trait]
impl Tool for Writer {
    fn name(&self) -> &str {
        "write_file"
    }
    fn description(&self) -> &str {
        "write"
    }
    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}})
    }
    fn is_read_only(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::FileChange { path: args["path"].as_str().unwrap_or("").into(), diff: "+x".into() })
    }
    async fn run(&self, args: serde_json::Value, _ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        self.writes.lock().unwrap().push(args["path"].as_str().unwrap_or("").into());
        Ok(ToolOutput::ok("written"))
    }
}

/// Mutating shell-like tool (does not execute anything).
pub struct FakeShell;
#[async_trait]
impl Tool for FakeShell {
    fn name(&self) -> &str {
        "shell"
    }
    fn description(&self) -> &str {
        "shell"
    }
    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object", "properties": {"command": {"type": "string"}}})
    }
    fn is_read_only(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::Command { command: args["command"].as_str().unwrap_or("").into(), cwd: ctx.cwd.display().to_string(), sandbox_denied: None, always: vec![], ssh: false })
    }
    async fn run(&self, _args: serde_json::Value, _ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        Ok(ToolOutput::ok("ran"))
    }
}

/// Mutating tool that sleeps until cancelled.
pub struct Slow;
#[async_trait]
impl Tool for Slow {
    fn name(&self) -> &str {
        "slow"
    }
    fn description(&self) -> &str {
        "slow"
    }
    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object"})
    }
    fn is_read_only(&self) -> bool {
        false
    }
    async fn describe(&self, _: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::Other { description: "slow".into() })
    }
    async fn run(&self, _args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        tokio::select! {
            _ = ctx.cancel.cancelled() => Err(ToolError::Cancelled),
            _ = tokio::time::sleep(Duration::from_secs(30)) => Ok(ToolOutput::ok("slept")),
        }
    }
}

/// Read-only tool producing a large output.
pub struct Big;
#[async_trait]
impl Tool for Big {
    fn name(&self) -> &str {
        "big"
    }
    fn description(&self) -> &str {
        "big"
    }
    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object"})
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        unreachable!()
    }
    async fn run(&self, _args: serde_json::Value, _ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        Ok(ToolOutput::ok((0..5000).map(|i| format!("line {i}\n")).collect::<String>()))
    }
}

/// Read-only tool emitting a PlanUpdate.
pub struct Planner;
#[async_trait]
impl Tool for Planner {
    fn name(&self) -> &str {
        "update_plan"
    }
    fn description(&self) -> &str {
        "plan"
    }
    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object"})
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        unreachable!()
    }
    async fn run(&self, _args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let _ = ctx.events.send(Event::PlanUpdate { items: vec![PlanItem { step: "a".into(), status: PlanStatus::InProgress }] });
        Ok(ToolOutput::ok("plan updated"))
    }
}

#[derive(Default)]
pub struct MockCheckpoints {
    pub labels: Mutex<Vec<String>>,
    pub restored: Mutex<Vec<String>>,
}
impl Checkpointer for MockCheckpoints {
    fn snapshot(&self, label: &str, turn: u32) -> anyhow::Result<CheckpointInfo> {
        let mut l = self.labels.lock().unwrap();
        l.push(label.to_string());
        Ok(CheckpointInfo { id: format!("cp{}", l.len()), label: label.into(), created_at: "now".into(), turn })
    }
    fn restore(&self, id: &str) -> anyhow::Result<()> {
        self.restored.lock().unwrap().push(id.into());
        Ok(())
    }
}

pub struct Harness {
    pub provider: Arc<MockProvider>,
    pub writer: Arc<Writer>,
    pub checkpoints: Arc<MockCheckpoints>,
    pub handle: ThreadHandle,
    pub dir: tempfile::TempDir,
}

pub fn registry(writer: Arc<Writer>) -> ToolRegistry {
    let mut r = ToolRegistry::new();
    r.register(Arc::new(Echo));
    r.register(writer);
    r.register(Arc::new(Slow));
    r.register(Arc::new(Big));
    r.register(Arc::new(Planner));
    r.register(Arc::new(FakeShell));
    r
}

pub struct Opts {
    pub policy: ApprovalPolicy,
    pub mode: AgentMode,
    pub window: u64,
    pub config: Config,
    pub messages: Vec<Message>,
    pub live_config: Option<Arc<std::sync::Mutex<Config>>>,
    /// Tools offered next to the fixed ones (MCP).
    pub extra_tools: Option<prism_engine::tools::ToolSource>,
    /// Background processes (None: not available, as before).
    pub background: Option<std::sync::Arc<prism_engine::tools::Background>>,
    /// Notices already in the record (a reopened conversation).
    pub notices: Vec<ThreadNotice>,
    /// How full the context was when it was saved (a reopened conversation).
    pub context: Option<(u64, Vec<prism_protocol::ContextPart>)>,
    /// Offer the real `repo_map` tool (which also turns on the automatic map).
    pub repo_map: bool,
    /// Files written into the working folder before the thread starts.
    pub files: Vec<(&'static str, &'static str)>,
    /// SSH hosts (a manager, usually over the fake transport) and the ones attached.
    pub ssh: Option<std::sync::Arc<prism_engine::ssh::SshManager>>,
    pub ssh_hosts: Vec<String>,
    /// The provider continues a final assistant message (vLLM-like).
    pub prefill: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Self { policy: ApprovalPolicy::AlwaysAsk, mode: AgentMode::Build, window: 100_000, config: Config::default(), messages: vec![], live_config: None, extra_tools: None, background: None, notices: vec![], context: None, repo_map: false, files: vec![], ssh: None, ssh_hosts: vec![], prefill: false }
    }
}

pub fn start(steps: Vec<Step>, o: Opts) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    for (rel, text) in &o.files {
        let p = dir.path().join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    let provider = Arc::new(MockProvider { scripts: Mutex::new(steps.into()), requests: Mutex::new(vec![]), prefill: o.prefill });
    let writer = Arc::new(Writer::default());
    let checkpoints = Arc::new(MockCheckpoints::default());
    let cps = checkpoints.clone();
    let env = ThreadEnv {
        config: o.config,
        services: Arc::new(MockServices { provider: provider.clone(), window: o.window, live_config: o.live_config.clone() }),
        tools: {
            let mut r = registry(writer.clone());
            if o.background.is_some() {
                // Background tests run real commands (and read from the registry).
                r.register(Arc::new(prism_engine::tools::Shell));
                r.register(Arc::new(prism_engine::tools::ShellOutput));
                r.register(Arc::new(prism_engine::tools::ShellStop));
            }
            if o.repo_map {
                r.register(Arc::new(prism_engine::tools::RepoMap));
            }
            if let Some(src) = o.extra_tools {
                r.set_dynamic(src);
            }
            r
        },
        store: Some(prism_engine::store::ThreadStore::new(dir.path())),
        checkpoints: Some(Arc::new(move |_p: &Path| Ok(cps.clone() as Arc<dyn Checkpointer>))),
        skills_home: None,
        background: o.background.clone(),
        ssh: o.ssh.clone(),
    };
    let mut rec = agent::new_record("t1".into(), dir.path(), "mock".into(), "mock-model".into(), Effort::Medium, o.mode, o.policy);
    rec.messages = o.messages;
    if let Some((tokens, parts)) = o.context {
        rec.context_tokens = tokens;
        rec.context_breakdown = Some(parts);
    }
    rec.notices = o.notices;
    rec.ssh_hosts = o.ssh_hosts;
    let handle = agent::spawn_thread(env, rec);
    Harness { provider, writer, checkpoints, handle, dir }
}

impl Harness {
    pub fn send(&self, op: Op) {
        assert!(self.handle.submit(op));
    }
    pub fn say(&self, t: &str) {
        self.send(Op::UserMessage { text: t.into(), images: vec![] });
    }
    pub async fn next(&mut self) -> Event {
        tokio::time::timeout(Duration::from_secs(5), self.handle.events.recv()).await.expect("timeout waiting for event").expect("channel closed")
    }
    /// Collect events until (and including) the first event matching `pred`.
    pub async fn until(&mut self, pred: impl Fn(&Event) -> bool) -> Vec<Event> {
        let mut v = vec![];
        loop {
            let e = self.next().await;
            let stop = pred(&e);
            v.push(e);
            if stop {
                return v;
            }
        }
    }
    pub async fn until_turn_complete(&mut self) -> (Vec<Event>, TurnEndReason) {
        let evs = self.until(|e| matches!(e, Event::TurnComplete { .. })).await;
        let reason = match evs.last() {
            Some(Event::TurnComplete { reason, .. }) => *reason,
            _ => unreachable!(),
        };
        (evs, reason)
    }
    pub fn record(&self) -> ThreadRecord {
        prism_engine::store::ThreadStore::new(self.dir.path()).load("t1").unwrap()
    }
}

/// Every ToolCall in `msgs` is answered by a ToolResult in the next message.
pub fn assert_history_valid(msgs: &[Message]) {
    for (i, m) in msgs.iter().enumerate() {
        let ids: Vec<&str> = m.tool_calls().map(|(id, _, _)| id).collect();
        if ids.is_empty() {
            continue;
        }
        let next = msgs.get(i + 1).unwrap_or_else(|| panic!("tool calls at {i} without results"));
        assert_eq!(next.role, Role::Tool);
        let rids: Vec<&str> = next
            .parts
            .iter()
            .filter_map(|p| match p {
                Part::ToolResult { call_id, .. } => Some(call_id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(ids, rids, "results must match calls in order");
    }
}

pub fn tool_results(m: &Message) -> Vec<(String, String, bool)> {
    m.parts
        .iter()
        .filter_map(|p| match p {
            Part::ToolResult { call_id, content, is_error } => Some((call_id.clone(), content.clone(), *is_error)),
            _ => None,
        })
        .collect()
}

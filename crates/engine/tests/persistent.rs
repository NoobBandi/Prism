//! Keep working (persistent groups), driven by a fake wall clock: a run
//! starts, rests, is woken by the scheduler (on time, late after a sleep,
//! after a restart, by a background process, by the person), queues
//! approvals and questions while the person is away, pauses on its limits
//! before spending, and stops on the kill file.

#[path = "agent_support/mod.rs"]
mod support;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use prism_engine::agent::{self, Checkpointer, Services, ThreadEnv};
use prism_engine::config::{Config, PersistentConfig};
use prism_engine::persistent::{Clock, FakeClock, Hub, IndexEntry, Scheduler, WakeSink};
use prism_engine::protocol::*;
use prism_engine::provider::Provider;
use prism_engine::tools::Background;
use serde_json::json;
use support::*;

struct PS {
    providers: HashMap<String, Arc<MockProvider>>,
    hub: Arc<Hub>,
}

#[async_trait]
impl Services for PS {
    fn provider(&self, provider_id: &str) -> anyhow::Result<Arc<dyn Provider>> {
        self.providers.get(provider_id).map(|p| p.clone() as Arc<dyn Provider>).ok_or_else(|| anyhow::anyhow!("unknown provider {provider_id}"))
    }
    async fn model_info(&self, provider_id: &str, model: &str) -> Option<ModelInfo> {
        // "pricey" costs a fortune; "local" has no prices; the rest are cheap.
        let (i, o) = match provider_id {
            "pricey" => (Some(1000.0), Some(1000.0)),
            "local" => (None, None),
            _ => (Some(1.0), Some(2.0)),
        };
        Some(ModelInfo { id: model.into(), provider_id: Some(provider_id.into()), context_window: Some(100_000), max_output_tokens: Some(10_000), input_price_per_mtok: i, output_price_per_mtok: o, ..Default::default() })
    }
    fn persistent_hub(&self) -> Option<Arc<Hub>> {
        Some(self.hub.clone())
    }
}

/// Delivers the scheduler's ops to the test's thread, and remembers them.
#[derive(Default)]
struct Sink {
    ops: Mutex<HashMap<String, tokio::sync::mpsc::UnboundedSender<Submission>>>,
    sent: Mutex<Vec<(String, Op)>>,
}

impl WakeSink for Sink {
    fn send(&self, thread_id: &str, op: Op) {
        self.sent.lock().unwrap().push((thread_id.to_string(), op.clone()));
        if let Some(tx) = self.ops.lock().unwrap().get(thread_id) {
            let _ = tx.send(agent::persist::submission(op));
        }
    }
}

fn member(id: &str, provider: &str) -> GroupMember {
    GroupMember {
        id: id.into(),
        name: id.to_uppercase(),
        title: String::new(),
        color: String::new(),
        persona: String::new(),
        provider: provider.into(),
        model: format!("{provider}-model"),
        kind: MemberKind::Chat,
        permission: MemberPermission::Writer,
        can_assign: false,
        output_dir: None,
        image_size: None,
    }
}

fn team(policy: ApprovalPolicy, lead_provider: &str) -> Group {
    Group {
        id: "g1".into(),
        name: "Night shift".into(),
        description: String::new(),
        icon: String::new(),
        members: vec![member("lead", lead_provider), member("coder", "coder")],
        lead: "lead".into(),
        approval_policy: policy,
        budgets: GroupBudgets::default(),
        reply: ReplyMode::Lead,
        folder: None,
        persistent: None,
        created_at: String::new(),
        updated_at: String::new(),
    }
}

fn t0() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-12-19T02:00:00Z").unwrap().with_timezone(&Utc)
}

struct P {
    providers: HashMap<String, Arc<MockProvider>>,
    clock: Arc<FakeClock>,
    hub: Arc<Hub>,
    sink: Arc<Sink>,
    sched: Arc<Scheduler>,
    events: tokio::sync::mpsc::UnboundedReceiver<Event>,
    ops: tokio::sync::mpsc::UnboundedSender<Submission>,
    writer: Arc<Writer>,
    bg: Arc<Background>,
    dir: tempfile::TempDir,
    home: tempfile::TempDir,
    group: Group,
    config: Config,
    /// The real `shell` (background processes) instead of the fake one.
    real_shell: bool,
}

fn registry_with_shell(writer: Arc<Writer>) -> prism_engine::tools::ToolRegistry {
    let mut r = registry(writer);
    r.register(Arc::new(prism_engine::tools::Shell));
    r.register(Arc::new(prism_engine::tools::ShellOutput));
    r
}

impl P {
    fn new(group: Group, scripts: Vec<(&str, Vec<Step>)>) -> Self {
        Self::with(group, scripts, Config::default(), PersistentConfig::default())
    }

    fn with(group: Group, scripts: Vec<(&str, Vec<Step>)>, config: Config, pcfg: PersistentConfig) -> Self {
        Self::build(group, scripts, config, pcfg, false)
    }

    /// With the real `shell` (it starts background processes).
    fn with_shell(group: Group, scripts: Vec<(&str, Vec<Step>)>) -> Self {
        Self::build(group, scripts, Config::default(), PersistentConfig::default(), true)
    }

    fn build(group: Group, scripts: Vec<(&str, Vec<Step>)>, config: Config, pcfg: PersistentConfig, real_shell: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let clock = Arc::new(FakeClock::new(t0()));
        let hub = Hub::with_clock(clock.clone(), Some(home.path()), pcfg);
        let mut providers = HashMap::new();
        for id in ["lead", "coder", "pricey", "local", "rev"] {
            providers.insert(id.to_string(), MockProvider::new(vec![]));
        }
        for (id, steps) in scripts {
            for s in steps {
                providers[id].push(s);
            }
        }
        let sink = Arc::new(Sink::default());
        let bg = Background::new();
        let sched = Scheduler::new(hub.clone(), sink.clone(), Some(bg.clone()));
        let (tx, _) = tokio::sync::mpsc::unbounded_channel::<Submission>();
        let (_, rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
        let mut p = P { providers, clock, hub, sink, sched, events: rx, ops: tx, writer: Arc::new(Writer::default()), bg, dir, home, group, config, real_shell };
        let mut rec = agent::new_record("t1".into(), p.dir.path(), p.group.members[0].provider.clone(), "m".into(), Effort::Medium, AgentMode::Build, p.group.approval_policy);
        rec.group = Some(Box::new(GroupThread::new(p.group.clone())));
        p.spawn(rec);
        p
    }

    /// Start (or restart) the conversation's thread from a record.
    fn spawn(&mut self, rec: ThreadRecord) {
        let cps = Arc::new(MockCheckpoints::default());
        let env = ThreadEnv {
            config: self.config.clone(),
            services: Arc::new(PS { providers: self.providers.clone(), hub: self.hub.clone() }),
            tools: if self.real_shell { registry_with_shell(self.writer.clone()) } else { registry(self.writer.clone()) },
            store: Some(prism_engine::store::ThreadStore::new(self.dir.path())),
            checkpoints: Some(Arc::new(move |_p: &Path| Ok(cps.clone() as Arc<dyn Checkpointer>))),
            skills_home: Some(self.home.path().to_path_buf()),
            background: Some(self.bg.clone()),
            ssh: None,
        };
        let h = agent::spawn_thread(env, rec);
        self.sink.ops.lock().unwrap().insert("t1".into(), h.ops.clone());
        self.ops = h.ops;
        self.events = h.events;
    }

    fn send(&self, op: Op) {
        self.ops.send(agent::persist::submission(op)).unwrap();
    }

    fn start(&self, order: &str, done_when: Option<&str>) {
        self.send(Op::Persistent { action: PersistentAction::Start { order: order.into(), done_when: done_when.map(str::to_string), images: vec![], limits: RunLimits::default() } });
    }

    async fn until(&mut self, pred: impl Fn(&Event) -> bool) -> Vec<Event> {
        let mut v = vec![];
        loop {
            let e = match tokio::time::timeout(StdDuration::from_secs(8), self.events.recv()).await {
                Ok(e) => e.expect("closed"),
                Err(_) => panic!("timeout; events so far: {:#?}", v.iter().map(|e| format!("{e:?}").chars().take(300).collect::<String>()).collect::<Vec<_>>()),
            };
            let stop = pred(&e);
            v.push(e);
            if stop {
                return v;
            }
        }
    }

    async fn turn(&mut self) -> Vec<Event> {
        self.until(|e| matches!(e, Event::TurnComplete { .. })).await
    }

    fn record(&self) -> ThreadRecord {
        prism_engine::store::ThreadStore::new(self.dir.path()).load("t1").unwrap()
    }

    fn run(&self) -> PersistentRun {
        self.record().group.unwrap().persistent.expect("a run")
    }

    fn reqs(&self, provider: &str) -> Vec<ModelRequest> {
        self.providers[provider].requests()
    }

    fn advance(&self, d: Duration) {
        self.clock.advance(d);
    }

    fn sent(&self) -> Vec<(String, Op)> {
        std::mem::take(&mut *self.sink.sent.lock().unwrap())
    }

    /// The thread's index entry, once it is written (wait a moment for the thread).
    async fn entry_status(&self) -> Option<RunStatus> {
        self.hub.entry("t1").map(|e| e.status)
    }
}

fn call(id: &str, name: &str, args: serde_json::Value) -> (String, String, String) {
    (id.to_string(), name.to_string(), args.to_string())
}

fn step(cs: &[(String, String, String)]) -> Step {
    let v: Vec<(&str, &str, &str)> = cs.iter().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str())).collect();
    Step::Events(calls(&v))
}

fn rest(id: &str, minutes: f64, reason: &str) -> Step {
    step(&[call(id, "rest", json!({ "for_minutes": minutes, "reason": reason, "next_check": "look again" }))])
}

fn last_user_text(req: &ModelRequest) -> String {
    req.messages.iter().rev().find(|m| m.role == Role::User).map(|m| m.text()).unwrap_or_default()
}

fn notice_codes(rec: &ThreadRecord) -> Vec<String> {
    rec.notices.iter().filter(|n| n.kind == NoticeKind::Persistent).map(|n| n.message.clone()).collect()
}

// ── 1. start → post + rest → timer wake → finish ────────────────────────────

#[tokio::test]
async fn start_rest_timer_wake_finish() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![(
            "lead",
            vec![
                step(&[
                    call("k1", "set_checks", json!({ "checks": [{ "name": "CI on PR #12 is green", "kind": "judgement" }] })),
                    call("p1", "post", json!({ "text": "Watching CI for PR #12.", "notify": true })),
                    call("r1", "rest", json!({ "for_minutes": 0.5, "reason": "waiting for CI", "next_check": "check gh pr checks 12" })),
                ]),
                step(&[call("f1", "finish", json!({ "summary": "CI is green.", "evidence": "gh pr checks 12: all passed" }))]),
                // The independent review (no review member here: a read-only subagent on the lead's model).
                Step::Events(text("VERDICT: PASS")),
            ],
        )],
    );
    p.start("Watch CI on PR #12 and tell me when it is green", Some("CI is green"));
    let evs = p.turn().await;
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::Report, text, .. } if text.contains("PR #12"))));
    let run = p.run();
    assert_eq!(run.status, RunStatus::Resting);
    // Half a minute is below the shortest rest: clamped to 60 s.
    assert_eq!(run.rest.as_ref().unwrap().until.as_deref(), Some(prism_engine::persistent::fmt(t0() + Duration::seconds(60)).as_str()));
    assert_eq!(run.wakes.len(), 1);
    assert_eq!(run.wakes[0].why, WakeWhy::Start);
    assert_eq!(run.wakes[0].posts, 1);
    assert_eq!(run.wakes[0].outcome, WakeOutcome::Progress);
    assert_eq!(p.entry_status().await, Some(RunStatus::Resting));
    let plan = std::fs::read_to_string(p.home.path().join("groups/t1/plan.md")).unwrap();
    assert!(plan.contains("## Next check") && plan.contains("check gh pr checks 12"), "{plan}");
    let rec = p.record();
    assert_eq!(notice_codes(&rec), vec!["started"]);
    // The order is the person's message; the lead had the tools and the prompt.
    let r0 = &p.reqs("lead")[0];
    assert_eq!(last_user_text(r0), "Watch CI on PR #12 and tell me when it is green");
    assert!(r0.system.as_deref().unwrap().contains("# Keep working"));
    for t in ["rest", "post", "finish", "schedule"] {
        assert!(r0.tools.iter().any(|x| x.name == t), "{t} offered");
    }

    // Not yet due.
    p.advance(Duration::seconds(59));
    assert!(p.sched.tick().is_empty());
    p.advance(Duration::seconds(2));
    assert_eq!(p.sched.tick().len(), 1);
    p.turn().await;
    let rec = p.record();
    let run = rec.group.as_ref().unwrap().persistent.clone().unwrap();
    assert_eq!(run.status, RunStatus::Done);
    assert_eq!(run.finished.as_ref().unwrap().summary, "CI is green.");
    assert_eq!(run.wakes[1].why, WakeWhy::Timer);
    assert!(notice_codes(&rec).contains(&"done".to_string()));
    assert_eq!(rec.group.as_ref().unwrap().past_runs.len(), 1);
    assert_eq!(p.hub.entry("t1"), None, "an ended run leaves the index");
    // The wake message is the engine's, not the person's.
    let r1 = &p.reqs("lead")[1];
    let packet = last_user_text(r1);
    assert!(packet.starts_with("[Wake w2] ") && packet.contains("Standing order: Watch CI") && packet.contains("Done when: CI is green"), "{packet}");
    assert_history_valid(&rec.messages);
}

// ── finish needs evidence when done-when is set ─────────────────────────────

#[tokio::test]
async fn finish_without_evidence_is_refused() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![step(&[call("f1", "finish", json!({ "summary": "done" }))]), rest("r1", 5.0, "checking")])],
    );
    p.start("Make the tests pass", Some("cargo test passes"));
    let evs = p.turn().await;
    let refused = evs.iter().any(|e| matches!(e, Event::ToolCallEnd { call_id, is_error: true, output, .. } if call_id == "f1" && output.contains("evidence")));
    assert!(refused);
    assert_eq!(p.run().status, RunStatus::Resting);
}

// ── 2. a background process ending wakes the run ────────────────────────────

#[cfg(unix)]
#[tokio::test]
async fn a_watched_process_exit_wakes_the_run() {
    let mut p = P::with_shell(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![(
            "lead",
            vec![
                step(&[call("s1", "shell", json!({ "command": "sleep 4; echo built; exit 3", "background": true }))]),
                step(&[call("r1", "rest", json!({ "for_minutes": 60, "reason": "waiting for the build", "next_check": "read the build output", "watch_jobs": ["bg1"] }))]),
                rest("r2", 30.0, "will retry the build later"),
            ],
        )],
    );
    p.start("Build it and fix what breaks", None);
    let evs = p.turn().await;
    let outs: Vec<String> = evs.iter().filter_map(|e| match e {
        Event::ToolCallEnd { call_id, output, .. } => Some(format!("{call_id}: {output}")),
        _ => None,
    }).collect();
    let run = p.run();
    assert!(run.rest.as_ref().is_some_and(|r| !r.watch_jobs.is_empty()), "{outs:#?}");
    assert_eq!(run.rest.as_ref().unwrap().watch_jobs, vec!["bg1".to_string()]);
    assert_eq!(p.hub.entry("t1").unwrap().watch_jobs, vec!["bg1".to_string()]);
    // The scheduler notices the exit (no clock change: an event, not a timer).
    let mut fired = vec![];
    for _ in 0..120 {
        fired = p.sched.tick();
        if !fired.is_empty() {
            break;
        }
        tokio::time::sleep(StdDuration::from_millis(100)).await;
    }
    assert!(matches!(&fired[..], [(_, WakeWhy::Watch { job, detail })] if job == "bg1" && detail.contains("exited with code 3")), "{fired:?}");
    p.turn().await;
    let run = p.run();
    assert!(matches!(&run.wakes[1].why, WakeWhy::Watch { job, .. } if job == "bg1"));
    let packet = last_user_text(&p.reqs("lead")[2]);
    assert!(packet.contains("exited with code 3") && packet.contains("built"), "{packet}");
}

// ── 3. the person's message wakes the run at once; spend goes on ────────────

#[tokio::test]
async fn the_person_wakes_a_resting_run_and_spend_carries_on() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![rest("r1", 60.0, "waiting"), step(&[call("x", "echo", json!({"text": "hi"}))]), Step::Events(text("Sure, I'll check that too.")), rest("r2", 60.0, "waiting again")])],
    );
    p.start("Keep the docs in sync", None);
    p.turn().await;
    let spent1 = p.run().spent.cost_usd;
    assert!(spent1 > 0.0);
    p.advance(Duration::minutes(5));
    p.send(Op::UserMessage { text: "Also check the README".into(), images: vec![] });
    p.turn().await;
    let run = p.run();
    assert_eq!(run.wakes[1].why, WakeWhy::Person);
    assert!(run.spent.cost_usd > spent1, "spend is not reset by the person's message");
    assert_eq!(run.started_at, prism_engine::persistent::fmt(t0()), "the same run");
    // Its reply ended without rest: the run continues on its own after a while.
    assert_eq!(run.status, RunStatus::Resting);
    assert_eq!(run.rest.as_ref().unwrap().then, WakeWhy::Continue);
}

#[tokio::test]
async fn a_member_called_while_the_run_works_answers_inside_the_wake() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![
            ("lead", vec![Step::Timed(calls(&[("x", "echo", "{\"text\":\"hi\"}")]), 200, 0), rest("r1", 60.0, "waiting")]),
            ("coder", vec![Step::Events(text("It is in docs/"))]),
        ],
    );
    p.start("Keep the docs in sync", None);
    for _ in 0..200 {
        if !p.reqs("lead").is_empty() {
            break;
        }
        tokio::time::sleep(StdDuration::from_millis(5)).await;
    }
    p.send(Op::UserMessage { text: "@CODER where are the docs?".into(), images: vec![] });
    p.turn().await;
    assert_eq!(p.reqs("coder").len(), 1);
    let lead = p.reqs("lead");
    assert_eq!(lead.len(), 2);
    assert!(lead[1].messages.iter().any(|m| m.parts.iter().any(|x| matches!(x, Part::ToolResult { content, .. } if content.contains("It is in docs/")))));
    assert_eq!(p.run().status, RunStatus::Resting, "and the run rests as it meant to");
    assert_history_valid(&p.record().messages);
}

// ── 4. approvals while away: queued, granted once, refused otherwise, expire ─

#[tokio::test]
async fn approvals_while_away_wait_and_grant_one_run() {
    let write = |id: &str, path: &str| step(&[call(id, "write_file", json!({ "path": path, "content": "x" }))]);
    let mut p = P::new(
        team(ApprovalPolicy::AlwaysAsk, "lead"),
        vec![("lead", vec![write("w1", "notes.md"), rest("r1", 120.0, "waiting for approval"), write("w2", "notes.md"), write("w3", "other.md"), rest("r2", 120.0, "waiting")])],
    );
    p.hub.set_presence(false);
    p.advance(Duration::seconds(121));
    p.start("Write the notes", None);
    let evs = p.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "no live approval card while away");
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::NeedsYou, .. })));
    assert!(p.writer.writes.lock().unwrap().is_empty(), "not run");
    let run = p.run();
    assert_eq!(run.status, RunStatus::NeedsYou);
    assert_eq!(run.pending.len(), 1);
    assert_eq!(run.pending[0].id, "r1");
    let res = evs.iter().find_map(|e| match e {
        Event::ToolCallEnd { call_id, output, .. } if call_id == "w1" => Some(output.clone()),
        _ => None,
    });
    assert!(res.unwrap().contains("request r1"));

    // The person comes back and approves: an answer wakes the run, which runs it once.
    p.hub.set_presence(true);
    p.send(Op::Persistent { action: PersistentAction::Answer { request_id: "r1".into(), approve: Some(true), text: None, picks: vec![] } });
    // The grant runs the same call once; a different write still asks (the
    // person is back: a live approval) — deny it.
    let evs = p.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    assert_eq!(*p.writer.writes.lock().unwrap(), vec!["notes.md".to_string()], "the approved call ran once");
    let rid = evs.iter().find_map(|e| match e {
        Event::ApprovalRequest { request_id, call_id, .. } if call_id == "w3" => Some(request_id.clone()),
        _ => None,
    });
    p.send(Op::Approval { request_id: rid.unwrap(), decision: ApprovalDecision::Deny });
    p.turn().await;
    assert_eq!(p.writer.writes.lock().unwrap().len(), 1);
    let run = p.run();
    assert!(run.pending[0].used);
    assert!(matches!(run.wakes[1].why, WakeWhy::Answer { ref request } if request == "r1"));
    let packet = last_user_text(&p.reqs("lead")[2]);
    assert!(packet.contains("r1 approved"), "{packet}");
}

#[tokio::test]
async fn deny_and_stop_in_a_group_run_is_a_plain_deny() {
    // A group's turn isn't the person's to end: Abort denies the step and the
    // lead goes on (the run is not paused or stopped).
    let mut p = P::new(
        team(ApprovalPolicy::AlwaysAsk, "lead"),
        vec![("lead", vec![step(&[call("w1", "write_file", json!({ "path": "a.md", "content": "x" }))]), Step::Events(text("Not writing it, then.")), rest("r1", 60.0, "waiting")])],
    );
    p.start("Write a.md", None);
    let evs = p.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let rid = evs.iter().find_map(|e| match e {
        Event::ApprovalRequest { request_id, .. } => Some(request_id.clone()),
        _ => None,
    });
    p.send(Op::Approval { request_id: rid.unwrap(), decision: ApprovalDecision::Abort });
    let evs = p.turn().await;
    let out = evs.iter().find_map(|e| match e {
        Event::ToolCallEnd { call_id, output, .. } if call_id == "w1" => Some(output.clone()),
        _ => None,
    });
    let out = out.unwrap();
    assert!(out.contains("denied") && !out.contains("stopped the turn"), "{out}");
    assert!(p.writer.writes.lock().unwrap().is_empty());
    assert!(p.reqs("lead").len() >= 2, "the lead went on after the deny");
    let run = p.run();
    assert!(run.paused.is_none(), "{:?}", run.paused);
    assert!(run.status.active(), "{:?}", run.status);
}

#[tokio::test]
async fn unanswered_requests_expire_as_denied() {
    let mut g = team(ApprovalPolicy::AlwaysAsk, "lead");
    g.persistent = Some(PersistentDefaults { deadline_hours: 72, ..Default::default() });
    let mut p = P::new(
        g,
        vec![("lead", vec![step(&[call("w1", "write_file", json!({ "path": "a.md", "content": "x" }))]), Step::Events(text("I'll wait.")), rest("r2", 60.0, "denied; moving on")])],
    );
    p.hub.set_presence(false);
    p.advance(Duration::seconds(200));
    p.start("Write a.md", None);
    p.turn().await;
    let run = p.run();
    // Ended without rest while a request waits: needs you, no timer but the expiry.
    assert_eq!(run.status, RunStatus::NeedsYou);
    assert_eq!(run.rest.as_ref().unwrap().until, None);
    assert_eq!(prism_engine::persistent::next_due(&run), prism_engine::persistent::parse(&run.pending[0].expires_at));
    p.advance(Duration::hours(24) + Duration::minutes(1));
    assert_eq!(p.sched.tick().len(), 1);
    p.turn().await;
    let run = p.run();
    assert!(run.pending[0].answer.as_ref().unwrap().expired);
    let packet = last_user_text(&p.reqs("lead")[2]);
    assert!(packet.contains("r1 expired"), "{packet}");
    assert!(p.writer.writes.lock().unwrap().is_empty());
}

// ── 5. a durable question survives the wake and a restart ───────────────────

#[tokio::test]
async fn a_question_while_away_survives_a_restart() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![(
            "lead",
            vec![
                step(&[call("q1", "ask", json!({ "question": "Blue or green header?", "category": "taste", "default": "blue" }))]),
                rest("r1", 600.0, "waiting for the colour"),
                rest("r2", 60.0, "applying green"),
            ],
        )],
    );
    p.hub.set_presence(false);
    p.advance(Duration::seconds(130));
    p.start("Redesign the header", None);
    let evs = p.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::Question { .. })), "no live question while away");
    assert_eq!(p.run().pending[0].kind, PendingKind::Question);
    // Quit and start again.
    p.send(Op::Shutdown);
    p.until(|e| matches!(e, Event::ShutdownComplete)).await;
    let rec = p.record();
    p.spawn(rec);
    p.until(|e| matches!(e, Event::Persistent { .. })).await;
    p.send(Op::Persistent { action: PersistentAction::Answer { request_id: "r1".into(), approve: None, text: Some("green".into()), picks: vec![] } });
    p.turn().await;
    let packet = last_user_text(&p.reqs("lead")[2]);
    assert!(packet.contains("\"Blue or green header?\" answered: green"), "{packet}");
}

#[tokio::test]
async fn a_structured_question_while_away_keeps_its_items_and_reads_back_one_line_per_item() {
    let ask = json!({ "category": "taste", "question": "PR #12 is green:", "items": [
        { "header": "Merge", "question": "How to merge?", "options": ["Squash", "Merge commit"], "default": "Squash" },
        { "header": "Notify", "question": "Tell whom?", "options": ["#dev", "QA"], "multi": true, "default": ["#dev"] }
    ] });
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![step(&[call("q1", "ask", ask.clone())]), rest("r1", 600.0, "waiting"), rest("r2", 60.0, "merging"), step(&[call("q2", "ask", ask)]), rest("r3", 600.0, "waiting"), rest("r4", 60.0, "done")])],
    );
    p.hub.set_presence(false);
    p.advance(Duration::seconds(130));
    p.start("Merge the PR", None);
    p.turn().await;
    let req = p.run().pending[0].clone();
    assert_eq!((req.kind, req.summary.as_str(), req.items.len()), (PendingKind::Question, "PR #12 is green:", 2));
    assert_eq!(req.default.as_deref(), Some("Squash · #dev"));
    let picks = vec![AskPick { labels: vec!["Merge commit".into()], other: None }, AskPick { labels: vec!["#dev".into(), "QA".into()], other: None }];
    p.send(Op::Persistent { action: PersistentAction::Answer { request_id: "r1".into(), approve: None, text: Some("after lunch".into()), picks } });
    p.turn().await;
    assert_eq!(p.run().pending[0].answer.as_ref().unwrap().text.as_deref(), Some("① Merge: Merge commit\n② Notify: #dev, QA\nNote: after lunch"));
    let packet = last_user_text(&p.reqs("lead")[2]);
    assert!(packet.contains("\"PR #12 is green:\" answered:\n  ① Merge: Merge commit\n  ② Notify: #dev, QA\n  Note: after lunch"), "{packet}");
    // "Use defaults" on the request card: every item's default, spelled out.
    let due = prism_engine::persistent::next_due(&p.run()).unwrap();
    p.clock.set(due);
    assert_eq!(p.sched.tick().len(), 1);
    p.turn().await;
    let id = p.run().pending.iter().find(|r| r.open()).map(|r| r.id.clone()).expect("a second question");
    p.send(Op::Persistent { action: PersistentAction::Answer { request_id: id.clone(), approve: None, text: None, picks: vec![] } });
    p.turn().await;
    let r = p.run().pending.iter().find(|r| r.id == id).cloned().unwrap();
    assert_eq!(r.answer.unwrap().text.as_deref(), Some("① Merge: Squash (default)\n② Notify: #dev (default)"));
}

// ── 6. continuation, the step limit, the no-progress and blocker guards ─────

#[tokio::test]
async fn three_wakes_without_progress_pause_the_run() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![Step::Events(text("Starting.")), Step::Events(text("Nothing new.")), Step::Events(text("Still nothing.")), Step::Events(text("Hmm."))])],
    );
    p.start("Find something to improve", None);
    p.turn().await;
    let run = p.run();
    assert_eq!(run.status, RunStatus::Resting, "the start counts as progress: continue after the shortest rest");
    assert_eq!(run.rest.as_ref().unwrap().then, WakeWhy::Continue);
    let mut gaps = vec![];
    for _ in 0..3 {
        let due = prism_engine::persistent::next_due(&p.run()).unwrap();
        gaps.push((due - p.clock.now()).num_seconds());
        p.clock.set(due);
        assert_eq!(p.sched.tick().len(), 1);
        p.turn().await;
    }
    assert_eq!(gaps, vec![60, 60, 120], "then back off: 1, 2 minutes");
    let run = p.run();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.paused.as_ref().unwrap().reason, "no_progress");
    assert_eq!(run.wakes.iter().filter(|w| w.why == WakeWhy::Continue).count(), 3);
    assert!(p.sched.tick().is_empty(), "a paused run doesn't wake");
    // Resume: the guard starts over and the run wakes at once.
    p.send(Op::Persistent { action: PersistentAction::Resume { cost_usd: None, hours: None } });
    p.turn().await;
    assert!(notice_codes(&p.record()).contains(&"resumed".to_string()));
    assert_eq!(p.run().wakes.last().unwrap().why, WakeWhy::Manual);
}

#[tokio::test]
async fn the_same_blocker_three_times_pauses() {
    let blocked = |id: &str| step(&[call(id, "rest", json!({ "for_minutes": 5, "reason": "Waiting for the API key", "next_check": "retry", "state": "blocked" }))]);
    let mut p = P::new(team(ApprovalPolicy::FullAuto, "lead"), vec![("lead", vec![blocked("b1"), blocked("b2"), blocked("b3"), blocked("b4")])]);
    p.start("Deploy the bot", None);
    p.turn().await;
    for _ in 0..2 {
        let due = prism_engine::persistent::next_due(&p.run()).unwrap();
        p.clock.set(due);
        p.sched.tick();
        p.turn().await;
    }
    let run = p.run();
    // The start is progress; then the same blocker on w2 and w3 … the third time is w4.
    assert_eq!(run.status, RunStatus::Resting);
    let due = prism_engine::persistent::next_due(&run).unwrap();
    p.clock.set(due);
    p.sched.tick();
    let evs = p.turn().await;
    let run = p.run();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.paused.as_ref().unwrap().reason, "blocked");
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::Paused, .. })));
}

#[tokio::test]
async fn the_step_limit_continues_in_the_next_wake() {
    let config = Config { max_steps: 2, ..Default::default() };
    let echo = |id: &str| step(&[call(id, "echo", json!({ "text": "working" }))]);
    let mut p = P::with(team(ApprovalPolicy::FullAuto, "lead"), vec![("lead", vec![echo("e1"), echo("e2"), rest("r1", 10.0, "done for now")])], config, PersistentConfig::default());
    p.start("Migrate everything", None);
    p.turn().await;
    // The continuation runs at once, without the scheduler.
    p.turn().await;
    let run = p.run();
    assert_eq!(run.wakes.len(), 2);
    assert_eq!(run.wakes[1].why, WakeWhy::Continue);
    assert_eq!(run.status, RunStatus::Resting);
    assert!(p.sent().is_empty());
}

// ── 7. limits pause before spending; the global cap counts every run ────────

#[tokio::test]
async fn a_request_that_could_cross_the_budget_never_starts() {
    let pcfg = PersistentConfig { global_daily_cap_usd: 100.0, ..Default::default() };
    let mut p = P::with(team(ApprovalPolicy::FullAuto, "pricey"), vec![("pricey", vec![Step::Events(text("expensive"))])], Config::default(), pcfg);
    p.start("Do something costly", None);
    let evs = p.turn().await;
    assert!(p.reqs("pricey").is_empty(), "paused before the request");
    let run = p.run();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.paused.as_ref().unwrap().reason, "cost");
    assert!(run.paused.as_ref().unwrap().message.contains("could cost up to"));
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::Paused, .. })));
    assert_eq!(run.spent.cost_usd, 0.0);
    // More money from the pause banner: resume with +$20 and it runs.
    p.send(Op::Persistent { action: PersistentAction::Resume { cost_usd: Some(20.0), hours: None } });
    p.turn().await;
    assert_eq!(p.reqs("pricey").len(), 1);
}

/// A config where `ids` are served from this computer (self-hosted, nothing to pay).
fn served_locally(ids: &[&str]) -> Config {
    let mut c = Config::default();
    for id in ids {
        c.providers.insert(id.to_string(), prism_engine::config::ProviderConfig { kind: prism_engine::config::ProviderKind::OpenaiCompat, base_url: "http://127.0.0.1:11434/v1".into(), ..Default::default() });
    }
    c
}

#[tokio::test]
async fn a_group_whose_every_member_runs_locally_is_not_bounded_by_money() {
    // The same pricey step that pauses a priced run goes out: nothing is paid.
    let pcfg = PersistentConfig { global_daily_cap_usd: 1.0, ..Default::default() };
    let mut p = P::with(team(ApprovalPolicy::FullAuto, "pricey"), vec![("pricey", vec![Step::Events(text("done"))])], served_locally(&["pricey", "coder"]), pcfg.clone());
    p.hub.add_global(5.0);
    p.start("Do something costly", None);
    p.turn().await;
    assert_eq!(p.reqs("pricey").len(), 1, "the request went out");
    assert!(p.run().paused.is_none(), "{:?}", p.run().paused);
    // One member priced (the coder isn't local): the group keeps its money limits.
    let mut p = P::with(team(ApprovalPolicy::FullAuto, "pricey"), vec![("pricey", vec![Step::Events(text("done"))])], served_locally(&["pricey"]), PersistentConfig::default());
    p.start("Do something costly", None);
    p.turn().await;
    assert!(p.reqs("pricey").is_empty(), "paused before the request");
    assert_eq!(p.run().paused.as_ref().unwrap().reason, "cost");
}

#[tokio::test]
async fn a_group_run_has_no_per_day_cap_unless_config_sets_one() {
    // The group was saved with $1 a day (older Prism): ignored; the run's own budget allows the step.
    let mut g = team(ApprovalPolicy::FullAuto, "pricey");
    g.persistent = Some(PersistentDefaults { always_on: false, max_cost_usd: 1000.0, max_cost_per_day_usd: 1.0, deadline_hours: 24 });
    let mut p = P::new(g.clone(), vec![("pricey", vec![Step::Events(text("done"))])]);
    p.start("Do something costly", None);
    p.turn().await;
    let run = p.run();
    assert_eq!((run.budget.max_cost_usd, run.budget.max_cost_per_day_usd), (1000.0, 0.0));
    assert_eq!(p.reqs("pricey").len(), 1, "the request went out");
    assert!(run.paused.is_none(), "{:?}", run.paused);
    // config.toml sets one: every run gets it, groups too.
    let pcfg = PersistentConfig { max_cost_per_day_usd: 3.0, ..Default::default() };
    let mut p = P::with(g, vec![("pricey", vec![Step::Events(text("done"))])], Config::default(), pcfg);
    p.start("Do something costly", None);
    p.turn().await;
    let run = p.run();
    assert_eq!(run.budget.max_cost_per_day_usd, 3.0);
    assert!(p.reqs("pricey").is_empty(), "paused before the request");
    assert_eq!(run.paused.as_ref().unwrap().reason, "cost_day");
}

#[tokio::test]
async fn a_group_run_ignores_no_spending_limit() {
    // Groups don't offer 無上限: asked for anyway, the group's own limits stand.
    let mut p = P::new(team(ApprovalPolicy::FullAuto, "pricey"), vec![("pricey", vec![Step::Events(text("done"))])]);
    p.send(Op::Persistent { action: PersistentAction::Start { order: "Do something costly".into(), done_when: None, images: vec![], limits: RunLimits { no_spend_limit: true, ..Default::default() } } });
    p.turn().await;
    let run = p.run();
    assert!(!run.budget.no_spend_limit);
    assert_eq!(run.budget.max_cost_usd, PersistentDefaults::default().max_cost_usd);
    assert!(p.reqs("pricey").is_empty(), "paused before the request");
    assert_eq!(run.paused.as_ref().unwrap().reason, "cost");
}

#[tokio::test]
async fn the_global_daily_cap_pauses_a_run() {
    // Off unless config.toml sets it.
    let pcfg = PersistentConfig { global_daily_cap_usd: 10.0, ..Default::default() };
    let mut p = P::with(team(ApprovalPolicy::FullAuto, "lead"), vec![("lead", vec![Step::Events(text("hi"))])], Config::default(), pcfg);
    p.hub.add_global(9.995);
    p.start("Anything", None);
    p.turn().await;
    let run = p.run();
    assert_eq!(run.paused.as_ref().unwrap().reason, "global_cap");
    assert!(p.reqs("lead").is_empty());
}

#[tokio::test]
async fn local_models_are_bounded_by_tokens_and_pause_on_battery() {
    let mut p = P::new(team(ApprovalPolicy::FullAuto, "local"), vec![("local", vec![rest("r1", 5.0, "waiting"), rest("r2", 5.0, "waiting")])]);
    p.start("Watch the logs", None);
    p.turn().await;
    let run = p.run();
    assert!(run.local, "an unpriced model is a local one");
    assert!(run.spent.tokens > 0);
    assert_eq!(run.spent.cost_usd, 0.0);
    p.hub.set_on_battery(true);
    p.advance(Duration::minutes(6));
    assert!(p.sched.tick().is_empty(), "local models wait on battery");
    p.hub.set_on_battery(false);
    assert_eq!(p.sched.tick().len(), 1);
    p.turn().await;
}

// ── 8. restart: a resting run catches up once; a working one is told ────────

#[tokio::test]
async fn after_a_restart_overdue_runs_catch_up_and_working_runs_restart() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![rest("r1", 10.0, "waiting"), rest("r2", 10.0, "waiting"), Step::EventsThenHang(text("working on it")), rest("r3", 10.0, "after restart")])],
    );
    p.start("Keep an eye on it", None);
    p.turn().await;
    // Prism quits; it opens again 9 hours later with a new hub on the same home.
    p.send(Op::Shutdown);
    p.until(|e| matches!(e, Event::ShutdownComplete)).await;
    p.advance(Duration::hours(9));
    let hub2 = Hub::with_clock(p.clock.clone(), Some(p.home.path()), PersistentConfig::default());
    assert_eq!(hub2.entry("t1").unwrap().status, RunStatus::Resting, "the index survived");
    p.hub = hub2.clone();
    p.sched = Scheduler::new(hub2, p.sink.clone(), Some(p.bg.clone()));
    let rec = p.record();
    p.spawn(rec);
    assert!(p.sched.startup().is_empty(), "nothing was working");
    let fired = p.sched.tick();
    assert_eq!(fired.len(), 1);
    p.turn().await;
    let run = p.run();
    assert!(matches!(run.wakes[1].why, WakeWhy::CatchUp { missed: 1, .. }), "{:?}", run.wakes[1].why);
    let packet = last_user_text(&p.reqs("lead")[1]);
    assert!(packet.contains("Prism was asleep or closed"), "{packet}");

    // Crash mid-wake: the next wake hangs, the process "dies" (the channel closes).
    p.clock.set(prism_engine::persistent::next_due(&run).unwrap());
    p.sched.tick();
    p.until(|e| matches!(e, Event::TextDelta { .. })).await;
    let (dead_tx, _) = tokio::sync::mpsc::unbounded_channel::<Submission>();
    let old = std::mem::replace(&mut p.ops, dead_tx);
    p.sink.ops.lock().unwrap().remove("t1");
    drop(old);
    p.until(|e| matches!(e, Event::ShutdownComplete)).await;
    assert_eq!(p.run().status, RunStatus::Working, "left working");
    let hub3 = Hub::with_clock(p.clock.clone(), Some(p.home.path()), PersistentConfig::default());
    p.hub = hub3.clone();
    p.sched = Scheduler::new(hub3, p.sink.clone(), Some(p.bg.clone()));
    let rec = p.record();
    p.spawn(rec);
    assert_eq!(p.sched.startup().len(), 1);
    p.turn().await;
    let run = p.run();
    assert_eq!(run.wakes.last().unwrap().why, WakeWhy::Restarted);
    let packet = last_user_text(p.reqs("lead").last().unwrap());
    assert!(packet.contains("Prism stopped during your last wake"), "{packet}");
}

// ── 9. a sleeping Mac: the clock jumps; one catch-up wake ───────────────────

#[tokio::test]
async fn a_three_hour_sleep_gives_one_catch_up_wake() {
    let mut p = P::new(team(ApprovalPolicy::FullAuto, "lead"), vec![("lead", vec![rest("r1", 5.0, "waiting"), rest("r2", 5.0, "waiting")])]);
    p.start("Monitor", None);
    p.turn().await;
    p.sched.tick();
    p.advance(Duration::hours(3));
    assert_eq!(p.sched.tick().len(), 1);
    assert!(p.sched.tick().is_empty(), "not twice");
    p.turn().await;
    assert!(p.sched.tick().is_empty());
    assert!(matches!(p.run().wakes[1].why, WakeWhy::CatchUp { .. }));
}

// ── 10. the kill file stops a working run and blocks new wakes ──────────────

#[tokio::test]
async fn the_stop_file_pauses_and_blocks() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![rest("r1", 5.0, "waiting"), Step::EventsThenHang(text("long step")), rest("r2", 5.0, "x")])],
    );
    p.start("Work", None);
    p.turn().await;
    p.advance(Duration::minutes(6));
    p.sched.tick();
    p.until(|e| matches!(e, Event::TextDelta { .. })).await;
    // From Terminal: touch ~/.prism/persistent/STOP.
    std::fs::create_dir_all(p.home.path().join("persistent")).unwrap();
    std::fs::write(p.home.path().join("persistent/STOP"), "").unwrap();
    assert!(p.sched.tick().is_empty());
    p.turn().await;
    let run = p.run();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.paused.as_ref().unwrap().reason, "killed");
    assert!(matches!(&p.sent()[..], [.., (_, Op::Persistent { action: PersistentAction::PauseAll })]));
    // Resume all: the file goes, killed runs go on.
    p.hub.set_stopped(false).unwrap();
    p.send(Op::Persistent { action: PersistentAction::ResumeAll });
    p.turn().await;
    assert_eq!(p.run().status, RunStatus::Resting);
}

// ── 11. at most two runs work at once ───────────────────────────────────────

#[tokio::test]
async fn only_max_parallel_runs_wake_at_once() {
    let clock = Arc::new(FakeClock::new(t0()));
    let hub = Hub::with_clock(clock.clone(), None, PersistentConfig::default());
    let sink = Arc::new(Sink::default());
    let sched = Scheduler::new(hub.clone(), sink.clone(), None);
    for (i, id) in ["a", "b", "c"].iter().enumerate() {
        let mut run = prism_engine::persistent::new_run(format!("p{i}"), "x", None, Default::default(), t0());
        run.status = RunStatus::Resting;
        run.rest = Some(Rest { since: String::new(), until: Some(prism_engine::persistent::fmt(t0() + Duration::minutes(i as i64 + 1))), reason: String::new(), next_check: String::new(), watch_jobs: vec![], watch_pattern: None, then: WakeWhy::Timer });
        hub.update(IndexEntry::of(id, "G", &run, t0()));
    }
    clock.advance(Duration::minutes(10));
    let fired: Vec<String> = sched.tick().into_iter().map(|(t, _)| t).collect();
    assert_eq!(fired, vec!["a", "b"], "the earliest first; the third waits");
    assert!(sched.tick().is_empty(), "still two in flight");
    // One finishes its wake (it rests again).
    let mut a = hub.entry("a").unwrap();
    clock.advance(Duration::seconds(1));
    a.status = RunStatus::Resting;
    a.next_due = Some(prism_engine::persistent::fmt(clock.now() + Duration::hours(1)));
    a.updated_at = clock.now().to_rfc3339();
    hub.update(a);
    let fired: Vec<String> = sched.tick().into_iter().map(|(t, _)| t).collect();
    assert_eq!(fired, vec!["c"]);
}

// ── 12. pause, stop, extend, wake now from the person ───────────────────────

#[tokio::test]
async fn pause_stop_extend_and_wake_now() {
    let mut p = P::new(team(ApprovalPolicy::FullAuto, "lead"), vec![("lead", vec![rest("r1", 60.0, "waiting"), rest("r2", 60.0, "waiting")])]);
    p.start("Watch", None);
    p.turn().await;
    p.send(Op::Persistent { action: PersistentAction::WakeNow });
    p.turn().await;
    assert_eq!(p.run().wakes[1].why, WakeWhy::Manual);
    p.send(Op::Persistent { action: PersistentAction::Extend { cost_usd: Some(5.0), hours: Some(12) } });
    p.send(Op::Persistent { action: PersistentAction::Pause });
    p.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Paused)).await;
    let run = p.run();
    assert_eq!(run.budget.max_cost_usd, 15.0);
    assert_eq!(run.deadline_at, prism_engine::persistent::fmt(t0() + Duration::hours(36)));
    assert_eq!(p.entry_status().await, Some(RunStatus::Paused));
    p.send(Op::Persistent { action: PersistentAction::Stop });
    p.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Stopped)).await;
    assert_eq!(p.hub.entry("t1"), None);
    let rec = p.record();
    assert_eq!(rec.group.as_ref().unwrap().past_runs.len(), 1);
    assert!(notice_codes(&rec).ends_with(&["paused:user".to_string(), "stopped".to_string()]));
}

// ── 13. persistence never widens permission ─────────────────────────────────

#[tokio::test]
async fn away_never_bypasses_approval() {
    // (policy, sandbox available, command, runs while away?)
    let cases = [
        (ApprovalPolicy::AlwaysAsk, true, "echo hi > a.txt", false),
        (ApprovalPolicy::DangerousOnly, true, "npm run build", false),
        (ApprovalPolicy::FullAuto, true, "git push origin main", false),
        (ApprovalPolicy::FullAuto, true, "npm publish", false),
        (ApprovalPolicy::FullAuto, false, "npm run build", false),
        (ApprovalPolicy::FullAuto, true, "npm run build", true),
    ];
    for (policy, sandbox, cmd, runs) in cases {
        if sandbox && runs && prism_engine::sandbox::backend().is_none() {
            continue; // Full auto while away needs a sandbox this system lacks.
        }
        let mut p = P::new(
            team(policy, "lead"),
            vec![("lead", vec![step(&[call("c1", "shell", json!({ "command": cmd }))]), rest("r1", 60.0, "waiting")])],
        );
        // A fake shell keeps the commands from running for real.
        p.hub.set_sandbox(sandbox);
        p.hub.set_presence(false);
        p.advance(Duration::minutes(3));
        p.start("Ship it", None);
        let evs = p.turn().await;
        let out = evs.iter().find_map(|e| match e {
            Event::ToolCallEnd { call_id, output, .. } if call_id == "c1" => Some(output.clone()),
            _ => None,
        });
        let queued = out.as_deref().unwrap_or("").starts_with("Not run");
        assert_eq!(!queued, runs, "{policy:?} sandbox={sandbox} `{cmd}`: {out:?}");
        assert_eq!(p.run().pending.len(), usize::from(queued));
    }
}

#[tokio::test]
async fn mcp_like_and_outside_writes_wait_while_away_even_in_full_auto() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![step(&[call("w1", "write_file", json!({ "path": "../outside.txt", "content": "x" }))]), rest("r1", 60.0, "waiting")])],
    );
    p.hub.set_sandbox(true);
    p.hub.set_presence(false);
    p.advance(Duration::minutes(3));
    p.start("Tidy up", None);
    p.turn().await;
    assert!(p.writer.writes.lock().unwrap().is_empty());
    assert_eq!(p.run().pending.len(), 1);
}

// ── a member's spend counts toward the run ──────────────────────────────────

#[tokio::test]
async fn members_spend_counts_and_their_tools_stay_theirs() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![
            ("lead", vec![step(&[call("a1", "assign", json!({ "to": ["coder"], "brief": "Fix the bug in parser.rs" }))]), rest("r1", 30.0, "waiting for CI")]),
            ("coder", vec![Step::Events(text("Fixed it; parser.rs changed."))]),
        ],
    );
    p.start("Fix the parser bug and watch CI", None);
    p.turn().await;
    let run = p.run();
    let lead_cost: f64 = 0.0;
    assert!(run.spent.cost_usd > lead_cost);
    assert_eq!(run.wakes[0].outcome, WakeOutcome::Progress, "a member's report is progress");
    // Members never get rest/post/finish.
    let coder = &p.reqs("coder")[0];
    assert!(!coder.tools.iter().any(|t| matches!(t.name.as_str(), "rest" | "post" | "finish")));
    assert!(!coder.system.as_deref().unwrap_or("").contains("# Keep working"));
}

// ── schedules (phase 4) ──────────────────────────────────────────────────────

#[tokio::test]
async fn a_schedule_wakes_the_run_every_n_minutes() {
    let mut p = P::new(
        team(ApprovalPolicy::FullAuto, "lead"),
        vec![("lead", vec![step(&[call("s1", "schedule", json!({ "action": "add", "every_minutes": 30, "note": "check the queue" })), call("r1", "rest", json!({ "for_minutes": 600, "reason": "until the schedule", "next_check": "queue" }))]), rest("r2", 600.0, "again")])],
    );
    p.start("Check the queue every 30 minutes", None);
    p.turn().await;
    let run = p.run();
    assert_eq!(run.schedules.len(), 1);
    assert_eq!(prism_engine::persistent::next_due(&run), Some(t0() + Duration::minutes(30)));
    p.clock.set(t0() + Duration::minutes(30));
    assert_eq!(p.sched.tick().len(), 1);
    p.turn().await;
    let run = p.run();
    assert_eq!(run.wakes[1].why, WakeWhy::Schedule { id: "s1".into() });
    assert_eq!(run.schedules[0].next_at.as_deref(), Some(prism_engine::persistent::fmt(t0() + Duration::minutes(60)).as_str()));
    assert!(last_user_text(&p.reqs("lead")[1]).contains("schedule s1: check the queue"));
}



// ── verification: a group's run is reviewed by its review member ───────────

#[tokio::test]
async fn a_group_run_is_reviewed_by_its_review_member() {
    let mut g = team(ApprovalPolicy::FullAuto, "lead");
    let mut rev = member("checker", "rev");
    rev.name = "審查員".into();
    rev.permission = MemberPermission::Reviewer;
    rev.persona = "Reviews code for correctness.".into();
    g.members.push(rev);
    let mut p = P::new(
        g,
        vec![
            ("lead", vec![step(&[call("k1", "set_checks", json!({ "checks": [{ "name": "the plan is agreed", "kind": "judgement" }] }))]), step(&[call("f1", "finish", json!({ "summary": "Plan agreed." }))])]),
            ("rev", vec![Step::Events(text("Read the plan.\nVERDICT: PASS"))]),
        ],
    );
    p.start("Agree on a plan", None);
    let evs = p.turn().await;
    let out = evs.iter().find_map(|e| match e {
        Event::ToolCallEnd { call_id, output, .. } if call_id == "f1" => Some(output.clone()),
        _ => None,
    });
    assert!(out.unwrap().starts_with("Verified: 0 check(s) passed; the review passed"));
    let run = p.run();
    assert_eq!(run.status, RunStatus::Done);
    assert_eq!(run.reviews[0].by, "審查員");
    // The review member (its own model, its role) reviewed, read-only; not the lead's model.
    let r = p.reqs("rev");
    assert_eq!(r.len(), 1);
    assert!(r[0].system.as_deref().unwrap().contains("審查員") && r[0].system.as_deref().unwrap().contains("Reviews code for correctness."));
    assert!(r[0].tools.iter().all(|t| matches!(t.name.as_str(), "read_file" | "grep" | "list_dir" | "repo_map")));
    assert_eq!(p.reqs("lead").len(), 2);
}

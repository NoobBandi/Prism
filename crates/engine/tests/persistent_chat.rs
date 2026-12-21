//! Keep working in a chat (one agent, no group), driven by a fake wall clock:
//! a run starts from the chat, rests and wakes on time, on the person's
//! message and after a restart, remembers through its plan and its notes,
//! finishes with evidence, pauses on its limits before spending (the chat's
//! limits are chosen as it starts, else config.toml's), pauses when it is stuck,
//! queues approvals and questions while the person is away, and shares its
//! budget with the subagents it starts. Groups have their own suite
//! (`persistent.rs`).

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
use prism_engine::persistent::{Clock, FakeClock, Hub, Scheduler, WakeSink};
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

fn t0() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-12-19T02:00:00Z").unwrap().with_timezone(&Utc)
}

/// A chat thread on a fake clock, with its hub and scheduler.
struct C {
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
    config: Config,
    /// The real `shell` (Prism runs check commands for real) instead of the fake one.
    real_shell: bool,
}

impl C {
    fn new(policy: ApprovalPolicy, provider: &str, steps: Vec<Step>) -> Self {
        Self::with(policy, provider, steps, Config::default(), PersistentConfig::default())
    }

    /// With the real `shell`: check commands run for real, in the run's folder.
    fn with_shell(policy: ApprovalPolicy, provider: &str, steps: Vec<Step>, config: Config) -> Self {
        Self::build(policy, provider, steps, config, PersistentConfig::default(), true)
    }

    fn with(policy: ApprovalPolicy, provider: &str, steps: Vec<Step>, config: Config, pcfg: PersistentConfig) -> Self {
        Self::build(policy, provider, steps, config, pcfg, false)
    }

    fn build(policy: ApprovalPolicy, provider: &str, steps: Vec<Step>, config: Config, pcfg: PersistentConfig, real_shell: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let clock = Arc::new(FakeClock::new(t0()));
        let hub = Hub::with_clock(clock.clone(), Some(home.path()), pcfg);
        let mut providers = HashMap::new();
        for id in ["chat", "pricey", "local", "rev"] {
            providers.insert(id.to_string(), MockProvider::new(vec![]));
        }
        for s in steps {
            providers[provider].push(s);
        }
        let sink = Arc::new(Sink::default());
        let bg = Background::new();
        let sched = Scheduler::new(hub.clone(), sink.clone(), Some(bg.clone()));
        let (tx, _) = tokio::sync::mpsc::unbounded_channel::<Submission>();
        let (_, rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
        let mut c = C { providers, clock, hub, sink, sched, events: rx, ops: tx, writer: Arc::new(Writer::default()), bg, dir, home, config, real_shell };
        let rec = agent::new_record("t1".into(), c.dir.path(), provider.into(), "m".into(), Effort::Medium, AgentMode::Build, policy);
        c.spawn(rec);
        c
    }

    fn spawn(&mut self, rec: ThreadRecord) {
        let cps = Arc::new(MockCheckpoints::default());
        let env = ThreadEnv {
            config: self.config.clone(),
            services: Arc::new(PS { providers: self.providers.clone(), hub: self.hub.clone() }),
            tools: if self.real_shell {
                let mut r = registry(self.writer.clone());
                r.register(Arc::new(prism_engine::tools::Shell));
                r
            } else {
                registry(self.writer.clone())
            },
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
        self.start_with(order, done_when, RunLimits::default());
    }

    /// Start with the limits chosen in the chip's popover.
    fn start_with(&self, order: &str, done_when: Option<&str>, limits: RunLimits) {
        self.send(Op::Persistent { action: PersistentAction::Start { order: order.into(), done_when: done_when.map(str::to_string), images: vec![], limits } });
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
        let rec = self.record();
        assert!(rec.group.is_none(), "a chat");
        rec.persistent.expect("a run")
    }

    fn reqs(&self, provider: &str) -> Vec<ModelRequest> {
        self.providers[provider].requests()
    }

    /// Wake the run when it is due (the scheduler's tick at its time).
    async fn wake_when_due(&mut self) -> Vec<Event> {
        let due = prism_engine::persistent::next_due(&self.run()).expect("due");
        self.clock.set(due);
        assert_eq!(self.sched.tick().len(), 1);
        self.turn().await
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

fn output_of(evs: &[Event], id: &str) -> Option<String> {
    evs.iter().find_map(|e| match e {
        Event::ToolCallEnd { call_id, output, .. } if call_id == id => Some(output.clone()),
        _ => None,
    })
}

// ── start → post + rest (with notes) → wakes on time → finish with evidence ──

#[tokio::test]
async fn a_chat_run_starts_rests_wakes_on_time_and_finishes() {
    let mut c = C::new(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[
                call("k1", "set_checks", json!({ "checks": [{ "name": "status.txt says done", "kind": "judgement" }] })),
                call("u1", "update_plan", json!({ "plan": [] })),
            ]),
            step(&[
                call("p1", "post", json!({ "text": "Watching status.txt; it says running.", "notify": true })),
                call("r1", "rest", json!({ "for_minutes": 1, "reason": "status.txt says running", "next_check": "read status.txt", "notes": "status.txt said running at 02:00." })),
            ]),
            step(&[call("f1", "finish", json!({ "summary": "status.txt says done.", "evidence": "cat status.txt → done" }))]),
            // The independent review (a read-only subagent on the chat's model).
            Step::Events(text("Read status.txt: it says done.\nVERDICT: PASS")),
        ],
    );
    c.start("Watch status.txt and tell me when it says done", Some("status.txt says done"));
    let evs = c.turn().await;
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::Report, group, text } if text.contains("status.txt") && group.starts_with("Watch status.txt"))), "a report goes by the chat's title");
    let run = c.run();
    assert_eq!(run.status, RunStatus::Resting);
    assert_eq!(run.rest.as_ref().unwrap().until.as_deref(), Some(prism_engine::persistent::fmt(t0() + Duration::seconds(60)).as_str()));
    assert_eq!(run.notes, "status.txt said running at 02:00.");
    assert_eq!(run.budget, PersistentBudget::default(), "the chat's limits come from Settings");
    assert_eq!((run.wakes.len(), run.wakes[0].why.clone(), run.wakes[0].posts, run.wakes[0].outcome), (1, WakeWhy::Start, 1, WakeOutcome::Progress));
    let e = c.hub.entry("t1").expect("in the index");
    assert!(e.chat && e.group.starts_with("Watch status.txt") && e.status == RunStatus::Resting, "{e:?}");
    let rec = c.record();
    assert_eq!(notice_codes(&rec), vec!["started"]);
    assert_eq!(rec.title, "Watch status.txt and tell me when it says done");
    // The list shows the chat's run.
    let list = prism_engine::store::ThreadStore::new(c.dir.path()).list().unwrap();
    assert_eq!(list[0].persistent, Some(RunStatus::Resting));
    // The order is the person's message; the agent had the tools and the chat's prompt.
    let r0 = &c.reqs("chat")[0];
    assert_eq!(last_user_text(r0), "Watch status.txt and tell me when it says done");
    let sys = r0.system.as_deref().unwrap();
    assert!(sys.contains("# Keep working") && sys.contains("this conversation") && sys.contains("update_plan") && !sys.contains("group_plan"));
    for t in ["rest", "post", "finish", "schedule", "ask"] {
        assert!(r0.tools.iter().any(|x| x.name == t), "{t} offered");
    }
    assert!(!r0.tools.iter().any(|x| x.name == "assign" || x.name == "group_plan"));

    // Not due yet; then on time.
    c.clock.advance(Duration::seconds(59));
    assert!(c.sched.tick().is_empty());
    c.clock.advance(Duration::seconds(2));
    assert_eq!(c.sched.tick().len(), 1);
    c.turn().await;
    let rec = c.record();
    let run = rec.persistent.clone().unwrap();
    assert_eq!(run.status, RunStatus::Done);
    assert_eq!(run.finished.as_ref().unwrap().evidence, "cat status.txt → done");
    assert_eq!(run.wakes[1].why, WakeWhy::Timer);
    assert!(notice_codes(&rec).contains(&"done".to_string()));
    assert_eq!(rec.past_runs.len(), 1);
    assert_eq!(c.hub.entry("t1"), None, "an ended run leaves the index");
    // The wake packet carries the order, the plan and the notes (its memory).
    let packet = last_user_text(&c.reqs("chat")[2]);
    assert!(packet.starts_with("[Wake w2] ") && packet.contains("Standing order: Watch status.txt") && packet.contains("Done when: status.txt says done"), "{packet}");
    assert!(packet.contains("Your plan (update_plan):\n- [now] a") && packet.contains("Your notes from your last rest:\nstatus.txt said running"), "{packet}");
    assert_history_valid(&rec.messages);
    // Done: the tools are gone, the chat goes on as a chat.
    c.providers["chat"].push(Step::Events(text("Anything else?")));
    c.send(Op::UserMessage { text: "thanks".into(), images: vec![] });
    c.turn().await;
    let last = c.reqs("chat").last().cloned().unwrap();
    assert!(!last.tools.iter().any(|t| matches!(t.name.as_str(), "rest" | "post" | "finish" | "ask")));
    assert!(!last.system.as_deref().unwrap().contains("# Keep working"));
}

#[tokio::test]
async fn finish_needs_evidence_when_done_when_is_set() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![step(&[call("f1", "finish", json!({ "summary": "done" }))]), rest("r1", 5.0, "checking")]);
    c.start("Make the tests pass", Some("cargo test passes"));
    let evs = c.turn().await;
    assert!(output_of(&evs, "f1").unwrap().contains("evidence"));
    assert_eq!(c.run().status, RunStatus::Resting);
}

// ── the person's message wakes the run at once; the reply shows; spend goes on ──

#[tokio::test]
async fn the_person_wakes_a_resting_chat_and_spend_carries_on() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 60.0, "waiting"), Step::Events(text("Sure, I'll check the README too.")), rest("r2", 60.0, "waiting again")]);
    c.start("Keep the docs in sync", None);
    c.turn().await;
    let spent1 = c.run().spent.cost_usd;
    assert!(spent1 > 0.0);
    c.clock.advance(Duration::minutes(5));
    c.send(Op::UserMessage { text: "Also check the README".into(), images: vec![] });
    let evs = c.turn().await;
    assert!(evs.iter().any(|e| matches!(e, Event::AssistantMessageComplete { text } if text.contains("README"))));
    let run = c.run();
    assert_eq!(run.wakes[1].why, WakeWhy::Person);
    assert!(run.spent.cost_usd > spent1, "the person's message doesn't reset spend");
    assert_eq!(run.started_at, prism_engine::persistent::fmt(t0()), "the same run");
    // It answered without resting: the run continues on its own after a while.
    assert_eq!((run.status, run.rest.as_ref().unwrap().then.clone()), (RunStatus::Resting, WakeWhy::Continue));
    // The person's round is a turn with the run's tools (it may rest again).
    assert!(c.reqs("chat")[1].tools.iter().any(|t| t.name == "rest"));
    let rec = c.record();
    assert_eq!(rec.messages.iter().filter(|m| m.role == Role::User && !prism_engine::protocol::is_wake_text(&m.text())).count(), 2);
}

// ── limits: chosen as the run starts, else config.toml's; pause before spending

#[tokio::test]
async fn a_chat_run_takes_the_limits_chosen_as_it_starts() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 30.0, "waiting")]);
    c.start_with("Watch CI", Some("CI is green"), RunLimits { max_cost_usd: Some(20.0), max_cost_per_day_usd: Some(5.0), deadline_hours: Some(72), ..Default::default() });
    c.turn().await;
    let run = c.run();
    assert_eq!((run.budget.max_cost_usd, run.budget.max_cost_per_day_usd, run.budget.deadline_hours), (20.0, 5.0, 72));
    assert_eq!(run.deadline_at, prism_engine::persistent::fmt(t0() + Duration::hours(72)));
    assert_eq!(run.done_when.as_deref(), Some("CI is green"));
    assert_eq!(run.status, RunStatus::Resting);
    // The other limits keep their defaults.
    assert_eq!(run.budget.max_wakes_per_day, PersistentBudget::default().max_wakes_per_day);
}

#[tokio::test]
async fn limits_left_out_take_the_defaults() {
    // None chosen: the defaults ($10 a run, 24 hours, no per-day cap).
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 30.0, "waiting")]);
    c.start("Watch CI", None);
    c.turn().await;
    let run = c.run();
    assert_eq!((run.budget.max_cost_usd, run.budget.max_cost_per_day_usd, run.budget.deadline_hours), (10.0, 0.0, 24));
    assert_eq!(run.deadline_at, prism_engine::persistent::fmt(t0() + Duration::hours(24)));
    // Only the time chosen (a self-hosted model): the money limits stay
    // config.toml's; nonsense values are ignored, a deadline past 7 days is cut.
    let pcfg = PersistentConfig { max_cost_usd: 4.0, max_cost_per_day_usd: 2.0, ..Default::default() };
    let mut c = C::with(ApprovalPolicy::FullAuto, "local", vec![rest("r1", 30.0, "waiting")], Config::default(), pcfg);
    c.start_with("Watch the logs", None, RunLimits { max_cost_usd: Some(-1.0), max_cost_per_day_usd: None, deadline_hours: Some(24 * 30), ..Default::default() });
    c.turn().await;
    let run = c.run();
    assert_eq!((run.budget.max_cost_usd, run.budget.max_cost_per_day_usd, run.budget.deadline_hours), (4.0, 2.0, PersistentBudget::MAX_DEADLINE_HOURS));
}

#[tokio::test]
async fn a_chat_run_takes_its_limits_from_config_and_pauses_before_spending() {
    let pcfg = PersistentConfig { max_cost_usd: 4.0, max_cost_per_day_usd: 2.0, deadline_hours: 48, global_daily_cap_usd: 100.0, ..Default::default() };
    let mut c = C::with(ApprovalPolicy::FullAuto, "pricey", vec![Step::Events(text("expensive"))], Config::default(), pcfg);
    c.start("Do something costly", None);
    let evs = c.turn().await;
    assert!(c.reqs("pricey").is_empty(), "paused before the request");
    let run = c.run();
    assert_eq!((run.budget.max_cost_usd, run.budget.max_cost_per_day_usd), (4.0, 2.0));
    assert_eq!(run.deadline_at, prism_engine::persistent::fmt(t0() + Duration::hours(48)));
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.paused.as_ref().unwrap().reason, "cost");
    assert!(run.paused.as_ref().unwrap().message.contains("could cost up to"));
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::Paused, .. })));
    assert_eq!(run.spent.cost_usd, 0.0);
    assert!(notice_codes(&c.record()).contains(&"paused:cost".to_string()));
    // More money from the pause banner: resume with +$50 and it runs.
    c.send(Op::Persistent { action: PersistentAction::Resume { cost_usd: Some(50.0), hours: None } });
    c.turn().await;
    assert_eq!(c.reqs("pricey").len(), 1);
}

#[tokio::test]
async fn a_chat_run_has_no_per_day_cap_unless_config_sets_one() {
    // A step that costs more than $3: with no per-day cap it goes out (the run's own budget allows it).
    let roomy = RunLimits { max_cost_usd: Some(1000.0), ..Default::default() };
    let mut c = C::new(ApprovalPolicy::FullAuto, "pricey", vec![Step::Events(text("done"))]);
    c.start_with("Do something costly", None, roomy);
    c.turn().await;
    assert_eq!(c.run().budget.max_cost_per_day_usd, 0.0);
    assert_eq!(c.reqs("pricey").len(), 1, "the request went out");
    assert!(c.run().paused.is_none(), "{:?}", c.run().paused);
    // config.toml sets one ($3 a day): it applies, and the same step waits for tomorrow.
    let pcfg = PersistentConfig { max_cost_per_day_usd: 3.0, ..Default::default() };
    let mut c = C::with(ApprovalPolicy::FullAuto, "pricey", vec![Step::Events(text("done"))], Config::default(), pcfg);
    c.start_with("Do something costly", None, roomy);
    c.turn().await;
    assert_eq!(c.run().budget.max_cost_per_day_usd, 3.0);
    assert!(c.reqs("pricey").is_empty(), "paused before the request");
    assert_eq!(c.run().paused.as_ref().unwrap().reason, "cost_day");
}

#[tokio::test]
async fn a_run_without_a_spending_limit_is_bounded_by_time_only() {
    // 無上限: a step whose worst case is far past $10 goes out (a run with a limit pauses on it,
    // as the next test shows); then the deadline stops the run.
    let open = RunLimits { no_spend_limit: true, deadline_hours: Some(1), ..Default::default() };
    let mut c = C::new(ApprovalPolicy::FullAuto, "pricey", vec![Step::Events(text("done"))]);
    c.start_with("Do something costly", None, open);
    c.turn().await;
    let run = c.run();
    assert!(run.budget.no_spend_limit);
    assert_eq!(run.budget.max_cost_usd, PersistentBudget::default().max_cost_usd, "the amount is kept, unused");
    assert_eq!(c.reqs("pricey").len(), 1, "the request went out");
    assert!(run.paused.is_none(), "{:?}", run.paused);
    // Its tokens don't bound it either: far past the token budget, it still goes.
    let mut over = run.clone();
    over.spent.tokens = over.budget.max_tokens + 1;
    assert!(prism_engine::persistent::check_limits(&mut over, t0(), 0.0, 0.0).is_none());
    // Past its deadline, it stops.
    c.clock.set(t0() + Duration::hours(2));
    c.send(Op::Persistent { action: PersistentAction::WakeNow });
    c.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Paused)).await;
    assert_eq!(c.run().paused.as_ref().unwrap().reason, "deadline");
    assert_eq!(c.reqs("pricey").len(), 1, "no request after the deadline");
}

#[tokio::test]
async fn a_spending_limit_left_out_or_invalid_keeps_the_default() {
    // Zero, negative or not a number is never "no limit": the default ($10) stands, and pauses the pricey step.
    for amount in [Some(0.0), Some(-5.0), Some(f64::NAN), None] {
        let mut c = C::new(ApprovalPolicy::FullAuto, "pricey", vec![Step::Events(text("done"))]);
        c.start_with("Do something costly", None, RunLimits { max_cost_usd: amount, ..Default::default() });
        c.turn().await;
        let run = c.run();
        assert!(!run.budget.no_spend_limit, "{amount:?}");
        assert_eq!(run.budget.max_cost_usd, 10.0, "{amount:?}");
        assert!(c.reqs("pricey").is_empty(), "paused before the request ({amount:?})");
        assert_eq!(run.paused.as_ref().unwrap().reason, "cost");
    }
}

#[tokio::test]
async fn working_time_no_longer_bounds_a_run_only_its_deadline_does() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 30.0, "waiting"), rest("r2", 30.0, "still waiting")]);
    c.start("Keep an eye on it", None);
    c.turn().await;
    // Quit; the saved run (an older Prism's, with its 240-minute budget) has worked 5 hours.
    c.send(Op::Shutdown);
    c.until(|e| matches!(e, Event::ShutdownComplete)).await;
    let mut rec = c.record();
    let r = rec.persistent.as_mut().unwrap();
    r.budget.max_active_minutes = 240;
    r.spent.active_secs = 300 * 60;
    c.spawn(rec);
    // Its next wake goes ahead: it works on, it isn't paused.
    c.wake_when_due().await;
    let run = c.run();
    assert!(run.paused.is_none(), "{:?}", run.paused);
    assert_eq!(c.reqs("chat").len(), 2, "it worked on");
    assert!(run.spent.active_secs >= 300 * 60);
    assert!(last_user_text(&c.reqs("chat")[1]).contains("worked 300 min"), "the wake message states the minutes, of nothing");
    // How long still ends it: past its deadline (24 h) it stops.
    c.clock.set(t0() + Duration::hours(25));
    c.send(Op::Persistent { action: PersistentAction::WakeNow });
    c.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Paused)).await;
    assert_eq!(c.run().paused.as_ref().unwrap().reason, "deadline");
    assert_eq!(c.reqs("chat").len(), 2);
}

#[tokio::test]
async fn a_run_an_older_prism_paused_for_working_time_resumes() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 30.0, "waiting"), rest("r2", 30.0, "back at it")]);
    c.start("Keep an eye on it", None);
    c.turn().await;
    c.send(Op::Shutdown);
    c.until(|e| matches!(e, Event::ShutdownComplete)).await;
    let mut rec = c.record();
    let r = rec.persistent.as_mut().unwrap();
    r.budget.max_active_minutes = 240;
    r.spent.active_secs = 240 * 60;
    r.status = RunStatus::Paused;
    r.rest = None;
    r.paused = Some(PersistentPause { reason: "active_time".into(), message: "The run worked its time budget (240 minutes).".into(), at: prism_engine::persistent::fmt(t0()) });
    c.spawn(rec);
    // 繼續: it goes on at once, with no cap added back.
    c.send(Op::Persistent { action: PersistentAction::Resume { cost_usd: None, hours: None } });
    c.turn().await;
    let run = c.run();
    assert!(run.paused.is_none(), "{:?}", run.paused);
    assert_eq!(run.status, RunStatus::Resting);
    assert_eq!(c.reqs("chat").len(), 2, "it worked on");
    assert_eq!(run.budget.max_active_minutes, 240, "nothing added: it bounds nothing");
    assert!(notice_codes(&c.record()).contains(&"resumed".to_string()));
}

#[tokio::test]
async fn a_self_hosted_chat_run_is_not_bounded_by_money() {
    // A model served from this computer, even one a catalog prices: only time bounds the run.
    let mut config = Config::default();
    config.providers.insert("pricey".into(), prism_engine::config::ProviderConfig { kind: prism_engine::config::ProviderKind::OpenaiCompat, base_url: "http://100.101.1.2:8000/v1".into(), ..Default::default() });
    let pcfg = PersistentConfig { global_daily_cap_usd: 1.0, ..Default::default() };
    let mut c = C::with(ApprovalPolicy::FullAuto, "pricey", vec![Step::Events(text("done"))], config, pcfg);
    c.hub.add_global(5.0);
    c.start("Do something costly", None);
    c.turn().await;
    assert_eq!(c.reqs("pricey").len(), 1, "the request went out");
    assert!(c.run().paused.is_none(), "{:?}", c.run().paused);
}

#[tokio::test]
async fn no_global_cap_by_default() {
    // Other runs spent a lot today: a run whose own limits allow it still goes.
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![Step::Events(text("hi"))]);
    assert_eq!(c.hub.global_cap(), 0.0);
    c.hub.add_global(500.0);
    c.start("Anything", None);
    c.turn().await;
    assert_eq!(c.reqs("chat").len(), 1, "the request went out");
    assert!(c.run().paused.is_none(), "{:?}", c.run().paused);
}

#[tokio::test]
async fn the_global_daily_cap_counts_chats_and_groups_together() {
    // Only when config.toml sets one.
    let pcfg = PersistentConfig { global_daily_cap_usd: 10.0, ..Default::default() };
    let mut c = C::with(ApprovalPolicy::FullAuto, "chat", vec![Step::Events(text("hi"))], Config::default(), pcfg);
    // A group's runs spent nearly all of today's limit.
    c.hub.add_global(9.995);
    c.start("Anything", None);
    c.turn().await;
    assert_eq!(c.run().paused.as_ref().unwrap().reason, "global_cap");
    assert!(c.reqs("chat").is_empty());
}

#[tokio::test]
async fn a_local_model_is_bounded_by_tokens() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "local", vec![rest("r1", 5.0, "waiting"), rest("r2", 5.0, "waiting")]);
    c.start("Watch the logs", None);
    c.turn().await;
    let run = c.run();
    assert!(run.local, "an unpriced model is a local one");
    assert!(run.spent.tokens > 0);
    assert_eq!(run.spent.cost_usd, 0.0);
    c.hub.set_on_battery(true);
    c.clock.advance(Duration::minutes(6));
    assert!(c.sched.tick().is_empty(), "local models wait on battery");
}

// ── the stuck guard ─────────────────────────────────────────────────────────

#[tokio::test]
async fn three_wakes_without_progress_pause_a_chat() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![Step::Events(text("Starting.")), Step::Events(text("Nothing new.")), Step::Events(text("Still nothing.")), Step::Events(text("Hmm."))]);
    c.start("Find something to improve", None);
    c.turn().await;
    assert_eq!(c.run().rest.as_ref().unwrap().then, WakeWhy::Continue);
    let mut gaps = vec![];
    for _ in 0..3 {
        let due = prism_engine::persistent::next_due(&c.run()).unwrap();
        gaps.push((due - c.clock.now()).num_seconds());
        c.wake_when_due().await;
    }
    assert_eq!(gaps, vec![60, 60, 120], "then back off");
    let run = c.run();
    assert_eq!((run.status, run.paused.as_ref().unwrap().reason.as_str()), (RunStatus::Paused, "no_progress"));
    assert!(c.sched.tick().is_empty(), "a paused run doesn't wake");
}

#[tokio::test]
async fn a_moving_plan_is_progress_in_a_chat() {
    let mut c = C::new(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            Step::Events(text("Starting.")),
            // A wake that only writes its plan (it changed): progress, so no backoff.
            step(&[call("u1", "update_plan", json!({ "plan": [] }))]),
            Step::Events(text("Planned.")),
            Step::Events(text("Nothing.")),
        ],
    );
    c.start("Plan the migration", None);
    c.turn().await;
    c.wake_when_due().await;
    let run = c.run();
    assert_eq!(run.wakes[1].outcome, WakeOutcome::Progress, "{:?}", run.wakes[1]);
    assert_eq!(run.guard.no_progress, 0);
    c.wake_when_due().await;
    assert_eq!(c.run().wakes[2].outcome, WakeOutcome::NoProgress, "the same plan again is not progress");
}

// ── approvals and questions while away ──────────────────────────────────────

#[tokio::test]
async fn approvals_while_away_queue_in_a_chat_and_grant_one_run() {
    let write = |id: &str, path: &str| step(&[call(id, "write_file", json!({ "path": path, "content": "x" }))]);
    let mut c = C::new(ApprovalPolicy::AlwaysAsk, "chat", vec![write("w1", "notes.md"), rest("r1", 120.0, "waiting for approval"), write("w2", "notes.md"), rest("r2", 120.0, "waiting")]);
    c.hub.set_presence(false);
    c.clock.advance(Duration::seconds(121));
    c.start("Write the notes", None);
    let evs = c.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "no live approval card while away");
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::NeedsYou, text, .. } if text.contains("needs your approval"))));
    assert!(c.writer.writes.lock().unwrap().is_empty(), "not run");
    let run = c.run();
    assert_eq!(run.status, RunStatus::NeedsYou);
    assert_eq!((run.pending[0].id.as_str(), run.pending[0].kind, run.pending[0].from.as_str()), ("r1", PendingKind::Approval, ""));
    assert!(output_of(&evs, "w1").unwrap().contains("request r1"));
    assert_eq!(c.hub.entry("t1").unwrap().pending, 1);
    // The person answers later: the answer wakes the run, which runs it once.
    c.send(Op::Persistent { action: PersistentAction::Answer { request_id: "r1".into(), approve: Some(true), text: None, picks: vec![] } });
    c.turn().await;
    assert_eq!(*c.writer.writes.lock().unwrap(), vec!["notes.md".to_string()], "the approved call ran once");
    let run = c.run();
    assert!(run.pending[0].used);
    assert!(matches!(run.wakes[1].why, WakeWhy::Answer { ref request } if request == "r1"));
    assert!(last_user_text(&c.reqs("chat")[2]).contains("r1 approved"));
}

#[tokio::test]
async fn pushing_waits_while_away_even_in_full_auto() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![step(&[call("c1", "shell", json!({ "command": "git push origin main" }))]), rest("r1", 60.0, "waiting")]);
    c.hub.set_sandbox(true);
    c.hub.set_presence(false);
    c.clock.advance(Duration::minutes(3));
    c.start("Ship it", None);
    let evs = c.turn().await;
    assert!(output_of(&evs, "c1").unwrap().starts_with("Not run"), "never auto-approved");
    assert_eq!(c.run().pending.len(), 1);
}

#[tokio::test]
async fn a_chat_question_while_away_waits_and_survives_a_restart() {
    let mut c = C::new(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[call("q1", "ask", json!({ "question": "Blue or green header?", "category": "taste", "default": "blue" }))]),
            rest("r1", 600.0, "waiting for the colour"),
            rest("r2", 60.0, "applying green"),
        ],
    );
    c.hub.set_presence(false);
    c.clock.advance(Duration::seconds(130));
    c.start("Redesign the header", None);
    let evs = c.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::Question { .. })), "no live question while away");
    let req = c.run().pending[0].clone();
    assert_eq!((req.kind, req.summary.as_str(), req.default.as_deref()), (PendingKind::Question, "Blue or green header?", Some("blue")));
    // Quit and start again.
    c.send(Op::Shutdown);
    c.until(|e| matches!(e, Event::ShutdownComplete)).await;
    let rec = c.record();
    c.spawn(rec);
    c.until(|e| matches!(e, Event::Persistent { .. })).await;
    c.send(Op::Persistent { action: PersistentAction::Answer { request_id: "r1".into(), approve: None, text: Some("green".into()), picks: vec![] } });
    c.turn().await;
    let packet = last_user_text(&c.reqs("chat")[2]);
    assert!(packet.contains("\"Blue or green header?\" answered: green"), "{packet}");
}

#[tokio::test]
async fn a_present_person_gets_the_chat_question_live() {
    let mut c = C::new(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![step(&[call("q1", "ask", json!({ "question": "Which port?", "category": "taste", "default": "8080" }))]), rest("r1", 10.0, "waiting")],
    );
    c.start("Start the server", None);
    let evs = c.until(|e| matches!(e, Event::Question { .. })).await;
    let (rid, from) = evs.iter().find_map(|e| match e {
        Event::Question { request_id, from, .. } => Some((request_id.clone(), from.clone())),
        _ => None,
    }).unwrap();
    assert_eq!(from, "", "the chat's agent asks");
    c.send(Op::Answer { request_id: rid, answer: Some("3000".into()), picks: vec![] });
    let evs = c.turn().await;
    assert!(output_of(&evs, "q1").unwrap().contains("3000"));
}

// ── restart: a resting chat catches up once; a working one is told ──────────

#[tokio::test]
async fn after_a_restart_a_chat_catches_up_and_a_working_one_restarts() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 10.0, "waiting"), rest("r2", 10.0, "waiting"), Step::EventsThenHang(text("working on it")), rest("r3", 10.0, "after restart")]);
    c.start("Keep an eye on it", None);
    c.turn().await;
    // Prism quits; it opens again 9 hours later with a new hub on the same home.
    c.send(Op::Shutdown);
    c.until(|e| matches!(e, Event::ShutdownComplete)).await;
    c.clock.advance(Duration::hours(9));
    let hub2 = Hub::with_clock(c.clock.clone(), Some(c.home.path()), PersistentConfig::default());
    let e = hub2.entry("t1").unwrap();
    assert!(e.status == RunStatus::Resting && e.chat, "the index survived");
    c.hub = hub2.clone();
    c.sched = Scheduler::new(hub2, c.sink.clone(), Some(c.bg.clone()));
    let rec = c.record();
    c.spawn(rec);
    assert!(c.sched.startup().is_empty(), "nothing was working");
    assert_eq!(c.sched.tick().len(), 1);
    c.turn().await;
    let run = c.run();
    assert!(matches!(run.wakes[1].why, WakeWhy::CatchUp { missed: 1, .. }), "{:?}", run.wakes[1].why);
    assert!(last_user_text(&c.reqs("chat")[1]).contains("Prism was asleep or closed"));

    // Crash mid-wake: the next wake hangs and the process "dies".
    c.clock.set(prism_engine::persistent::next_due(&run).unwrap());
    c.sched.tick();
    c.until(|e| matches!(e, Event::TextDelta { .. })).await;
    let (dead_tx, _) = tokio::sync::mpsc::unbounded_channel::<Submission>();
    let old = std::mem::replace(&mut c.ops, dead_tx);
    c.sink.ops.lock().unwrap().remove("t1");
    drop(old);
    c.until(|e| matches!(e, Event::ShutdownComplete)).await;
    assert_eq!(c.run().status, RunStatus::Working, "left working");
    let hub3 = Hub::with_clock(c.clock.clone(), Some(c.home.path()), PersistentConfig::default());
    c.hub = hub3.clone();
    c.sched = Scheduler::new(hub3, c.sink.clone(), Some(c.bg.clone()));
    let rec = c.record();
    c.spawn(rec);
    assert_eq!(c.sched.startup().len(), 1);
    c.turn().await;
    assert_eq!(c.run().wakes.last().unwrap().why, WakeWhy::Restarted);
    assert!(last_user_text(c.reqs("chat").last().unwrap()).contains("Prism stopped during your last wake"));
}

#[tokio::test]
async fn a_missing_index_is_rebuilt_from_chat_records() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 10.0, "waiting")]);
    c.start("Watch it", None);
    c.turn().await;
    c.send(Op::Shutdown);
    c.until(|e| matches!(e, Event::ShutdownComplete)).await;
    std::fs::remove_file(c.home.path().join("persistent/index.json")).unwrap();
    // The real engine on the same home: its threads are in `<home>/threads`.
    let threads = c.home.path().join("threads");
    std::fs::create_dir_all(&threads).unwrap();
    std::fs::copy(c.dir.path().join("threads/t1.json"), threads.join("t1.json")).unwrap();
    let engine = prism_engine::Engine::with_home(Config::default(), c.home.path().to_path_buf());
    struct Nop;
    impl WakeSink for Nop {
        fn send(&self, _: &str, _: Op) {}
    }
    engine.start_persistent(Arc::new(Nop));
    let e = engine.persistent().entry("t1").expect("rebuilt");
    assert!(e.chat && e.status == RunStatus::Resting && e.group == "Watch it", "{e:?}");
}

// ── a subagent's spend counts toward the chat's run ─────────────────────────

#[tokio::test]
async fn a_subagents_spend_counts_toward_the_chats_run() {
    let mut c = C::new(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[call("s1", "spawn_agent", json!({ "description": "look around", "prompt": "List the files", "agent": "explorer" }))]),
            // The subagent's own step (the same provider).
            Step::Events(text("There are three files.")),
            rest("r1", 30.0, "waiting"),
        ],
    );
    c.start("Survey the project, then watch it", None);
    c.turn().await;
    let reqs = c.reqs("chat");
    assert_eq!(reqs.len(), 3);
    // The subagent got no run tools and no run prompt.
    assert!(!reqs[1].tools.iter().any(|t| matches!(t.name.as_str(), "rest" | "post" | "finish" | "ask")));
    assert!(!reqs[1].system.as_deref().unwrap_or("").contains("# Keep working"));
    // All three requests count: the chat's two tool calls (120 in, 20 out each)
    // and the subagent's answer (100 in, 10 out), at $1 / $2 per million.
    let run = c.run();
    let want = (2.0 * (120.0 + 2.0 * 20.0) + (100.0 + 2.0 * 10.0)) / 1_000_000.0;
    assert!((run.spent.cost_usd - want).abs() < 1e-12, "{} vs {want}", run.spent.cost_usd);
    assert_eq!(run.spent.tokens, 2 * 140 + 110);
    assert!((c.hub.global_today() - want).abs() < 1e-12, "and today's total for all runs");
}

// ── Pause all (the STOP file) pauses a chat too ─────────────────────────────

#[tokio::test]
async fn pause_all_pauses_a_chat_and_resume_all_lets_it_go_on() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 5.0, "waiting"), rest("r2", 5.0, "again")]);
    c.start("Work", None);
    c.turn().await;
    c.hub.set_stopped(true).unwrap();
    assert!(c.sched.tick().is_empty());
    assert!(matches!(&c.sink.sent.lock().unwrap()[..], [(id, Op::Persistent { action: PersistentAction::PauseAll })] if id == "t1"));
    c.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Paused)).await;
    assert_eq!(c.run().paused.as_ref().unwrap().reason, "killed");
    c.hub.set_stopped(false).unwrap();
    c.send(Op::Persistent { action: PersistentAction::ResumeAll });
    c.turn().await;
    assert_eq!(c.run().status, RunStatus::Resting);
}

#[tokio::test]
async fn a_chat_without_a_run_has_no_run_tools() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![Step::Events(text("hello"))]);
    c.send(Op::UserMessage { text: "hi".into(), images: vec![] });
    c.turn().await;
    let r = &c.reqs("chat")[0];
    assert!(!r.tools.iter().any(|t| matches!(t.name.as_str(), "rest" | "post" | "finish" | "schedule" | "ask")));
    assert!(!r.system.as_deref().unwrap().contains("# Keep working"));
    assert!(c.record().persistent.is_none());
    assert_eq!(c.hub.entry("t1"), None);
}

#[tokio::test]
async fn pause_stop_extend_and_wake_now_in_a_chat() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 60.0, "waiting"), rest("r2", 60.0, "waiting")]);
    c.start("Watch", None);
    c.turn().await;
    c.send(Op::Persistent { action: PersistentAction::WakeNow });
    c.turn().await;
    assert_eq!(c.run().wakes[1].why, WakeWhy::Manual);
    c.send(Op::Persistent { action: PersistentAction::Extend { cost_usd: Some(5.0), hours: Some(12) } });
    c.send(Op::Persistent { action: PersistentAction::Pause });
    c.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Paused)).await;
    let run = c.run();
    assert_eq!(run.budget.max_cost_usd, 15.0);
    assert_eq!(run.deadline_at, prism_engine::persistent::fmt(t0() + Duration::hours(36)));
    c.send(Op::Persistent { action: PersistentAction::Stop });
    c.until(|e| matches!(e, Event::Persistent { run: Some(r) } if r.status == RunStatus::Stopped)).await;
    assert_eq!(c.hub.entry("t1"), None);
    let rec = c.record();
    assert_eq!(rec.past_runs.len(), 1);
    assert!(notice_codes(&rec).ends_with(&["paused:user".to_string(), "stopped".to_string()]));
}

#[tokio::test]
async fn a_subagents_approval_while_away_waits_in_the_chats_run() {
    let mut c = C::new(
        ApprovalPolicy::AlwaysAsk,
        "chat",
        vec![
            step(&[call("s1", "spawn_agent", json!({ "description": "write the notes", "prompt": "Write notes.md", "agent": "general" }))]),
            // The subagent tries to write; then it reports.
            step(&[call("w1", "write_file", json!({ "path": "notes.md", "content": "x" }))]),
            Step::Events(text("I couldn't write it yet: it waits for approval.")),
            rest("r1", 30.0, "waiting for approval"),
        ],
    );
    c.hub.set_presence(false);
    c.clock.advance(Duration::minutes(3));
    c.start("Write the notes", None);
    let evs = c.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "no live card while away");
    assert!(c.writer.writes.lock().unwrap().is_empty(), "not run");
    let run = c.run();
    assert_eq!(run.pending.len(), 1, "the subagent's request waits in the chat's run");
    assert_eq!(run.status, RunStatus::NeedsYou);
    assert_eq!(c.hub.entry("t1").unwrap().group, "Write the notes", "the index keeps the chat's title");
}

#[tokio::test]
async fn editing_the_history_waits_until_the_run_is_paused_or_over() {
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![rest("r1", 60.0, "waiting")]);
    c.start("Watch it", None);
    c.turn().await;
    let n = c.record().messages.len();
    c.send(Op::RewindToUserMessage { from_end: 0, original: "Watch it".into() });
    let evs = c.until(|e| matches!(e, Event::Error { .. })).await;
    assert!(evs.iter().any(|e| matches!(e, Event::Error { message, .. } if message.contains("pause or end it"))));
    assert_eq!(c.record().messages.len(), n, "the history stays");
}

// ── verification: Prism runs the checks, then a review; failures are repairs ──

fn checks(list: serde_json::Value) -> (String, String, String) {
    call("k1", "set_checks", json!({ "checks": list }))
}

fn finish_call(id: &str, extra: serde_json::Value) -> (String, String, String) {
    let mut args = json!({ "summary": "done" });
    if let (Some(a), Some(x)) = (args.as_object_mut(), extra.as_object()) {
        a.extend(x.clone());
    }
    call(id, "finish", args)
}

#[tokio::test]
async fn a_failing_check_rejects_the_finish_and_the_run_repairs_without_asking() {
    // No done-when: the agent's own checks decide, nobody is asked to confirm.
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "done.txt exists", "kind": "command", "command": "test -f done.txt" }]))]),
            step(&[finish_call("f1", json!({}))]),
            step(&[call("s1", "shell", json!({ "command": "echo ok > done.txt" }))]),
            step(&[finish_call("f2", json!({ "approach": "created done.txt" }))]),
            Step::Events(text("VERDICT: PASS")),
        ],
        Config::default(),
    );
    c.start("Make sure done.txt exists", None);
    let evs = c.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::Question { .. })), "no confirmation asked");
    let f1 = output_of(&evs, "f1").unwrap();
    assert!(f1.contains("Not finished") && f1.contains("c1 done.txt exists — exit 1") && f1.contains("repair attempt 1"), "{f1}");
    let f2 = output_of(&evs, "f2").unwrap();
    assert!(f2.starts_with("Verified: 1 check(s) passed; the review passed"), "{f2}");
    let run = c.run();
    assert_eq!(run.status, RunStatus::Done);
    assert_eq!(run.attempts.len(), 1);
    assert_eq!((run.attempts[0].stage, run.attempts[0].failed.starts_with("c1 done.txt exists: exit 1")), (AttemptStage::Checks, true));
    assert_eq!(run.verify, Some(VerifyState::Verified));
    let v = run.finished.unwrap().verification.unwrap();
    assert!(v.reviewed && v.unresolved.is_empty());
    assert_eq!((v.repairs, v.rounds), (1, 1));
    assert!(v.checks[0].last.as_ref().unwrap().passed);
    // The reviewer had the order, the checks and the summary, in a fresh context.
    let review = c.reqs("chat").last().cloned().unwrap();
    let prompt = last_user_text(&review);
    assert!(prompt.contains("Make sure done.txt exists") && prompt.contains("c1 done.txt exists: command `test -f done.txt`") && prompt.contains("Earlier failed attempts"), "{prompt}");
    assert!(review.messages.len() == 1, "the reviewer starts fresh");
    assert!(review.tools.iter().all(|t| matches!(t.name.as_str(), "read_file" | "grep" | "list_dir" | "repo_map")), "read-only: {:?}", review.tools.iter().map(|t| &t.name).collect::<Vec<_>>());
}

#[tokio::test]
async fn with_a_done_when_the_evidence_comes_before_any_verification() {
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "it runs", "kind": "command", "command": "true" }]))]),
            step(&[finish_call("f1", json!({}))]),
            rest("r1", 5.0, "waiting"),
        ],
        Config::default(),
    );
    c.start("Add a --version flag", Some("`tool --version` prints the version"));
    let evs = c.turn().await;
    assert!(output_of(&evs, "f1").unwrap().contains("say how you verified it (evidence)"));
    let run = c.run();
    assert!(run.reviews.is_empty() && run.attempts.is_empty() && run.checks[0].last.is_none(), "nothing ran");
}

#[tokio::test]
async fn three_review_rounds_then_the_run_finishes_with_the_issues_unresolved() {
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "it runs", "kind": "command", "command": "true" }, { "name": "the README explains it", "kind": "judgement" }]))]),
            step(&[finish_call("f1", json!({ "evidence": "ran it" }))]),
            Step::Events(text("VERDICT: ISSUES\n1. The README wasn't updated\n2. No test for empty input")),
            step(&[finish_call("f2", json!({ "evidence": "ran it", "answers": "1. Updated the README. 2. Empty input can't happen: the CLI rejects it.", "approach": "README" }))]),
            Step::Events(text("VERDICT: ISSUES\n1. Still no test for empty input")),
            step(&[finish_call("f3", json!({ "evidence": "ran it", "approach": "explained empty input" }))]),
            Step::Events(text("VERDICT: ISSUES\n1. Still no test for empty input")),
        ],
        Config::default(),
    );
    c.start("Add a --version flag", Some("`tool --version` prints the version"));
    let evs = c.turn().await;
    let f1 = output_of(&evs, "f1").unwrap();
    assert!(f1.contains("review (round 1 of 3) found 2 issue(s)") && f1.contains("1. The README wasn't updated"), "{f1}");
    let f2 = output_of(&evs, "f2").unwrap();
    assert!(f2.contains("round 2 of 3") && f2.contains("After the next round the run finishes"), "{f2}");
    let f3 = output_of(&evs, "f3").unwrap();
    assert!(f3.contains("1 review issue(s) are listed as unresolved"), "{f3}");
    let run = c.run();
    assert_eq!(run.status, RunStatus::Done);
    assert_eq!(run.reviews.len(), 3);
    assert_eq!(run.attempts.iter().filter(|a| a.stage == AttemptStage::Review).count(), 2);
    let v = run.finished.unwrap().verification.unwrap();
    assert!(!v.reviewed);
    assert_eq!(v.unresolved, vec!["Still no test for empty input".to_string()]);
    assert_eq!((v.rounds, v.repairs), (3, 2));
    // The second review saw the first one's issues and the agent's answers.
    let reqs = c.reqs("chat");
    let second = reqs.iter().filter(|r| r.messages.len() == 1 && last_user_text(r).starts_with("Review whether")).nth(1).cloned().unwrap();
    let p = last_user_text(&second);
    assert!(p.contains("Issues from the previous review (round 1)") && p.contains("Empty input can't happen"), "{p}");
}

#[tokio::test]
async fn checks_are_revised_with_a_reason_and_never_all_dropped() {
    let mut c = C::new(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "tests", "kind": "command", "command": "cargo test" }]))]),
            step(&[call("k2", "set_checks", json!({ "checks": [{ "name": "builds", "kind": "command", "command": "cargo build" }] }))]),
            step(&[call("k3", "set_checks", json!({ "checks": [], "reason": "nothing works here" }))]),
            step(&[call("k4", "set_checks", json!({ "checks": [{ "name": "builds", "kind": "command", "command": "cargo build" }], "reason": "the tests need a database" }))]),
            rest("r1", 5.0, "waiting"),
        ],
    );
    c.start("Fix the build", None);
    let evs = c.turn().await;
    assert!(output_of(&evs, "k1").unwrap().starts_with("Checks set (revision 1)"));
    assert!(output_of(&evs, "k2").unwrap().contains("needs a reason"));
    assert!(output_of(&evs, "k3").unwrap().contains("Removing every mechanical check needs a judgement check"));
    assert!(output_of(&evs, "k4").unwrap().starts_with("Checks set (revision 2)"));
    let run = c.run();
    assert_eq!(run.check_revisions.len(), 2);
    assert_eq!(run.check_revisions[1].reason, "the tests need a database");
    assert_eq!(run.checks[0].name, "builds");
    // The wake packet of the next wake carries the checks.
    let packet = prism_engine::persistent::prompt::wake_packet("w2", &WakeWhy::Timer, &run, t0(), prism_engine::persistent::prompt::Memory::Chat(&[]));
    assert!(packet.contains("Verification (Prism runs these at finish):\n- c1 builds: command `cargo build`"), "{packet}");
}

#[tokio::test]
async fn the_same_failure_three_times_posts_a_blocker_and_pauses() {
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "server answers", "kind": "command", "command": "echo 'error: connection refused' >&2; exit 7" }]))]),
            step(&[finish_call("f1", json!({ "approach": "started the server" }))]),
            step(&[finish_call("f2", json!({ "approach": "changed the port to 8081" }))]),
            step(&[finish_call("f3", json!({ "approach": "restarted it with sudo" }))]),
        ],
        Config::default(),
    );
    c.start("Get the server answering", None);
    let evs = c.turn().await;
    assert!(output_of(&evs, "f2").unwrap().contains("Tried and failed so far:\n- attempt 1 (checks)"));
    let f3 = output_of(&evs, "f3").unwrap();
    assert!(f3.contains("the run is paused") && f3.contains("Prism posted a summary"), "{f3}");
    let run = c.run();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.paused.as_ref().unwrap().reason, "blocked");
    let b = run.blocker.as_ref().unwrap();
    assert!(b.text.contains("Trying to: Get the server answering") && b.text.contains("connection refused") && b.text.contains("changed the port to 8081") && b.text.contains("restarted it with sudo"), "{}", b.text);
    assert!(evs.iter().any(|e| matches!(e, Event::PersistentNotify { kind: NotifyKind::NeedsYou, text, .. } if text.contains("Stuck"))));
    let codes = notice_codes(&c.record());
    assert!(codes.contains(&"blocker".to_string()) && codes.contains(&"paused:blocked".to_string()), "{codes:?}");
    assert_eq!(c.reqs("chat").len(), 4, "the wake ended at the pause (no review, no further step)");
}

#[tokio::test]
async fn a_check_command_waits_for_approval_under_the_policy() {
    let mut c = C::with_shell(
        ApprovalPolicy::AlwaysAsk,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "lints", "kind": "command", "command": "touch lint.ok" }]))]),
            step(&[finish_call("f1", json!({}))]),
            rest("r1", 5.0, "waiting for the person"),
        ],
        Config::default(),
    );
    c.start("Lint it", None);
    // The person is here: the check asks, like the model's own command would; they say no.
    let evs = c.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let (rid, call_id, approval) = evs
        .iter()
        .find_map(|e| match e {
            Event::ApprovalRequest { request_id, call_id, approval, .. } => Some((request_id.clone(), call_id.clone(), approval.clone())),
            _ => None,
        })
        .unwrap();
    assert_eq!(call_id, "f1", "the approval shows with the finish");
    assert!(matches!(approval, ApprovalKind::Command { ref command, .. } if command == "touch lint.ok"));
    c.send(Op::Approval { request_id: rid, decision: ApprovalDecision::Deny });
    let evs = c.turn().await;
    assert!(output_of(&evs, "f1").unwrap().contains("c1 lints — you denied running it"));
    assert_eq!(c.run().checks[0].last.as_ref().unwrap().detail, "you denied running it");

    // Away: the same check waits as a pending request instead, not counted as a failure.
    let mut c = C::with_shell(
        ApprovalPolicy::AlwaysAsk,
        "chat",
        vec![step(&[checks(json!([{ "name": "lints", "kind": "command", "command": "touch lint.ok" }]))]), step(&[finish_call("f1", json!({}))]), rest("r1", 5.0, "waiting for the person")],
        Config::default(),
    );
    c.hub.set_presence(false);
    c.clock.advance(Duration::seconds(130));
    c.start("Lint it", None);
    let evs = c.turn().await;
    let f1 = output_of(&evs, "f1").unwrap();
    assert!(f1.contains("is waiting for your approval (r1)"), "{f1}");
    let run = c.run();
    assert!(run.attempts.is_empty(), "waiting isn't a failed attempt");
    assert_eq!((run.pending[0].id.as_str(), run.pending[0].tool.as_deref()), ("r1", Some("shell")));
    assert!(run.checks[0].last.as_ref().unwrap().pending);
}

#[tokio::test]
async fn a_check_command_is_bounded_by_its_timeout() {
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "slow", "kind": "command", "command": "sleep 5", "timeout_secs": 1 }]))]),
            step(&[finish_call("f1", json!({}))]),
            rest("r1", 5.0, "waiting"),
        ],
        Config::default(),
    );
    c.start("Be quick", None);
    let started = std::time::Instant::now();
    let evs = c.turn().await;
    assert!(started.elapsed() < StdDuration::from_secs(4), "killed at its timeout");
    assert!(output_of(&evs, "f1").unwrap().contains("c1 slow — timed out after 1s"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_check_command_runs_in_the_sandbox() {
    if prism_engine::sandbox::backend().is_none() {
        return;
    }
    let outside = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("kv-outside-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&outside).unwrap();
    let target = outside.join("x");
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "chat",
        vec![
            step(&[checks(json!([{ "name": "writes outside", "kind": "command", "command": format!("touch '{}'", target.display()) }]))]),
            step(&[finish_call("f1", json!({}))]),
            rest("r1", 5.0, "waiting"),
        ],
        Config::default(),
    );
    c.start("Touch a file", None);
    // The sandbox stops it; running it outside the sandbox needs the person, as for any command.
    let evs = c.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let rid = evs
        .iter()
        .find_map(|e| match e {
            Event::ApprovalRequest { request_id, approval: ApprovalKind::Command { sandbox_denied: Some(_), .. }, .. } => Some(request_id.clone()),
            _ => None,
        })
        .expect("asked to run it without the sandbox");
    c.send(Op::Approval { request_id: rid, decision: ApprovalDecision::Deny });
    let evs = c.turn().await;
    assert!(!target.exists(), "the sandbox kept it out");
    assert!(output_of(&evs, "f1").unwrap().contains("Not finished"));
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn a_self_hosted_run_verifies_too() {
    let mut config = Config::default();
    config.providers.insert("local".into(), prism_engine::config::ProviderConfig { kind: prism_engine::config::ProviderKind::OpenaiCompat, base_url: "http://127.0.0.1:11434/v1".into(), ..Default::default() });
    let mut c = C::with_shell(
        ApprovalPolicy::FullAuto,
        "local",
        vec![
            step(&[checks(json!([{ "name": "README there", "kind": "file", "path": "README.md", "expect": "Usage" }]))]),
            step(&[call("w1", "shell", json!({ "command": "printf '# Tool\\n\\n## Usage\\n' > README.md" }))]),
            step(&[finish_call("f1", json!({}))]),
            Step::Events(text("VERDICT: PASS")),
        ],
        config,
    );
    c.start("Write a README with usage", None);
    let evs = c.turn().await;
    assert!(output_of(&evs, "f1").unwrap().starts_with("Verified: 1 check(s) passed"));
    let run = c.run();
    assert_eq!(run.status, RunStatus::Done);
    assert_eq!(run.spent.cost_usd, 0.0, "the review costs nothing on a self-hosted model");
    assert_eq!(run.finished.unwrap().verification.unwrap().checks[0].last.as_ref().unwrap().detail, "exists and matches");
}

// ── a reply continued after the output limit cut it off ─────────────────────

/// Each continuation is a request of the run: its tokens and cost count.
#[tokio::test]
async fn a_continued_reply_counts_every_request_for_the_run() {
    let cut = Step::Events(vec![
        StreamEvent::TextDelta { text: "Checked the logs, ".into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 100, output_tokens: 10, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::MaxTokens },
    ]);
    let more = Step::Events(vec![
        StreamEvent::TextDelta { text: "nothing new.".into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 120, output_tokens: 7, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::EndTurn },
    ]);
    let mut c = C::new(ApprovalPolicy::FullAuto, "chat", vec![cut, more, rest("r1", 5.0, "waiting")]);
    c.start("Watch the logs", None);
    c.turn().await;
    let rec = c.record();
    let reply = rec.messages.iter().find(|m| m.role == Role::Assistant && m.text().contains("Checked")).expect("the reply");
    assert_eq!(reply.text(), "Checked the logs, nothing new.");
    assert_eq!(reply.stats.as_ref().unwrap().continuations, 1);
    let run = c.run();
    // Every request of the wake counted, the continuation included.
    assert_eq!(run.spent.tokens, rec.total_usage.total());
    assert!(run.spent.tokens >= 110 + 127, "{}", run.spent.tokens);
    assert!(run.spent.cost_usd > 0.0);
}

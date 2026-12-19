//! The mock's Keep working, on fast fake time: a rest of "a few minutes"
//! lasts a few seconds. A group's room and a chat (one agent) run the same
//! script (a chat's run lives in its record, a group's in the group's
//! state). The script: the lead (the chat's agent) takes the order and rests; it
//! wakes, finds failing tests, fixes them, posts (with a notification) and
//! rests; two quiet checks; then it wants to `git push`, which waits for you
//! (needs you); your answer wakes it and it finishes. "budget"/"預算" in the
//! order pauses the run on its budget after the first fix; "選項"/"options"
//! makes the last step a structured question (three items) instead. Pause, resume,
//! stop, wake now, extend, Pause all and the person's messages work as in
//! the engine. Events and the record look like the engine's.

use prism_protocol::{
    ApprovalKind, Event, FileChangeKind, Message, NotifyKind, Part, PendingAnswer, PendingKind, PendingRequest, PersistentAction,
    PersistentBudget, PersistentPause, PersistentRun, PersistentSpend, ProgressGuard, Rest, Role, RunSeq, RunStatus, ThreadNotice,
    TurnEndReason, WakeLog, WakeOutcome, WakeWhy,
};
use serde_json::{json, Value};
use tokio::sync::watch;

use super::{fc, now, MockBridge};

/// The scripted structured question of a Keep-working run ("選項" in the order).
fn merge_question() -> Vec<prism_protocol::AskItem> {
    let item = |header: &str, question: &str, options: &[(&str, &str)], multi: bool, default: &[&str]| prism_protocol::AskItem {
        header: header.into(),
        question: question.into(),
        options: options.iter().map(|(l, d)| prism_protocol::AskOption { label: (*l).into(), description: (*d).into() }).collect(),
        multi,
        default: default.iter().map(|d| d.to_string()).collect(),
    };
    vec![
        item("合併方式", "PR #12 要怎麼合併？", &[("Squash and merge", "歷史乾淨，合成一個 commit"), ("Merge commit", "保留每個 commit"), ("Rebase and merge", "")], false, &["Squash and merge"]),
        item("版本號", "要發哪個版本？", &[("v1.4.1", "修補版"), ("v1.5.0", "小版本"), ("先不發版", "")], false, &["v1.4.1"]),
        item("通知", "要通知誰？", &[("#dev 頻道", ""), ("寄信給 QA", ""), ("不用通知", "")], true, &["#dev 頻道"]),
    ]
}

/// Fake seconds a mock rest lasts.
const REST_SECS: u64 = 6;

fn ts(t: chrono::DateTime<chrono::Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn later(secs: u64) -> String {
    ts(chrono::Utc::now() + chrono::Duration::seconds(secs as i64))
}

fn rest(reason: &str, next: &str, secs: Option<u64>, then: WakeWhy) -> Rest {
    Rest { since: now(), until: secs.map(later), reason: reason.into(), next_check: next.into(), watch_jobs: vec![], watch_pattern: None, then }
}

impl MockBridge {
    fn run_of(&self, tid: &str) -> Option<PersistentRun> {
        self.with_thread(tid, |t| t.record.run().cloned()).flatten()
    }

    fn with_run<R>(&self, tid: &str, f: impl FnOnce(&mut PersistentRun) -> R) -> Option<R> {
        self.with_thread(tid, |t| run_mut(&mut t.record).map(f)).flatten()
    }

    /// The group's name, or the chat's title.
    fn run_name(&self, tid: &str) -> String {
        self.with_thread(tid, |t| t.record.group.as_ref().map(|g| g.group.name.clone()).unwrap_or_else(|| t.record.title.clone())).unwrap_or_default()
    }

    /// Who asks in the script: the group's lead, or '' (a chat's agent).
    fn asker(&self, tid: &str) -> String {
        self.with_thread(tid, |t| t.record.group.as_ref().map(|g| g.group.lead.clone())).flatten().unwrap_or_default()
    }

    /// The run changed: the conversation's event and the global summary.
    pub(super) fn persist_emit(&self, tid: &str) {
        let run = self.run_of(tid);
        self.emit(tid, Event::Persistent { run: run.map(Box::new) });
        self.persist_summary();
    }

    pub(super) fn persist_summary(&self) {
        (self.inner.sink)(json!({ "thread_id": Value::Null, "event": { "type": "persistent_summary", "summary": self.persist_list() } }));
    }

    /// `persistent_list`: counts and the runs (the tray, the groups list).
    pub(super) fn persist_list(&self) -> Value {
        let threads = self.inner.threads.lock().unwrap();
        let mut runs = vec![];
        let (mut working, mut resting, mut needs, mut paused) = (0, 0, 0, 0);
        for (id, t) in threads.iter() {
            let Some(r) = t.record.run() else { continue };
            let name = t.record.group.as_ref().map(|g| g.group.name.clone()).unwrap_or_else(|| t.record.title.clone());
            match r.status {
                RunStatus::Working => working += 1,
                RunStatus::Resting => resting += 1,
                RunStatus::NeedsYou => needs += 1,
                RunStatus::Paused => paused += 1,
                _ => continue,
            }
            runs.push(json!({
                "thread_id": id, "group": name, "chat": t.record.group.is_none(), "status": r.status,
                "next_due": r.rest.as_ref().and_then(|x| x.until.clone()),
                "deadline_at": r.deadline_at, "pending": r.pending.iter().filter(|p| p.open()).count(),
                "reason": r.paused.as_ref().map(|p| p.reason.clone()).or_else(|| r.rest.as_ref().map(|x| x.reason.clone())).unwrap_or_default(),
                "order": r.order.lines().next().unwrap_or(""),
            }));
        }
        let stopped = *self.inner.stopped.lock().unwrap();
        json!({ "working": working, "resting": resting, "needs_you": needs, "paused": paused, "stopped": stopped, "runs": runs })
    }

    fn persist_notice(&self, tid: &str, code: &str) {
        self.with_thread(tid, |t| {
            let at = t.record.messages.len();
            t.record.notices.push(ThreadNotice { at, kind: prism_protocol::NoticeKind::Persistent, message: code.into(), error: None, created_at: now() });
        });
    }

    fn persist_notify(&self, tid: &str, kind: NotifyKind, text: &str) {
        let group = self.run_name(tid);
        self.emit(tid, Event::PersistentNotify { kind, group, text: text.into() });
    }

    fn cancel_timer(&self, tid: &str) {
        self.with_thread(tid, |t| {
            if let Some(c) = t.ptimer.take() {
                let _ = c.send(true);
            }
        });
    }

    /// Wake the run after `secs` (fake time), unless something comes first.
    fn persist_later(&self, tid: &str, secs: u64, why: WakeWhy) {
        self.cancel_timer(tid);
        let (tx, mut rx) = watch::channel(false);
        self.with_thread(tid, |t| t.ptimer = Some(tx));
        let me = self.clone();
        let tid = tid.to_string();
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(secs)) => {}
                _ = rx.changed() => return,
            }
            me.with_thread(&tid, |t| t.ptimer = None);
            me.persist_wake(&tid, why);
        });
    }

    /// `Op::Persistent`.
    pub(super) fn persist_op(&self, tid: &str, action: PersistentAction) -> Result<(), String> {
        let status = self.run_of(tid).map(|r| r.status);
        match action {
            PersistentAction::Start { order, done_when, images, limits } => {
                if status.is_some_and(|s| s.active()) {
                    return self.submit(tid, prism_protocol::Op::UserMessage { text: order, images });
                }
                self.persist_start(tid, order, done_when, limits)?;
            }
            PersistentAction::Pause | PersistentAction::PauseAll => {
                let killed = matches!(action, PersistentAction::PauseAll);
                if status.is_some_and(|s| s.active()) {
                    self.cancel_timer(tid);
                    self.with_thread(tid, |t| {
                        if let Some(c) = t.cancel.take() {
                            let _ = c.send(true);
                        }
                    });
                    self.with_run(tid, |r| {
                        r.status = RunStatus::Paused;
                        r.rest = None;
                        r.paused = Some(PersistentPause { reason: if killed { "killed".into() } else { "user".into() }, message: if killed { "Paused with Pause all.".into() } else { "Paused by you.".into() }, at: now() });
                    });
                    self.persist_notice(tid, if killed { "paused:killed" } else { "paused:user" });
                }
            }
            PersistentAction::Resume { cost_usd, hours } => {
                if status == Some(RunStatus::Paused) {
                    self.persist_extend(tid, cost_usd, hours);
                    self.with_run(tid, |r| {
                        r.paused = None;
                        r.guard = ProgressGuard::default();
                        r.status = RunStatus::Resting;
                        r.rest = Some(rest("resumed", "", Some(0), WakeWhy::Manual));
                    });
                    self.persist_notice(tid, "resumed");
                    self.persist_later(tid, 1, WakeWhy::Manual);
                }
            }
            PersistentAction::ResumeAll => {
                let killed = self.run_of(tid).and_then(|r| r.paused).is_some_and(|p| p.reason == "killed");
                if killed {
                    return self.persist_op(tid, PersistentAction::Resume { cost_usd: None, hours: None });
                }
            }
            PersistentAction::Stop => {
                if status.is_some_and(|s| !s.ended()) {
                    self.cancel_timer(tid);
                    self.with_thread(tid, |t| {
                        if let Some(c) = t.cancel.take() {
                            let _ = c.send(true);
                        }
                    });
                    self.with_run(tid, |r| {
                        r.status = RunStatus::Stopped;
                        r.rest = None;
                    });
                    self.persist_notice(tid, "stopped");
                }
            }
            PersistentAction::WakeNow => {
                if matches!(status, Some(RunStatus::Resting | RunStatus::NeedsYou)) {
                    self.cancel_timer(tid);
                    self.persist_wake(tid, WakeWhy::Manual);
                    return Ok(());
                }
            }
            PersistentAction::Extend { cost_usd, hours } => self.persist_extend(tid, cost_usd, hours),
            PersistentAction::Edit { order, done_when } => {
                self.with_run(tid, |r| {
                    if let Some(o) = order.filter(|o| !o.trim().is_empty()) {
                        r.order = o.trim().into();
                    }
                    if let Some(d) = done_when {
                        r.done_when = Some(d.trim().to_string()).filter(|d| !d.is_empty());
                    }
                });
            }
            PersistentAction::Answer { request_id, approve, text, picks } => {
                let ok = self
                    .with_run(tid, |r| {
                        let Some(p) = r.pending.iter_mut().find(|p| p.id == request_id && p.open()) else { return false };
                        let approved = (p.kind == PendingKind::Approval).then_some(approve.unwrap_or(false));
                        // As the engine: a structured question's answer is kept as its lines.
                        let reply = prism_protocol::AskReply { text, picks };
                        let text = if p.kind == PendingKind::Question && !p.items.is_empty() && !(reply.picks.is_empty() && reply.note().is_some()) {
                            Some(prism_protocol::ask_answer(&p.items, &reply.picks, reply.note()))
                        } else {
                            reply.note().map(str::to_string)
                        };
                        p.answer = Some(PendingAnswer { approved, text, at: now(), expired: false, told: false });
                        if approved == Some(true) {
                            p.grant_until = Some(later(1800));
                        }
                        true
                    })
                    .unwrap_or(false);
                if ok && matches!(status, Some(RunStatus::Resting | RunStatus::NeedsYou)) {
                    self.cancel_timer(tid);
                    self.persist_emit(tid);
                    self.persist_wake(tid, WakeWhy::Answer { request: request_id });
                    return Ok(());
                }
            }
        }
        self.persist_emit(tid);
        Ok(())
    }

    fn persist_extend(&self, tid: &str, cost_usd: Option<f64>, hours: Option<u32>) {
        self.with_run(tid, |r| {
            if let Some(c) = cost_usd.filter(|c| *c > 0.0) {
                r.budget.max_cost_usd = r.spent.cost_usd.max(r.budget.max_cost_usd) + c;
                if r.budget.max_cost_per_day_usd > 0.0 {
                    r.budget.max_cost_per_day_usd = r.spent.cost_today_usd.max(r.budget.max_cost_per_day_usd) + c;
                }
            }
            if let Some(h) = hours.filter(|h| *h > 0) {
                let d = chrono::DateTime::parse_from_rfc3339(&r.deadline_at).map(|d| d.with_timezone(&chrono::Utc)).unwrap_or_else(|_| chrono::Utc::now());
                r.deadline_at = ts(d + chrono::Duration::hours(h as i64));
            }
        });
    }

    fn persist_start(&self, tid: &str, order: String, done_when: Option<String>, limits: prism_protocol::RunLimits) -> Result<(), String> {
        let (def, provider) = self.with_thread(tid, |t| (t.record.group.as_ref().map(|g| g.group.clone()), t.record.provider.clone())).ok_or("unknown thread")?;
        // As the engine: the limits chosen as it starts, over the group's or config.toml's.
        let defaults: PersistentBudget = match &def {
            Some(def) => {
                let def = prism_config::groups::load_groups().into_iter().find(|g| g.id == def.id).unwrap_or_else(|| def.clone());
                def.persistent.unwrap_or_default().budget()
            }
            None => self.inner.config.lock().unwrap().persistent.chat_budget(),
        };
        // As the engine: no per-day cap unless config.toml sets one (a group's own value is ignored).
        let mut defaults = defaults;
        defaults.max_cost_per_day_usd = self.inner.config.lock().unwrap().persistent.day_cap();
        // No spending limit is a chat's choice (無上限); groups don't offer it.
        let mut limits = limits;
        if def.is_some() {
            limits.no_spend_limit = false;
        }
        let budget = limits.over(defaults);
        // A chat on a self-hosted model costs nothing (the engine: a model without prices).
        let local = def.is_none() && self.inner.config.lock().unwrap().providers.get(&provider).is_some_and(|p| p.runs_locally());
        let start = chrono::Utc::now();
        let run = PersistentRun {
            id: format!("run-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
            status: RunStatus::Working,
            order: order.trim().into(),
            done_when: done_when.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()),
            started_at: ts(start),
            deadline_at: ts(start + chrono::Duration::hours(budget.deadline_hours as i64)),
            budget,
            spent: PersistentSpend { day: start.format("%Y-%m-%d").to_string(), ..Default::default() },
            rest: None,
            pending: vec![],
            schedules: vec![],
            wakes: vec![],
            guard: ProgressGuard::default(),
            paused: None,
            finished: None,
            working_since: Some(now()),
            waking: Some(WakeWhy::Start),
            seq: RunSeq::default(),
            notified: vec![],
            local,
            notes: String::new(),
            ..Default::default()
        };
        let busy = self.with_thread(tid, |t| t.running).unwrap_or(false);
        if busy {
            return Err("a turn is running".into());
        }
        self.with_thread(tid, |t| {
            let sum = |old: PersistentRun| prism_protocol::RunSummary { id: old.id, order: old.order, status: old.status, started_at: old.started_at, ended_at: now(), cost_usd: old.spent.cost_usd, wakes: old.spent.wakes_total };
            if let Some(g) = t.record.group.as_deref_mut() {
                if let Some(old) = g.persistent.take() {
                    g.past_runs.push(sum(old));
                }
                g.persistent = Some(run);
                g.said_at.push(now());
            } else {
                if let Some(old) = t.record.persistent.take() {
                    t.record.past_runs.push(sum(old));
                }
                t.record.persistent = Some(run);
                // A new chat takes its title from the order (as the engine does).
                if t.record.messages.is_empty() || t.record.title == "新對話" {
                    t.record.title = order.chars().take(48).collect();
                }
            }
            t.pstage = 0;
        });
        let title = self.with_thread(tid, |t| (t.record.group.is_none(), t.record.title.clone()));
        if let Some((true, title)) = title {
            self.emit(tid, Event::TitleChanged { title });
        }
        self.persist_notice(tid, "started");
        self.with_thread(tid, |t| t.record.messages.push(Message { role: Role::User, parts: vec![Part::Text { text: order.clone() }] }));
        self.persist_turn(tid, WakeWhy::Start, None);
        Ok(())
    }

    /// The person wrote while a run goes on: a round of its own, then it rests again.
    pub(super) fn persist_person(&self, tid: &str) -> bool {
        let active = self.run_of(tid).is_some_and(|r| r.status.active());
        if !active {
            return false;
        }
        self.cancel_timer(tid);
        self.persist_turn(tid, WakeWhy::Person, None);
        true
    }

    /// Run a wake (the scheduler's timer, wake now, an answer).
    fn persist_wake(&self, tid: &str, why: WakeWhy) {
        let ok = self.run_of(tid).is_some_and(|r| matches!(r.status, RunStatus::Resting | RunStatus::NeedsYou)) && !*self.inner.stopped.lock().unwrap();
        let busy = self.with_thread(tid, |t| t.running).unwrap_or(true);
        if !ok || busy {
            return;
        }
        let packet = self.with_run(tid, |r| {
            let id = format!("w{}", r.seq.wake + 1);
            let words = match &why {
                WakeWhy::Answer { request } => format!("the person answered {request}"),
                WakeWhy::Manual => "the person asked you to wake now".into(),
                _ => "your rest ended".into(),
            };
            format!("[Wake {id}] {} · why: {words}\nStanding order: {}\nGo on toward the order: rest, post or finish as needed.", chrono::Local::now().format("%a %Y-%m-%d %H:%M"), r.order)
        });
        if let Some(p) = packet {
            self.with_thread(tid, |t| t.record.messages.push(Message { role: Role::User, parts: vec![Part::Text { text: p }] }));
        }
        self.persist_turn(tid, why, None);
    }

    /// Start a turn of the run (begin_wake, the script, end_wake).
    fn persist_turn(&self, tid: &str, why: WakeWhy, _note: Option<String>) {
        let (tx, rx) = watch::channel(false);
        let wake_id = self
            .with_thread(tid, |t| {
                t.running = true;
                t.cancel = Some(tx);
                let r = run_mut(&mut t.record)?;
                r.seq.wake += 1;
                r.spent.wakes_today += 1;
                r.spent.wakes_total += 1;
                r.status = RunStatus::Working;
                r.rest = None;
                r.working_since = Some(now());
                r.waking = Some(why.clone());
                Some(format!("w{}", r.seq.wake))
            })
            .flatten()
            .unwrap_or_default();
        self.persist_emit(tid);
        let me = self.clone();
        let tid = tid.to_string();
        tokio::spawn(async move { me.persist_script(tid, wake_id, why, rx).await });
    }

    async fn persist_script(self, tid: String, wake_id: String, why: WakeWhy, mut cancel: watch::Receiver<bool>) {
        let turn_id = uuid::Uuid::new_v4().to_string();
        let started = chrono::Utc::now();
        let cost0 = self.run_of(&tid).map(|r| r.spent.cost_usd).unwrap_or(0.0);
        self.emit(&tid, Event::TurnStarted { turn_id: turn_id.clone() });
        let stage = self.with_thread(&tid, |t| t.pstage).unwrap_or(0);
        let order = self.run_of(&tid).map(|r| r.order.to_lowercase()).unwrap_or_default();
        let budget_demo = order.contains("budget") || order.contains("預算");
        // "選項" / "options" in the order: the last step is a structured question, not an approval.
        let ask_demo = order.contains("選項") || order.contains("options");
        let mut posts = 0u32;
        let mut files = 0u32;
        // What the wake ended with.
        enum End {
            Rest(Rest),
            Finish(String, String),
            Pause(&'static str, String),
        }
        let k = &format!("{wake_id}-{}", &turn_id[..4]);
        let end: Option<End> = async {
            if !Self::pause(&mut cancel, 400).await {
                return None;
            }
            match (&why, stage) {
                (WakeWhy::Person, _) => {
                    let reply = "收到，我會把這點一起算進去，接下來的回報會包含它。";
                    if !self.stream_text(&tid, reply, false, &mut cancel).await {
                        return None;
                    }
                    self.emit(&tid, Event::AssistantMessageComplete { text: reply.into() });
                    self.record_assistant(&tid, vec![Part::Text { text: reply.into() }]);
                    self.usage(&tid, 9_000, 120);
                    Some(End::Rest(rest("等 CI 跑完", "看 CI 結果", Some(REST_SECS), WakeWhy::Timer)))
                }
                (WakeWhy::Start, _) => {
                    let reply = "好，我會持續處理：先看 PR #12 的 CI，有結果再修、再回報。等待的時候我會休息，不花費用。";
                    if !self.stream_text(&tid, reply, false, &mut cancel).await {
                        return None;
                    }
                    self.emit(&tid, Event::AssistantMessageComplete { text: reply.into() });
                    self.record_assistant(&tid, vec![Part::Text { text: reply.into() }]);
                    self.usage(&tid, 8_000, 160);
                    self.with_thread(&tid, |t| t.pstage = 1);
                    Some(End::Rest(rest("等 CI 跑完", "看 PR #12 的 CI 結果", Some(REST_SECS), WakeWhy::Timer)))
                }
                (WakeWhy::Answer { request }, _) if self.run_of(&tid).is_some_and(|r| r.pending.iter().any(|p| &p.id == request && p.kind == PendingKind::Question)) => {
                    let text = self.run_of(&tid).and_then(|r| r.pending.iter().find(|p| &p.id == request).and_then(|p| p.answer.as_ref()).and_then(|a| a.text.clone())).unwrap_or_default();
                    let note = "收到你的決定，照著處理。";
                    self.stream_text(&tid, note, false, &mut cancel).await;
                    self.emit(&tid, Event::AssistantMessageComplete { text: note.into() });
                    self.record_assistant(&tid, vec![Part::Text { text: note.into() }]);
                    let lines = text.lines().map(|l| format!("- {l}")).collect::<Vec<_>>().join("\n");
                    Some(End::Finish(format!("照你的決定處理好了：\n\n{lines}"), "gh pr checks 12：12 項全部通過".into()))
                }
                (WakeWhy::Answer { request }, _) => {
                    let approved = self.run_of(&tid).and_then(|r| r.pending.iter().find(|p| &p.id == request).and_then(|p| p.answer.as_ref()).and_then(|a| a.approved)).unwrap_or(false);
                    if approved {
                        let note = "核准了，推送 `fix/parser`。";
                        self.stream_text(&tid, note, false, &mut cancel).await;
                        self.emit(&tid, Event::AssistantMessageComplete { text: note.into() });
                        let args = json!({ "command": "git push origin fix/parser" });
                        self.emit(&tid, Event::ToolCallBegin { call_id: format!("{k}-push"), name: "shell".into(), arguments: args.clone(), read_only: false });
                        if !Self::pause(&mut cancel, 700).await {
                            return None;
                        }
                        let out = "To github.com:acme/shop.git\n   4c1e2a9..8d03b7f  fix/parser -> fix/parser";
                        self.emit(&tid, Event::ToolCallEnd { call_id: format!("{k}-push"), output: out.into(), is_error: false, truncated: false, duration_ms: 680 });
                        self.record_assistant(&tid, vec![Part::Text { text: note.into() }]);
                        self.record_tools(&tid, &[(&format!("{k}-push"), "shell", args, out)]);
                        Some(End::Finish("已推送 `fix/parser`，PR #12 的 CI 全綠。".into(), "gh pr checks 12：12 項全部通過".into()))
                    } else {
                        Some(End::Finish("好，不推送。修正留在本機分支 `fix/parser`，你決定好再推。".into(), "測試在本機全部通過；未推送（你拒絕了）".into()))
                    }
                }
                (_, 1) => {
                    let note = "CI 結果：parser 有 3 個測試失敗，是空白行的處理。我直接修。";
                    if !self.stream_text(&tid, note, false, &mut cancel).await {
                        return None;
                    }
                    self.emit(&tid, Event::AssistantMessageComplete { text: note.into() });
                    let a1 = json!({ "command": "gh pr checks 12" });
                    self.emit(&tid, Event::ToolCallBegin { call_id: format!("{k}-chk"), name: "shell".into(), arguments: a1.clone(), read_only: true });
                    if !Self::pause(&mut cancel, 500).await {
                        return None;
                    }
                    let o1 = "test (ubuntu)  fail  2m13s\ntest (macos)   fail  2m40s\nlint           pass  31s";
                    self.emit(&tid, Event::ToolCallEnd { call_id: format!("{k}-chk"), output: o1.into(), is_error: false, truncated: false, duration_ms: 480 });
                    let cp = prism_protocol::CheckpointInfo { id: format!("cp-{k}"), label: "before write_file src/parser.rs".into(), created_at: now(), turn: 1 };
                    self.checkpoint(&tid, cp);
                    let a2 = json!({ "path": "src/parser.rs", "content": "…" });
                    self.emit(&tid, Event::ToolCallBegin { call_id: format!("{k}-fix"), name: "write_file".into(), arguments: a2.clone(), read_only: false });
                    if !Self::pause(&mut cancel, 500).await {
                        return None;
                    }
                    self.file_changes(&tid, &format!("{k}-fix"), vec![fc("src/parser.rs", FileChangeKind::Modified, 12, 3)]);
                    self.emit(&tid, Event::ToolCallEnd { call_id: format!("{k}-fix"), output: "Wrote src/parser.rs".into(), is_error: false, truncated: false, duration_ms: 12 });
                    files = 1;
                    let text = "CI 有 3 個 parser 測試失敗（空白行沒處理好）。已修好 `src/parser.rs`，重新跑 CI 中。";
                    let a3 = json!({ "text": text, "notify": true, "kind": "update" });
                    self.emit(&tid, Event::ToolCallBegin { call_id: format!("{k}-post"), name: "post".into(), arguments: a3.clone(), read_only: true });
                    self.emit(&tid, Event::ToolCallEnd { call_id: format!("{k}-post"), output: "Posted to the room.".into(), is_error: false, truncated: false, duration_ms: 0 });
                    posts = 1;
                    self.persist_notify(&tid, NotifyKind::Report, text);
                    self.record_assistant(&tid, vec![Part::Text { text: note.into() }]);
                    self.record_tools(&tid, &[(&format!("{k}-chk"), "shell", a1, o1), (&format!("{k}-fix"), "write_file", a2, "Wrote src/parser.rs"), (&format!("{k}-post"), "post", a3, "Posted to the room.")]);
                    self.usage(&tid, 14_000, 900);
                    self.with_thread(&tid, |t| t.pstage = 2);
                    if budget_demo {
                        return Some(End::Pause("cost", "The next step could cost up to $0.42, past the run's budget ($9.81 of $10.00 used).".into()));
                    }
                    Some(End::Rest(rest("等重新跑的 CI", "看 CI 是否全綠", Some(REST_SECS), WakeWhy::Timer)))
                }
                (_, 2) | (_, 3) => {
                    let note = if stage == 2 { "CI 還在跑（2/3）。" } else { "還在跑，最後一項 macOS。" };
                    self.stream_text(&tid, note, false, &mut cancel).await;
                    self.emit(&tid, Event::AssistantMessageComplete { text: note.into() });
                    self.record_assistant(&tid, vec![Part::Text { text: note.into() }]);
                    self.usage(&tid, 6_000, 60);
                    self.with_thread(&tid, |t| t.pstage = stage + 1);
                    Some(End::Rest(rest("CI 還在跑", "再看一次 CI", Some(REST_SECS - 1), WakeWhy::Timer)))
                }
                _ if ask_demo => {
                    let note = "CI 全綠。合併前有幾件事要你決定。";
                    self.stream_text(&tid, note, false, &mut cancel).await;
                    self.emit(&tid, Event::AssistantMessageComplete { text: note.into() });
                    let items = merge_question();
                    let args = json!({ "category": "taste", "question": "PR #12 可以合併了：", "items": items });
                    let call = format!("{k}-ask");
                    self.emit(&tid, Event::ToolCallBegin { call_id: call.clone(), name: "ask".into(), arguments: args.clone(), read_only: true });
                    let lead = self.asker(&tid);
                    let rid = self
                        .with_run(&tid, |r| {
                            r.seq.request += 1;
                            let id = format!("r{}", r.seq.request);
                            r.pending.push(PendingRequest {
                                id: id.clone(),
                                kind: PendingKind::Question,
                                from: lead.clone(),
                                summary: "PR #12 可以合併了：".into(),
                                tool: None,
                                approval: None,
                                category: Some(prism_protocol::AskCategory::Taste),
                                default: Some(prism_protocol::ask_defaults(&items)),
                                items: items.clone(),
                                fingerprint: None,
                                created_at: now(),
                                expires_at: later(24 * 3600),
                                answer: None,
                                grant_until: None,
                                used: false,
                                live_request: None,
                            });
                            id
                        })
                        .unwrap_or_default();
                    let out = format!("The person is away: your question waits as request {rid}; their answer wakes the run. Don't act on your default for it. Go on with work that doesn't depend on the answer, or rest.");
                    self.emit(&tid, Event::ToolCallEnd { call_id: call.clone(), output: out.clone(), is_error: false, truncated: false, duration_ms: 0 });
                    self.record_assistant(&tid, vec![Part::Text { text: note.into() }]);
                    self.record_tools(&tid, &[(&call, "ask", args, &out)]);
                    let group = self.run_name(&tid);
                    self.persist_notify(&tid, NotifyKind::NeedsYou, &format!("{group} has a question for you"));
                    self.usage(&tid, 7_000, 140);
                    self.with_thread(&tid, |t| t.pstage = 5);
                    Some(End::Rest(rest("等你決定合併方式", "照你的決定合併", None, WakeWhy::Continue)))
                }
                _ => {
                    let note = "CI 全綠。要把 `fix/parser` 推上去，這一步要你同意。";
                    self.stream_text(&tid, note, false, &mut cancel).await;
                    self.emit(&tid, Event::AssistantMessageComplete { text: note.into() });
                    let args = json!({ "command": "git push origin fix/parser" });
                    let call = format!("{k}-push");
                    self.emit(&tid, Event::ToolCallBegin { call_id: call.clone(), name: "shell".into(), arguments: args.clone(), read_only: false });
                    let lead = self.asker(&tid);
                    let rid = self
                        .with_run(&tid, |r| {
                            r.seq.request += 1;
                            let id = format!("r{}", r.seq.request);
                            r.pending.push(PendingRequest {
                                id: id.clone(),
                                kind: PendingKind::Approval,
                                from: lead.clone(),
                                summary: "git push origin fix/parser".into(),
                                tool: Some("shell".into()),
                                approval: Some(ApprovalKind::Command { command: "git push origin fix/parser".into(), cwd: String::new(), sandbox_denied: None, ssh: false }),
                                category: None,
                                default: None,
                                items: vec![],
                                fingerprint: Some("mock".into()),
                                created_at: now(),
                                expires_at: later(24 * 3600),
                                answer: None,
                                grant_until: None,
                                used: false,
                                live_request: None,
                            });
                            id
                        })
                        .unwrap_or_default();
                    let out = format!("Not run: this needs the person's approval and they are away. It waits as request {rid}.");
                    self.emit(&tid, Event::ToolCallEnd { call_id: call.clone(), output: out.clone(), is_error: true, truncated: false, duration_ms: 0 });
                    self.record_assistant(&tid, vec![Part::Text { text: note.into() }]);
                    self.record_tools(&tid, &[(&call, "shell", args, &out)]);
                    let group = self.run_name(&tid);
                    self.persist_notify(&tid, NotifyKind::NeedsYou, &format!("{group} needs your approval"));
                    self.usage(&tid, 7_000, 140);
                    self.with_thread(&tid, |t| t.pstage = 5);
                    Some(End::Rest(rest("等你核准推送", "推送並確認 CI", None, WakeWhy::Continue)))
                }
            }
        }
        .await;
        // The rest / finish call in the history and the room.
        let reason = if end.is_some() { TurnEndReason::Completed } else { TurnEndReason::Interrupted };
        match &end {
            Some(End::Rest(r)) => {
                let until = r.until.clone().unwrap_or_default();
                let local = chrono::DateTime::parse_from_rfc3339(&until).map(|d| d.with_timezone(&chrono::Local).format("%H:%M").to_string()).unwrap_or_default();
                let args = json!({ "for_minutes": 10, "reason": r.reason, "next_check": r.next_check });
                let out = if until.is_empty() { "Resting until an answer comes. This wake ends now.".to_string() } else { format!("Resting until {local} ({until}). This wake ends now: don't call more tools.") };
                self.emit(&tid, Event::ToolCallBegin { call_id: format!("{k}-rest"), name: "rest".into(), arguments: args.clone(), read_only: true });
                self.emit(&tid, Event::ToolCallEnd { call_id: format!("{k}-rest"), output: out.clone(), is_error: false, truncated: false, duration_ms: 0 });
                self.record_tools(&tid, &[(&format!("{k}-rest"), "rest", args, &out)]);
            }
            Some(End::Finish(summary, evidence)) => {
                let args = json!({ "summary": summary, "evidence": evidence });
                self.emit(&tid, Event::ToolCallBegin { call_id: format!("{k}-fin"), name: "finish".into(), arguments: args.clone(), read_only: true });
                self.emit(&tid, Event::ToolCallEnd { call_id: format!("{k}-fin"), output: "Keep working is finished.".into(), is_error: false, truncated: false, duration_ms: 0 });
                self.record_tools(&tid, &[(&format!("{k}-fin"), "finish", args, "Keep working is finished.")]);
                self.persist_notify(&tid, NotifyKind::Done, summary);
            }
            _ => {}
        }
        let spent = 0.012 + if files > 0 { 0.05 } else { 0.0 };
        let secs = (chrono::Utc::now() - started).num_seconds().max(0) as u32;
        let stopped = *self.inner.stopped.lock().unwrap();
        let mut next: Option<u64> = None;
        let mut notice: Option<String> = None;
        self.with_run(&tid, |r| {
            r.spent.cost_usd += spent;
            r.spent.cost_today_usd += spent;
            r.spent.tokens += 9_000;
            r.spent.active_secs += secs as u64;
            r.working_since = None;
            r.waking = None;
            let mut log = WakeLog { id: wake_id.clone(), at: ts(started), why: why.clone(), steps: 2, cost_usd: r.spent.cost_usd - cost0, secs, outcome: if posts > 0 || files > 0 { WakeOutcome::Progress } else { WakeOutcome::Wait }, posts, files, note: String::new() };
            if r.status == RunStatus::Paused || r.status.ended() {
                log.outcome = WakeOutcome::Interrupted;
                log.note = "paused".into();
            } else {
                match end {
                    Some(End::Rest(x)) => {
                        log.note = format!("rested: {}", x.reason);
                        next = x.until.as_ref().map(|_| if x.reason.contains("CI 還在") { REST_SECS - 1 } else { REST_SECS });
                        r.rest = Some(x);
                        r.status = if r.pending.iter().any(|p| p.open()) { RunStatus::NeedsYou } else { RunStatus::Resting };
                        if stopped {
                            r.status = RunStatus::Paused;
                            r.paused = Some(PersistentPause { reason: "killed".into(), message: "Paused with Pause all.".into(), at: now() });
                            next = None;
                        }
                    }
                    Some(End::Finish(summary, evidence)) => {
                        r.status = RunStatus::Done;
                        r.finished = Some(prism_protocol::RunFinish { summary, evidence, at: now(), verification: None });
                        log.note = "finished".into();
                        notice = Some("done".into());
                    }
                    Some(End::Pause(why, msg)) => {
                        r.status = RunStatus::Paused;
                        r.paused = Some(PersistentPause { reason: why.into(), message: msg, at: now() });
                        log.note = format!("paused: {why}");
                        notice = Some(format!("paused:{why}"));
                    }
                    None => {
                        r.status = RunStatus::Paused;
                        r.paused.get_or_insert(PersistentPause { reason: "user".into(), message: "Stopped by you.".into(), at: now() });
                        log.outcome = WakeOutcome::Interrupted;
                        notice = Some("paused:user".into());
                    }
                }
            }
            r.wakes.push(log);
        });
        if let Some(n) = notice {
            self.persist_notice(&tid, &n);
            if n.starts_with("paused:cost") {
                self.persist_notify(&tid, NotifyKind::Paused, "The run paused on its budget.");
            }
        }
        self.with_thread(&tid, |t| {
            t.running = false;
            t.cancel = None;
            t.record.updated_at = now();
        });
        self.emit(&tid, Event::TurnComplete { turn_id, reason });
        self.persist_emit(&tid);
        if let Some(secs) = next {
            self.persist_later(&tid, secs, WakeWhy::Timer);
        }
    }

    /// Pause all / resume all (the STOP file, in the mock a flag).
    pub(super) fn persist_all(&self, pause: bool) -> Value {
        *self.inner.stopped.lock().unwrap() = pause;
        let ids: Vec<String> = self.inner.threads.lock().unwrap().iter().filter(|(_, t)| t.record.run().is_some()).map(|(id, _)| id.clone()).collect();
        let mut n = 0;
        for id in ids {
            let st = self.run_of(&id).map(|r| r.status);
            let action = if pause { PersistentAction::PauseAll } else { PersistentAction::ResumeAll };
            if (pause && st.is_some_and(|s| s.active())) || (!pause && st == Some(RunStatus::Paused)) {
                let _ = self.persist_op(&id, action);
                n += 1;
            }
        }
        self.persist_summary();
        json!({ "affected": n })
    }
}

/// The conversation's run, to change (a group's or a chat's).
fn run_mut(rec: &mut prism_protocol::ThreadRecord) -> Option<&mut PersistentRun> {
    match rec.group.as_deref_mut() {
        Some(g) => g.persistent.as_mut(),
        None => rec.persistent.as_mut(),
    }
}

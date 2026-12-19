//! The thread side of Keep working (see `crate::persistent`): starting a run,
//! wakes (a synthetic wake message, the agent's turn loop, then the run's next
//! state), the `rest` / `post` / `finish` / `schedule` tools, the pre-flight
//! cost check before every model request, spend accounting, and approvals and
//! questions that wait as pending requests while the person is away.
//!
//! A run lives on a conversation's root thread, the **run root**:
//! - a group's lead: the run is in the conversation's shared group state, so
//!   members' sessions see it too (their spend and approvals count toward it);
//!   its memory is the shared plan;
//! - a chat (one agent): the run is in a [`ChatRun`] the chat's thread shares
//!   with the subagents it starts (their spend and approvals count toward it);
//!   its memory is the chat's own plan (update_plan) and the notes it gives
//!   `rest`. The record keeps it in `ThreadRecord::persistent`.

use std::sync::{Arc, Mutex};

use chrono::{DateTime, Duration, Utc};
use prism_protocol::{
    ApprovalKind, AskCategory, Event, Message, NotifyKind, Op, Part, PendingAnswer, PendingKind, PendingRequest, PersistentAction,
    PersistentRun, Rest, RunStatus, ScheduleRule, Submission, ThreadNotice, TurnEndReason, WakeLog, WakeOutcome, WakeWhy,
};
use serde_json::Value;

use super::turn::Call;
use super::{user_message, Cancelled, Thread};
use crate::group::plan::PlanStore;
use crate::group::uploads;
use crate::persistent::{self as ps, prompt as pp, Hub, IndexEntry, RestKind};
use crate::tools::ToolOutput;

/// A chat's Keep-working state: its run and earlier runs. The chat's thread
/// and the subagents it starts share it (see `Thread::chat_run`).
#[derive(Debug, Default)]
pub(crate) struct ChatRun {
    pub run: Option<PersistentRun>,
    pub past: Vec<prism_protocol::RunSummary>,
}

pub(crate) type ChatRunCell = Arc<Mutex<ChatRun>>;

/// A chat's run state from its record.
pub(crate) fn chat_run_of(rec: &prism_protocol::ThreadRecord) -> ChatRunCell {
    Arc::new(Mutex::new(ChatRun { run: rec.persistent.clone(), past: rec.past_runs.clone() }))
}

fn lock(cell: &ChatRunCell) -> std::sync::MutexGuard<'_, ChatRun> {
    cell.lock().unwrap_or_else(|e| e.into_inner())
}

/// A stable fingerprint of a chat's plan (its moving is progress).
fn plan_sig(items: &[prism_protocol::PlanItem]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for it in items {
        for b in it.step.bytes().chain(std::iter::once(it.status as u8)).chain(std::iter::once(0xff)) {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    h
}

/// The wake in progress (the lead's turn in a run).
pub(crate) struct WakeState {
    pub id: String,
    pub why: WakeWhy,
    pub started: DateTime<Utc>,
    pub steps: u32,
    pub cost_before: f64,
    pub plan_rev: u64,
    pub run_index: u32,
    pub files: u32,
    pub posts: u32,
    /// `rest` was called: the rest and how the lead described the wake.
    pub rest: Option<(Rest, RestKind)>,
    pub finished: bool,
}

/// How an approval wait ended.
pub(super) enum Waited<T> {
    Answered(T),
    /// The person went away: it becomes a pending request.
    Away,
}

fn str_arg(args: &Value, k: &str) -> String {
    args.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("").to_string()
}

impl Thread {
    pub(crate) fn hub(&self) -> Option<Arc<Hub>> {
        self.services.persistent_hub()
    }

    /// The wall clock (the hub's, so tests can move it).
    pub(crate) fn clock_now(&self) -> DateTime<Utc> {
        self.hub().map(|h| h.now()).unwrap_or_else(Utc::now)
    }

    /// Read or change the conversation's run (None: no run here).
    pub(crate) fn with_run<R>(&self, f: impl FnOnce(&mut PersistentRun) -> R) -> Option<R> {
        if let Some(ctx) = self.group.as_ref() {
            let mut sh = ctx.lock();
            return sh.g.persistent.as_mut().map(f);
        }
        let cell = self.chat_run.as_ref()?;
        let mut c = lock(cell);
        c.run.as_mut().map(f)
    }

    /// The run's slot and the earlier runs (a group's or a chat's).
    fn with_runs<R>(&self, f: impl FnOnce(&mut Option<PersistentRun>, &mut Vec<prism_protocol::RunSummary>) -> R) -> Option<R> {
        if let Some(ctx) = self.group.as_ref() {
            let mut sh = ctx.lock();
            let g = &mut sh.g;
            return Some(f(&mut g.persistent, &mut g.past_runs));
        }
        let cell = self.chat_run.as_ref()?;
        let mut c = lock(cell);
        let c = &mut *c;
        Some(f(&mut c.run, &mut c.past))
    }

    /// The thread that owns the conversation's run: a group's lead, or a chat
    /// (not its subagents, not a group's members).
    pub(crate) fn is_run_root(&self) -> bool {
        self.is_group_root() || (self.group.is_none() && self.subagent.is_none() && self.chat_run.is_some())
    }

    /// A chat's run (one agent), not a group's.
    fn chat(&self) -> bool {
        self.group.is_none()
    }

    /// Copy a chat's run into the record (the chat saves it).
    pub(super) fn sync_chat_run(&mut self) {
        if self.group.is_some() || self.subagent.is_some() {
            return;
        }
        if let Some(cell) = &self.chat_run {
            let c = lock(cell);
            self.rec.persistent = c.run.clone();
            self.rec.past_runs = c.past.clone();
        }
    }

    pub(crate) fn run_status(&self) -> Option<RunStatus> {
        self.with_run(|r| r.status)
    }

    /// A run is going on (working, resting or waiting for the person).
    pub(crate) fn run_active(&self) -> bool {
        self.run_status().is_some_and(|s| s.active())
    }

    /// The run is working (a wake or the person's round in a run).
    fn run_working(&self) -> bool {
        self.run_status() == Some(RunStatus::Working)
    }

    /// The person is away while the run works: approvals and questions queue.
    pub(crate) fn persist_away(&self) -> bool {
        self.run_working() && self.hub().is_some_and(|h| h.away())
    }

    /// While away the approval level gets stricter: Full auto needs a sandbox.
    pub(crate) fn away_policy(&self) -> prism_protocol::ApprovalPolicy {
        use prism_protocol::ApprovalPolicy::*;
        let p = self.rec.approval_policy;
        let sandboxed = self.hub().is_some_and(|h| h.sandbox()) && crate::sandbox::policy_for(&self.cwd, &self.config.sandbox).is_some();
        if p == FullAuto && !sandboxed {
            DangerousOnly
        } else {
            p
        }
    }

    /// What the run goes by: the group's name, or the chat's title ('' in a
    /// chat's subagent, which doesn't know it).
    fn run_name(&self) -> String {
        match &self.group {
            Some(c) => c.lock().g.group.name.clone(),
            None if self.subagent.is_some() => String::new(),
            None => self.rec.title.trim().to_string(),
        }
    }

    /// The run changed: tell the UI, update the index.
    pub(crate) fn emit_persistent(&self) {
        let run = match (&self.group, &self.chat_run) {
            (Some(ctx), _) => ctx.lock().g.persistent.clone(),
            (None, Some(cell)) => lock(cell).run.clone(),
            (None, None) => return,
        };
        if let Some(hub) = self.hub() {
            match &run {
                Some(r) if !r.status.ended() => {
                    // A chat's subagent doesn't know the chat's title: keep the one the index has.
                    let mut name = self.run_name();
                    if name.is_empty() {
                        name = hub.entry(&self.conversation).map(|e| e.group).unwrap_or_default();
                    }
                    let mut e = IndexEntry::of(&self.conversation, &name, r, hub.now());
                    e.chat = self.chat();
                    hub.update(e);
                }
                _ => hub.remove(&self.conversation),
            }
        }
        // Members' and subagents' events go up as they are (see `on_child_event`).
        self.emit(Event::Persistent { run: run.map(|r| Box::new(r.for_event())) });
    }

    /// A notification, if the rate limit allows.
    fn persist_notify(&self, kind: NotifyKind, text: &str) {
        let now = self.clock_now();
        let ok = self.with_run(|r| ps::notify_ok(r, now)).unwrap_or(false);
        if !ok {
            return;
        }
        let details = self.hub().map(|h| h.config().notification_details).unwrap_or(true);
        let text: String = if details { text.chars().take(300).collect() } else { String::new() };
        self.emit(Event::PersistentNotify { kind, group: self.run_name(), text });
    }

    /// A note in the room (kept with the conversation; never sent to a model).
    fn persist_notice(&mut self, code: &str) {
        let at = self.rec.messages.len();
        self.rec.notices.push(ThreadNotice { at, kind: prism_protocol::NoticeKind::Persistent, message: code.into(), error: None, created_at: super::now_rfc3339() });
    }

    /// Pause the run now (a limit, the person, the kill switch).
    fn persist_pause(&mut self, reason: &str, message: &str) {
        let now = self.clock_now();
        let changed = self.with_run(|r| {
            let was = r.status;
            ps::pause(r, reason, message, now);
            was != r.status
        });
        if changed == Some(true) {
            self.persist_notice(&format!("paused:{reason}"));
            if !matches!(reason, "user" | "killed") {
                self.persist_notify(NotifyKind::Paused, message);
            }
        }
    }

    /// The run's tools, offered to the run root only while the run works. A
    /// chat's agent also gets `ask` then (a group's lead has it anyway).
    pub(super) fn persist_tool_specs(&self) -> Vec<prism_protocol::ToolSpec> {
        if !(self.is_run_root() && self.run_working()) {
            return vec![];
        }
        let mut v = pp::tool_specs(self.chat());
        if self.chat() {
            v.push(crate::group::ask_spec(true));
        }
        v
    }

    /// A chat's `ask` while its run works (questions queue while the person is away).
    pub(super) fn chat_asks(&self) -> bool {
        self.chat() && self.is_run_root() && self.run_working()
    }

    pub(super) fn push_persist_prompt(&self, system: &mut String) {
        if !self.is_run_root() {
            return;
        }
        let chat = self.chat();
        if let Some(sec) = self.with_run(|r| r.status.active().then(|| pp::system_section(r, chat))).flatten() {
            system.push_str(&sec);
        }
    }

    // ── ops ──────────────────────────────────────────────────────────────

    /// `Op::Persistent` while idle.
    pub(super) async fn persistent_action(&mut self, action: PersistentAction) {
        if !self.is_run_root() {
            self.emit(Event::error("Keep working isn't available in this conversation."));
            return;
        }
        let now = self.clock_now();
        match action {
            PersistentAction::Start { order, done_when, images, limits } => self.start_run(order, done_when, images, limits).await,
            PersistentAction::Pause => self.persist_pause("user", "Paused by you."),
            PersistentAction::PauseAll => self.persist_pause("killed", "Paused with Pause all."),
            PersistentAction::Resume { cost_usd, hours } => {
                let ok = self.with_run(|r| {
                    ps::extend(r, cost_usd, hours, now);
                    r.status == RunStatus::Paused && ps::resume(r, now)
                });
                if ok == Some(true) {
                    self.persist_notice("resumed");
                    self.emit_persistent();
                    self.save();
                    self.run_wake(WakeWhy::Manual).await;
                    return;
                }
            }
            PersistentAction::ResumeAll => {
                let killed = self.with_run(|r| r.status == RunStatus::Paused && r.paused.as_ref().is_some_and(|p| p.reason == "killed")).unwrap_or(false);
                if killed && self.with_run(|r| ps::resume(r, now)) == Some(true) {
                    self.persist_notice("resumed");
                    self.emit_persistent();
                    self.save();
                    self.run_wake(WakeWhy::Manual).await;
                    return;
                }
            }
            PersistentAction::Stop => self.stop_run(),
            PersistentAction::WakeNow => {
                self.run_wake(WakeWhy::Manual).await;
                return;
            }
            PersistentAction::Extend { cost_usd, hours } => {
                self.with_run(|r| ps::extend(r, cost_usd, hours, now));
            }
            PersistentAction::Edit { order, done_when } => {
                self.with_run(|r| {
                    if let Some(o) = order.map(|o| o.trim().to_string()).filter(|o| !o.is_empty()) {
                        r.order = o;
                    }
                    if let Some(d) = done_when {
                        r.done_when = Some(d.trim().to_string()).filter(|d| !d.is_empty());
                    }
                });
            }
            PersistentAction::Answer { request_id, approve, text, picks } => {
                if self.answer_pending(&request_id, approve, text, picks) {
                    self.emit_persistent();
                    self.save();
                    self.run_wake(WakeWhy::Answer { request: request_id }).await;
                    return;
                }
            }
        }
        self.emit_persistent();
        self.save();
    }

    /// `Op::Persistent` while a turn runs: pausing and stopping cancel the
    /// running wake; answers are kept for the next wake; the rest waits.
    pub(super) fn persistent_action_in_turn(&mut self, action: PersistentAction) {
        let now = self.clock_now();
        match action {
            PersistentAction::Pause => {
                self.persist_pause("user", "Paused by you.");
                self.cancel.cancel();
            }
            PersistentAction::PauseAll => {
                self.persist_pause("killed", "Paused with Pause all.");
                self.cancel.cancel();
            }
            PersistentAction::Stop => {
                self.stop_run();
                self.cancel.cancel();
            }
            PersistentAction::Extend { cost_usd, hours } => {
                self.with_run(|r| ps::extend(r, cost_usd, hours, now));
            }
            PersistentAction::Edit { .. } | PersistentAction::Start { .. } | PersistentAction::Resume { .. } | PersistentAction::ResumeAll | PersistentAction::WakeNow => {
                self.deferred.push_back(Op::Persistent { action });
                return;
            }
            PersistentAction::Answer { request_id, approve, text, picks } => {
                if self.answer_pending(&request_id, approve, text, picks) {
                    // The answer wakes the run once this wake is over.
                    self.deferred.push_back(Op::Wake { why: WakeWhy::Answer { request: request_id } });
                }
            }
        }
        self.emit_persistent();
    }

    /// Record the person's answer. False if there is no such open request.
    /// A structured question's answer is kept as the lines the asker reads
    /// ("① 技術棧：Astro 5（預設）"; no picks: every item's default).
    fn answer_pending(&mut self, id: &str, approve: Option<bool>, text: Option<String>, picks: Vec<prism_protocol::AskPick>) -> bool {
        let now = self.clock_now();
        self.with_run(|r| {
            let Some(p) = r.pending.iter_mut().find(|p| p.id == id && p.open()) else { return false };
            let approved = if p.kind == PendingKind::Approval { Some(approve.unwrap_or(false)) } else { None };
            if approved == Some(true) {
                p.grant_until = Some(ps::fmt(now + Duration::minutes(ps::GRANT_MINUTES)));
            }
            let reply = prism_protocol::AskReply { text, picks };
            let text = if p.kind == PendingKind::Question && !p.items.is_empty() && !(reply.picks.is_empty() && reply.note().is_some()) {
                Some(prism_protocol::ask_answer(&p.items, &reply.picks, reply.note()))
            } else {
                reply.note().map(str::to_string)
            };
            p.answer = Some(PendingAnswer { approved, text, at: ps::fmt(now), expired: false, told: false });
            true
        })
        .unwrap_or(false)
    }

    fn stop_run(&mut self) {
        let now = self.clock_now();
        let stopped = self.with_run(|r| {
            if r.status.ended() {
                return false;
            }
            r.status = RunStatus::Stopped;
            r.rest = None;
            r.working_since = None;
            true
        });
        if stopped == Some(true) {
            self.archive_run(now);
            self.persist_notice("stopped");
        }
    }

    /// An ended run goes into the conversation's past runs.
    fn archive_run(&self, now: DateTime<Utc>) {
        self.with_runs(|run, past| {
            let Some(sum) = run.as_ref().map(|r| ps::summary_of(r, now)) else { return };
            past.retain(|p| p.id != sum.id);
            past.push(sum);
            let n = past.len();
            if n > ps::MAX_PAST_RUNS {
                past.drain(..n - ps::MAX_PAST_RUNS);
            }
        });
    }

    /// Whether some member's model (or the lead's, or the chat's) has no
    /// prices: a local one. The battery policy and the token cap are for those.
    async fn uses_local_models(&self) -> bool {
        let members: Vec<(String, String)> = match &self.group {
            Some(ctx) => ctx.lock().g.group.members.iter().filter(|m| m.kind == prism_protocol::MemberKind::Chat).map(|m| (m.provider.clone(), m.model.clone())).collect(),
            None => vec![(self.rec.provider.clone(), self.rec.model.clone())],
        };
        for (p, m) in members {
            let priced = self.services.model_info(&p, &m).await.is_some_and(|i| i.input_price_per_mtok.is_some() && i.output_price_per_mtok.is_some());
            if !priced {
                return true;
            }
        }
        false
    }

    /// `limits`: the run's own, chosen as it starts (a chat's chip popover);
    /// each one left out keeps the conversation's default.
    async fn start_run(&mut self, order: String, done_when: Option<String>, images: Vec<prism_protocol::ImageInput>, limits: prism_protocol::RunLimits) {
        if order.trim().is_empty() {
            self.emit(Event::error("The standing order is empty."));
            return;
        }
        // A run already going: the message is the person's word to it.
        if self.run_active() {
            if let Some(d) = done_when {
                self.with_run(|r| r.done_when = Some(d.trim().to_string()).filter(|d| !d.is_empty()));
            }
            self.person_round(order, images).await;
            return;
        }
        let now = self.clock_now();
        let pcfg = self.hub().map(|h| h.config()).unwrap_or_default();
        let mut defaults = match self.group.clone() {
            // The group's definition may have changed (its limits).
            Some(ctx) => {
                let mut sh = ctx.lock();
                if let Some(home) = &ctx.home {
                    if let Some(def) = prism_config::groups::find_group_in(home, &sh.g.group.id) {
                        sh.g.group = def;
                    }
                }
                sh.g.group.persistent.unwrap_or_default().budget()
            }
            // A chat: `[persistent]` in config.toml.
            None => pcfg.chat_budget(),
        };
        // No per-day cap unless config.toml sets one, for groups and chats alike
        // (a group's own stored value is ignored).
        defaults.max_cost_per_day_usd = pcfg.day_cap();
        // No spending limit is a chat's choice (無上限); groups don't offer it.
        let mut limits = limits;
        if self.group.is_some() {
            limits.no_spend_limit = false;
        }
        let budget = limits.over(defaults);
        let local = self.uses_local_models().await;
        let text = match &self.group {
            Some(ctx) => {
                let gid = ctx.lock().g.group.id.clone();
                uploads::save(&self.upload_base_of(&gid), &order, &images, &now.format("%Y-%m-%d").to_string())
            }
            // A chat's message carries its attachments as it is (like any message).
            None => order.clone(),
        };
        self.with_runs(|slot, past| {
            if let Some(old) = slot.as_ref().filter(|r| r.status.ended() || r.status == RunStatus::Paused) {
                let sum = ps::summary_of(old, now);
                past.retain(|p| p.id != sum.id);
                past.push(sum);
            }
            let mut run = ps::new_run(format!("run-{}", &super::new_id()[..8]), &uploads::prompt_of(&order), done_when.as_deref(), budget, now);
            run.local = local;
            *slot = Some(run);
        });
        self.persist_notice("started");
        self.start_group_run();
        let id = self.with_run(|r| ps::begin_wake(r, &WakeWhy::Start, now)).unwrap_or_default();
        self.wake = Some(self.new_wake(id, WakeWhy::Start, now));
        let turn_id = self.begin_turn(user_message(text, images)).await;
        self.emit_persistent();
        let reason = self.turn_loop().await;
        self.end_wake(reason).await;
        self.end_turn(turn_id, reason);
    }

    fn new_wake(&self, id: String, why: WakeWhy, now: DateTime<Utc>) -> WakeState {
        let (plan_rev, run_index, cost_before) = match &self.group {
            Some(ctx) => {
                let sh = ctx.lock();
                (sh.g.plan_revision, sh.g.run.index, sh.g.persistent.as_ref().map(|r| r.spent.cost_usd).unwrap_or(0.0))
            }
            // A chat: its plan's fingerprint stands for the revision.
            None => (plan_sig(&self.rec.plan), 0, self.with_run(|r| r.spent.cost_usd).unwrap_or(0.0)),
        };
        WakeState { id, why, started: now, steps: 0, cost_before, plan_rev, run_index, files: 0, posts: 0, rest: None, finished: false }
    }

    /// The person wrote while a run is going: their round (in a group's room,
    /// or a chat's turn) is a wake of its own (the rest ends; the run's budgets
    /// go on). The agent answers as usual, and can rest again.
    pub(super) async fn person_round(&mut self, text: String, images: Vec<prism_protocol::ImageInput>) {
        let now = self.clock_now();
        let gate = self.gate(now);
        self.start_group_run();
        if let Some((reason, msg)) = gate {
            // Over a limit: the run pauses, the person still gets an answer.
            self.persist_pause(reason, &msg);
            self.emit_persistent();
            if self.group.is_some() {
                self.run_room(text, images).await;
            } else {
                self.run_turn(user_message(text, images)).await;
            }
            return;
        }
        let id = self.with_run(|r| ps::begin_wake(r, &WakeWhy::Person, now)).unwrap_or_default();
        self.wake = Some(self.new_wake(id, WakeWhy::Person, now));
        self.emit_persistent();
        if self.group.is_some() {
            self.run_room(text, images).await;
            return;
        }
        let turn_id = self.begin_turn(user_message(text, images)).await;
        let reason = self.turn_loop().await;
        self.end_wake(reason).await;
        self.end_turn(turn_id, reason);
    }

    /// What stops a wake from starting: the kill file, the limits.
    fn gate(&mut self, now: DateTime<Utc>) -> Option<(&'static str, String)> {
        let hub = self.hub();
        if hub.as_ref().is_some_and(|h| h.stopped()) {
            return Some(("killed", "Paused: the STOP file exists (Pause all).".into()));
        }
        let (global, cap) = hub.as_ref().map(|h| (h.global_today(), h.global_cap())).unwrap_or((0.0, 0.0));
        let caps = self.caps();
        self.with_run(|r| ps::check_wake_for(r, now, global, cap, caps)).flatten()
    }

    /// The run's limits besides time that apply here (see [`ps::Caps`]).
    fn caps(&self) -> ps::Caps {
        ps::Caps { tokens: self.tokens_capped(), money: self.money_capped() }
    }

    /// Whether the run's token budget applies to this conversation's model: not
    /// for a self-hosted one (this computer, the LAN or a tailnet), which costs
    /// nothing per token; its working time, wakes and deadline still bound it.
    fn tokens_capped(&self) -> bool {
        !self.config.providers.get(&self.rec.provider).is_some_and(|p| p.runs_locally())
    }

    /// Whether money bounds the run: not when every model it runs on is
    /// self-hosted, so nothing is paid (a chat's own; a group's lead and every
    /// member, image members too). A group with one priced member keeps its
    /// money limits. The UI asks the same of the bridge (`runs_locally`).
    fn money_capped(&self) -> bool {
        let local = |p: &str| self.config.providers.get(p).is_some_and(|c| c.runs_locally());
        match &self.group {
            Some(ctx) => {
                let sh = ctx.lock();
                let members = &sh.g.group.members;
                members.is_empty() || !members.iter().all(|m| local(&m.provider))
            }
            None => !local(&self.rec.provider),
        }
    }

    /// `Op::Wake`: the scheduler (or the thread itself) wakes the run.
    pub(super) async fn run_wake(&mut self, why: WakeWhy) {
        if !self.is_run_root() {
            return;
        }
        let now = self.clock_now();
        // Requests nobody answered in time; a pause past the deadline.
        let expired = self.with_run(|r| (ps::expire_pending(r, now), ps::expire_if_due(r, now)));
        let Some((expired_ids, run_expired)) = expired else { return };
        if run_expired {
            self.archive_run(now);
            self.persist_notice("expired");
            self.emit_persistent();
            self.save();
            return;
        }
        // Is it still due? (A stale timer after the person's round, a watch on a job no longer watched.)
        let why = self
            .with_run(|r| match &why {
                WakeWhy::Restarted => (r.status == RunStatus::Working).then(|| why.clone()),
                WakeWhy::Timer => ps::due_why(r, now),
                WakeWhy::Watch { job, .. } => (matches!(r.status, RunStatus::Resting | RunStatus::NeedsYou) && r.rest.as_ref().is_some_and(|x| x.watch_jobs.contains(job))).then(|| why.clone()),
                WakeWhy::Continue => (r.status == RunStatus::Working).then(|| why.clone()),
                _ => matches!(r.status, RunStatus::Resting | RunStatus::NeedsYou).then(|| why.clone()),
            })
            .flatten();
        let Some(why) = why else {
            if !expired_ids.is_empty() {
                // Expired requests are answers too: tell the run.
                let idle = self.with_run(|r| matches!(r.status, RunStatus::Resting | RunStatus::NeedsYou)).unwrap_or(false);
                if idle {
                    return Box::pin(self.run_wake(WakeWhy::Answer { request: expired_ids[0].clone() })).await;
                }
            }
            self.emit_persistent();
            return;
        };
        if let Some((reason, msg)) = self.gate(now) {
            self.persist_pause(reason, &msg);
            self.emit_persistent();
            self.save();
            return;
        }
        let local = self.with_run(|r| r.local).unwrap_or(false);
        if self.hub().is_some_and(|h| !h.power_allows(local)) {
            // On battery: local models wait (the scheduler looks again later).
            self.with_run(|r| {
                r.status = ps::idle_status(r);
                let until = now + Duration::minutes(15);
                match r.rest.as_mut() {
                    Some(x) => x.until = Some(ps::fmt(until)),
                    None => r.rest = Some(Rest { since: ps::fmt(now), until: Some(ps::fmt(until)), reason: "on battery".into(), next_check: String::new(), watch_jobs: vec![], watch_pattern: None, then: why.clone() }),
                }
            });
            self.emit_persistent();
            return;
        }
        let plan = self.plan_store_of().map(|p| p.read());
        let items = self.rec.plan.clone();
        let chat = self.chat();
        let packet = self
            .with_run(|r| {
                if matches!(why, WakeWhy::Schedule { .. } | WakeWhy::CatchUp { .. }) {
                    ps::advance_schedules(r, now);
                }
                let id = ps::begin_wake(r, &why, now);
                let memory = if chat { pp::Memory::Chat(&items) } else { pp::Memory::Group(plan.clone()) };
                let packet = pp::wake_packet(&id, &why, r, now, memory);
                for p in r.pending.iter_mut() {
                    if let Some(a) = p.answer.as_mut() {
                        a.told = true;
                    }
                }
                (id, packet)
            });
        let Some((id, packet)) = packet else { return };
        self.start_group_run();
        self.wake = Some(self.new_wake(id, why, now));
        let turn_id = self.begin_turn(Message::user_text(packet)).await;
        self.emit_persistent();
        let reason = self.turn_loop().await;
        self.end_wake(reason).await;
        self.end_turn(turn_id, reason);
    }

    fn plan_store_of(&self) -> Option<PlanStore> {
        let ctx = self.group.as_ref()?;
        Some(PlanStore::new(ctx.home.as_deref()?, &ctx.conversation))
    }

    fn upload_base_of(&self, group_id: &str) -> std::path::PathBuf {
        match &self.skills_home {
            Some(h) => uploads::group_dir(h, group_id),
            None => self.cwd.join(".prism/uploads"),
        }
    }

    /// The wake is over: decide the run's next state (rest, done, continue,
    /// back off, pause), log it, save.
    pub(super) async fn end_wake(&mut self, reason: TurnEndReason) {
        let Some(w) = self.wake.take() else { return };
        let now = self.clock_now();
        let secs = (now - w.started).num_seconds().max(0) as u64;
        // Quitting: the run stays as it is; the next launch resumes it.
        if self.shutdown {
            self.with_run(|r| {
                r.spent.active_secs += secs;
                push_log(r, WakeLog { id: w.id.clone(), at: ps::fmt(w.started), why: w.why.clone(), steps: w.steps, cost_usd: r.spent.cost_usd - w.cost_before, secs: secs as u32, outcome: WakeOutcome::Interrupted, posts: w.posts, files: w.files, note: "Prism quit".into() });
            });
            self.emit_persistent();
            return;
        }
        let (plan_moved, handed_back) = match &self.group {
            Some(ctx) => {
                let sh = ctx.lock();
                let done = sh.g.assignments.iter().any(|a| a.run == w.run_index && !a.room && a.status == prism_protocol::AssignStatus::Completed);
                (sh.g.plan_revision != w.plan_rev, done)
            }
            // A chat: its plan moved (steps done or changed).
            None => (plan_sig(&self.rec.plan) != w.plan_rev, false),
        };
        let person = matches!(w.why, WakeWhy::Person | WakeWhy::Start | WakeWhy::Answer { .. });
        let progress = w.files > 0 || plan_moved || handed_back || w.posts > 0 || w.finished || person;
        let provider_gone = self.rec.notices.last().and_then(|n| n.error.as_ref()).is_some_and(|e| e.code == prism_protocol::ErrorCode::ProviderDeleted);
        let mut notify: Option<(NotifyKind, String)> = None;
        let mut notice: Option<String> = None;
        let mut continue_now = false;
        let mut long_rest = false;
        self.with_run(|r| {
            r.spent.active_secs += secs;
            r.working_since = None;
            r.waking = None;
            let cost = r.spent.cost_usd - w.cost_before;
            let mut log = WakeLog { id: w.id.clone(), at: ps::fmt(w.started), why: w.why.clone(), steps: w.steps, cost_usd: cost, secs: secs as u32, outcome: WakeOutcome::Progress, posts: w.posts, files: w.files, note: String::new() };
            if r.status.ended() {
                log.note = if r.status == RunStatus::Done { "finished".into() } else { "stopped".into() };
            } else if r.status == RunStatus::Paused {
                log.outcome = WakeOutcome::Interrupted;
                log.note = format!("paused: {}", r.paused.as_ref().map(|p| p.reason.as_str()).unwrap_or(""));
            } else if w.finished {
                log.note = "finished".into();
            } else if provider_gone {
                ps::pause(r, "provider", "The model's provider was removed: pick another model for the lead.", now);
                log.outcome = WakeOutcome::Error;
                log.note = "paused: provider".into();
                notice = Some("paused:provider".into());
                notify = Some((NotifyKind::Paused, "The model's provider was removed.".into()));
            } else if reason == TurnEndReason::Interrupted {
                ps::pause(r, "user", "Stopped by you.", now);
                log.outcome = WakeOutcome::Interrupted;
                log.note = "paused: user".into();
                notice = Some("paused:user".into());
            } else if reason == TurnEndReason::Error {
                log.outcome = WakeOutcome::Error;
                match ps::judge_error(r) {
                    Ok(wait) => {
                        let until = now + wait;
                        r.rest = Some(Rest { since: ps::fmt(now), until: Some(ps::fmt(until)), reason: "retrying after an error".into(), next_check: String::new(), watch_jobs: vec![], watch_pattern: None, then: WakeWhy::Continue });
                        r.status = ps::idle_status(r);
                        log.note = format!("error; retrying at {}", ps::local_hhmm(until));
                    }
                    Err((why, msg)) => {
                        ps::pause(r, why, msg.clone(), now);
                        log.note = format!("paused: {why}");
                        notice = Some(format!("paused:{why}"));
                        notify = Some((NotifyKind::Paused, msg));
                    }
                }
            } else if reason == TurnEndReason::MaxSteps {
                // A long job goes on 50 steps at a time.
                let _ = ps::judge(r, progress, None, "");
                log.note = "step limit; continuing".into();
                continue_now = true;
            } else if let Some((rest, kind)) = w.rest.clone() {
                let (outcome, pause) = ps::judge(r, progress, Some(kind), &rest.reason);
                log.outcome = outcome;
                match pause {
                    Some((why, msg)) => {
                        ps::pause(r, why, msg.clone(), now);
                        log.note = format!("paused: {why}");
                        notice = Some(format!("paused:{why}"));
                        notify = Some((NotifyKind::Paused, msg));
                    }
                    None => {
                        long_rest = rest.until.as_deref().and_then(ps::parse).is_some_and(|u| u - now > Duration::minutes(30));
                        log.note = match rest.until.as_deref().and_then(ps::parse) {
                            Some(u) => format!("rested until {}: {}", ps::local_hhmm(u), rest.reason),
                            None => format!("rested: {}", rest.reason),
                        };
                        r.rest = Some(rest);
                        r.status = ps::idle_status(r);
                    }
                }
            } else {
                // Ended without rest or finish: continue after a while.
                let (outcome, pause) = ps::judge(r, progress, None, "");
                log.outcome = outcome;
                match pause {
                    Some((why, msg)) => {
                        ps::pause(r, why, msg.clone(), now);
                        log.note = format!("paused: {why}");
                        notice = Some(format!("paused:{why}"));
                        notify = Some((NotifyKind::Paused, msg));
                    }
                    None if r.open_pending().next().is_some() => {
                        // Waiting for the person: no wakes until an answer (or expiry).
                        r.rest = Some(Rest { since: ps::fmt(now), until: None, reason: "waiting for your answer".into(), next_check: String::new(), watch_jobs: vec![], watch_pattern: None, then: WakeWhy::Continue });
                        r.status = RunStatus::NeedsYou;
                        log.note = "waiting for the person".into();
                    }
                    None => {
                        let wait = if progress { Duration::seconds(r.budget.min_rest_secs as i64) } else { ps::no_progress_backoff(r, r.guard.no_progress.saturating_sub(1)) };
                        let until = now + wait;
                        r.rest = Some(Rest { since: ps::fmt(now), until: Some(ps::fmt(until)), reason: "continuing".into(), next_check: String::new(), watch_jobs: vec![], watch_pattern: None, then: WakeWhy::Continue });
                        r.status = RunStatus::Resting;
                        log.note = format!("continues at {}", ps::local_hhmm(until));
                    }
                }
            }
            push_log(r, log);
        });
        if let Some(n) = notice {
            self.persist_notice(&n);
        }
        if w.finished {
            self.archive_run(now);
        }
        if let Some((k, t)) = notify {
            self.persist_notify(k, &t);
        }
        // A long rest wakes to a cold cache: a small context is the cheapest wake.
        if long_rest && !self.cancel.is_cancelled() {
            let window = self.context_window() as f64;
            if self.current_context_estimate() as f64 > 0.3 * window {
                let _ = self.compact(true).await;
            }
        }
        if continue_now && self.run_working() {
            self.deferred.push_back(Op::Wake { why: WakeWhy::Continue });
        }
        self.emit_persistent();
        self.save();
    }

    // ── tools ────────────────────────────────────────────────────────────

    /// The wake should end now (`rest` or `finish` was called).
    pub(super) fn wake_ended(&self) -> bool {
        self.wake.as_ref().is_some_and(|w| w.rest.is_some() || w.finished)
    }

    /// One model request of the lead in a run.
    pub(super) fn persist_step(&mut self, cost: f64, tokens: u64) {
        if let Some(w) = self.wake.as_mut() {
            w.steps += 1;
        }
        if !self.run_working() {
            return;
        }
        let now = self.clock_now();
        self.with_run(|r| ps::record_spend(r, cost, tokens, now));
        if let Some(h) = self.hub() {
            h.add_global(cost);
        }
    }

    /// Files a call of this wake changed.
    pub(super) fn persist_files(&mut self, n: usize) {
        if let Some(w) = self.wake.as_mut() {
            w.files += n as u32;
        }
    }

    /// Before a model request in a run: would it cross a cap, or is the kill
    /// file there? Pauses the run first and says how this turn should end.
    pub(super) fn persist_preflight(&mut self, input_tokens: u64) -> Option<TurnEndReason> {
        // The run paused or ended during this wake (a member or a subagent hit
        // a limit): the wake ends here instead of spending on.
        if self.is_run_root() && self.wake.is_some() && !self.wake_ended() && self.run_status().is_some_and(|s| !s.active()) {
            return Some(TurnEndReason::Completed);
        }
        if !self.run_working() {
            return None;
        }
        let now = self.clock_now();
        let hub = self.hub();
        let stop = if hub.as_ref().is_some_and(|h| h.stopped()) {
            Some(("killed", "Paused: the STOP file exists (Pause all).".to_string()))
        } else {
            let max_out = self.max_output_tokens().map(|n| n as u64).unwrap_or(8192);
            let est = ps::estimate_cost(input_tokens, max_out, self.model_info.as_ref());
            let (global, cap) = hub.as_ref().map(|h| (h.global_today(), h.global_cap())).unwrap_or((0.0, 0.0));
            let caps = self.caps();
            self.with_run(|r| ps::preflight_for(r, est, input_tokens + max_out, now, global, cap, caps)).flatten()
        };
        let (reason, msg) = stop?;
        if self.is_run_root() {
            self.persist_pause(reason, &msg);
            self.emit_persistent();
            Some(TurnEndReason::Completed)
        } else {
            // A member or a chat's subagent: the shared run pauses; the lead (the chat) hears it from the result.
            let now = self.clock_now();
            let first = self.with_run(|r| {
                let was = r.status;
                ps::pause(r, reason, msg.clone(), now);
                was != r.status
            });
            if first == Some(true) {
                self.persist_notify(NotifyKind::Paused, &msg);
                self.emit_persistent();
            }
            Some(TurnEndReason::Interrupted)
        }
    }

    pub(super) fn run_persist_tool(&mut self, call: &Call) -> Part {
        self.emit(Event::ToolCallBegin { call_id: call.id.clone(), name: call.name.clone(), arguments: call.args.clone(), read_only: true });
        let out = if !self.is_run_root() || !self.run_working() || self.wake.is_none() {
            ToolOutput::err("Keep working is not on in this conversation.")
        } else {
            match call.name.as_str() {
                pp::REST_TOOL => self.tool_rest(&call.args),
                pp::POST_TOOL => self.tool_post(&call.args),
                pp::FINISH_TOOL => self.tool_finish(&call.args),
                _ => self.tool_schedule(&call.args),
            }
        };
        if call.name != pp::SCHEDULE_TOOL && !out.is_error {
            self.emit_persistent();
        }
        self.finish_call(call, Ok(out), 0)
    }

    fn tool_rest(&mut self, args: &Value) -> ToolOutput {
        let now = self.clock_now();
        let reason = str_arg(args, "reason");
        let next_check = str_arg(args, "next_check");
        if reason.is_empty() {
            return ToolOutput::err("rest needs a reason: what you wait for.");
        }
        let wanted = match (args.get("for_minutes").and_then(Value::as_f64), str_arg(args, "until")) {
            (Some(m), _) if m.is_finite() => Some(now + Duration::seconds((m * 60.0).round().max(0.0) as i64)),
            (_, u) if !u.is_empty() => match ps::parse_until(&u, now) {
                Some(t) => Some(t),
                None => return ToolOutput::err(format!("'{u}' is not a time: use HH:MM (local) or RFC 3339, or for_minutes.")),
            },
            _ => None,
        };
        let jobs: Vec<String> = match args.get("watch_jobs") {
            Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
            Some(Value::String(s)) => s.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
            _ => vec![],
        };
        let pattern = Some(str_arg(args, "watch_pattern")).filter(|p| !p.is_empty());
        if let Some(p) = &pattern {
            if let Err(e) = regex::Regex::new(p) {
                return ToolOutput::err(format!("watch_pattern is not a valid regular expression: {e}"));
            }
        }
        // Watched jobs must be this conversation's and still running.
        for j in &jobs {
            let info = self.background.as_ref().and_then(|b| b.info(j).filter(|_| b.conversation_of(j).as_deref() == Some(self.conversation.as_str())));
            match info {
                None => return ToolOutput::err(format!("There is no background job {j} in this conversation.")),
                Some(job) if job.status != prism_protocol::BackgroundStatus::Running => {
                    return ToolOutput::err(format!("{j} already ended ({:?}, exit code {:?}). Look at its output (shell_output) and go on now instead of resting.", job.status, job.exit_code));
                }
                _ => {}
            }
        }
        let wanted = if wanted.is_none() && !jobs.is_empty() { Some(now + Duration::hours(12)) } else { wanted };
        let (until, note) = self.with_run(|r| ps::clamp_rest(r, now, wanted)).unwrap_or((now + Duration::minutes(30), None));
        let kind = if str_arg(args, "state") == "blocked" { RestKind::Blocked } else { RestKind::Waiting };
        let rest = Rest { since: ps::fmt(now), until: Some(ps::fmt(until)), reason: reason.clone(), next_check: next_check.clone(), watch_jobs: jobs.clone(), watch_pattern: pattern, then: WakeWhy::Timer };
        // A chat's notes keep where things stand across context resets (its plan does the rest).
        let notes = str_arg(args, "notes");
        if self.chat() && !notes.is_empty() {
            let notes: String = notes.chars().take(pp::NOTES_CHARS).collect();
            self.with_run(|r| r.notes = notes);
        }
        // The plan's "Next check" keeps it across context resets.
        if let Some(store) = self.plan_store_of() {
            let (rev, text) = store.read();
            let body = format!("{} — {}{}", ps::local_long(until), if next_check.is_empty() { &reason } else { &next_check }, if jobs.is_empty() { String::new() } else { format!(" (or when {} ends)", jobs.join(", ")) });
            let page = ps::replace_section(&text, "Next check", &body);
            let me = self.group.as_ref().map(|c| c.me.clone()).unwrap_or_default();
            if let Ok(new_rev) = store.write(rev, &page, &me) {
                if let Some(ctx) = &self.group {
                    ctx.lock().g.plan_revision = new_rev;
                }
                // Writing the next check is bookkeeping, not progress.
                if let Some(w) = self.wake.as_mut() {
                    if w.plan_rev == rev {
                        w.plan_rev = new_rev;
                    }
                }
            }
        }
        if let Some(w) = self.wake.as_mut() {
            w.rest = Some((rest, kind));
        }
        let mut msg = format!("Resting until {} ({}).", ps::local_hhmm(until), ps::fmt(until));
        if !jobs.is_empty() {
            msg.push_str(&format!(" You will be woken earlier when {} ends{}.", jobs.join(", "), if args.get("watch_pattern").is_some() { " or prints a matching line" } else { "" }));
        }
        if let Some(n) = note {
            msg.push_str(&format!(" {n}"));
        }
        msg.push_str(" This wake ends now: don't call more tools.");
        ToolOutput::ok(msg)
    }

    fn tool_post(&mut self, args: &Value) -> ToolOutput {
        let text = str_arg(args, "text");
        if text.is_empty() {
            return ToolOutput::err("post needs text.");
        }
        if let Some(w) = self.wake.as_mut() {
            w.posts += 1;
        }
        if args.get("notify").and_then(Value::as_bool).unwrap_or(false) {
            self.persist_notify(NotifyKind::Report, &text);
        }
        ToolOutput::ok(if self.chat() { "Posted to the conversation." } else { "Posted to the room." })
    }

    fn tool_finish(&mut self, args: &Value) -> ToolOutput {
        let summary = str_arg(args, "summary");
        let evidence = str_arg(args, "evidence");
        if summary.is_empty() {
            return ToolOutput::err("finish needs a summary.");
        }
        let needs_evidence = self.with_run(|r| r.done_when.is_some()).unwrap_or(false);
        if needs_evidence && evidence.is_empty() {
            return ToolOutput::err("The person set a done-when condition: say how you verified it (evidence), or keep working.");
        }
        let now = self.clock_now();
        self.with_run(|r| {
            r.status = RunStatus::Done;
            r.rest = None;
            r.finished = Some(prism_protocol::RunFinish { summary: summary.clone(), evidence: evidence.clone(), at: ps::fmt(now) });
        });
        if let Some(w) = self.wake.as_mut() {
            w.finished = true;
        }
        self.persist_notice("done");
        self.persist_notify(NotifyKind::Done, &summary);
        ToolOutput::ok("Keep working is finished. This wake ends now.")
    }

    fn tool_schedule(&mut self, args: &Value) -> ToolOutput {
        let now = self.clock_now();
        let me = self.group.as_ref().map(|c| c.me.clone()).unwrap_or_default();
        let out = match str_arg(args, "action").as_str() {
            "add" => {
                let rule = match (args.get("every_minutes").and_then(Value::as_u64), str_arg(args, "daily_at")) {
                    (Some(m), _) => ScheduleRule::Every { minutes: m.min(10_080) as u32 },
                    (None, d) if !d.is_empty() => ScheduleRule::Daily { at: d },
                    _ => return ToolOutput::err("add needs every_minutes or daily_at."),
                };
                let note = str_arg(args, "note");
                match self.with_run(|r| ps::add_schedule(r, rule, &note, &me, now)) {
                    Some(Ok(id)) => {
                        let next = self.with_run(|r| r.schedules.iter().find(|s| s.id == id).and_then(|s| s.next_at.clone())).flatten().and_then(|t| ps::parse(&t)).map(ps::local_long).unwrap_or_default();
                        ToolOutput::ok(format!("Added schedule {id}; first wake {next}."))
                    }
                    Some(Err(e)) => ToolOutput::err(e),
                    None => ToolOutput::err("Keep working is not on."),
                }
            }
            "remove" => {
                let id = str_arg(args, "id");
                let removed = self.with_run(|r| {
                    let n = r.schedules.len();
                    r.schedules.retain(|s| s.id != id);
                    n != r.schedules.len()
                });
                if removed == Some(true) {
                    ToolOutput::ok(format!("Removed {id}."))
                } else {
                    ToolOutput::err(format!("There is no schedule {id}."))
                }
            }
            "list" | "" => {
                let list = self.with_run(|r| r.schedules.iter().map(|s| format!("- {} {:?} next {} — {}", s.id, s.rule, s.next_at.as_deref().and_then(ps::parse).map(ps::local_long).unwrap_or_default(), s.note)).collect::<Vec<_>>()).unwrap_or_default();
                return ToolOutput::ok(if list.is_empty() { "No schedules.".to_string() } else { list.join("\n") });
            }
            other => return ToolOutput::err(format!("Unknown action '{other}': add, remove or list.")),
        };
        self.emit_persistent();
        out
    }

    // ── approvals and questions while away ───────────────────────────────

    /// The person approved exactly this call while away: allowed once.
    pub(super) fn persist_take_grant(&mut self, fingerprint: &str) -> bool {
        let now = self.clock_now();
        let ok = self.with_run(|r| ps::take_grant(r, fingerprint, now)).unwrap_or(false);
        if ok {
            self.emit_persistent();
        }
        ok
    }

    #[allow(clippy::too_many_arguments)]
    fn new_request(&mut self, kind: PendingKind, summary: String, tool: Option<String>, approval: Option<ApprovalKind>, category: Option<AskCategory>, default: Option<String>, fingerprint: Option<String>, live: Option<String>) -> String {
        let now = self.clock_now();
        let hours = self.hub().map(|h| h.config().pending_expiry_hours).unwrap_or(24).max(1) as i64;
        let from = self.group.as_ref().map(|c| c.me.clone()).unwrap_or_default();
        let id = self
            .with_run(|r| {
                r.seq.request += 1;
                let id = format!("r{}", r.seq.request);
                r.pending.push(PendingRequest {
                    id: id.clone(),
                    kind,
                    from,
                    summary,
                    tool,
                    approval,
                    category,
                    default,
                    items: vec![],
                    fingerprint,
                    created_at: ps::fmt(now),
                    expires_at: ps::fmt(now + Duration::hours(hours)),
                    answer: None,
                    grant_until: None,
                    used: false,
                    live_request: live,
                });
                id
            })
            .unwrap_or_default();
        let what = match kind {
            PendingKind::Approval => "needs your approval",
            PendingKind::Question => "has a question for you",
        };
        let name = Some(self.run_name()).filter(|n| !n.is_empty()).unwrap_or_else(|| "Prism".into());
        self.persist_notify(NotifyKind::NeedsYou, &format!("{name} {what}"));
        self.emit_persistent();
        id
    }

    /// An approval the person isn't here to give: a pending request (once per
    /// identical call). The tool result says it didn't run.
    pub(super) fn queue_approval(&mut self, call: &Call, kind: &ApprovalKind, fingerprint: String, live: Option<String>) -> ToolOutput {
        let existing = self.with_run(|r| ps::open_request_for(r, &fingerprint)).flatten();
        let id = match existing {
            Some(id) => id,
            None => self.new_request(PendingKind::Approval, ps::approval_summary(&call.name, kind), Some(call.name.clone()), Some(kind.clone()), None, None, Some(fingerprint), live),
        };
        ToolOutput::err(format!(
            "Not run: this needs the person's approval and they are away. It waits as request {id} (it expires if nobody answers). \
Continue with work that doesn't depend on it, or rest. You will be woken when they answer; if it is still needed then, run it again exactly as before."
        ))
    }

    /// A question for the person while they are away: a pending request.
    pub(super) fn queue_question(&mut self, q: &crate::group::AskArgs, live: Option<String>) -> ToolOutput {
        let id = self.new_request(PendingKind::Question, q.summary(), None, None, Some(q.category), Some(q.default.clone()), None, live);
        if !q.items.is_empty() {
            self.with_run(|r| {
                if let Some(p) = r.pending.iter_mut().find(|p| p.id == id) {
                    p.items = q.items.clone();
                }
            });
            self.emit_persistent();
        }
        ToolOutput::ok(format!(
            "The person is away: your question waits as request {id}; their answer wakes the run. Don't act on your default for it. Go on with work that doesn't depend on the answer, or rest."
        ))
    }

    /// Wait for a live approval; in a run, give up and queue it when the person goes away.
    pub(super) async fn wait_approval_or_away(&mut self, request_id: &str) -> Result<Waited<prism_protocol::ApprovalDecision>, Cancelled> {
        if !self.run_working() || self.hub().is_none() {
            return self.wait_approval(request_id).await.map(Waited::Answered);
        }
        loop {
            if let Some(d) = self.approvals.remove(request_id) {
                return Ok(Waited::Answered(d));
            }
            if self.cancel.is_cancelled() || self.ops_closed {
                return Err(Cancelled);
            }
            if self.persist_away() {
                return Ok(Waited::Away);
            }
            let cancel = self.cancel.clone();
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Cancelled),
                op = self.ops.recv() => self.handle_turn_op(op).await,
                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
            }
        }
    }

    /// Wait for a live question's answer; in a run, queue it when the person goes away.
    pub(super) async fn wait_answer_or_away(&mut self, request_id: &str) -> Result<Waited<prism_protocol::AskReply>, Cancelled> {
        if !self.run_working() || self.hub().is_none() {
            return self.wait_answer(request_id).await.map(Waited::Answered);
        }
        loop {
            if let Some(a) = self.answers.remove(request_id) {
                return Ok(Waited::Answered(a));
            }
            if self.cancel.is_cancelled() || self.ops_closed {
                return Err(Cancelled);
            }
            if self.persist_away() {
                return Ok(Waited::Away);
            }
            let cancel = self.cancel.clone();
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Cancelled),
                op = self.ops.recv() => self.handle_turn_op(op).await,
                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
            }
        }
    }
}

/// Keep the newest wakes.
fn push_log(r: &mut PersistentRun, log: WakeLog) {
    r.wakes.push(log);
    let n = r.wakes.len();
    if n > PersistentRun::MAX_WAKES {
        r.wakes.drain(..n - PersistentRun::MAX_WAKES);
    }
}

/// An op for a conversation (the scheduler's wakes, the bridge's controls).
pub fn submission(op: Op) -> Submission {
    Submission { id: super::new_id(), op }
}

//! Keep working (持續工作): a conversation (a group's room, or a chat with one
//! agent) goes on working toward a standing order for hours or days. The lead
//! (the chat's agent) works in **wakes** (its normal turn loop, which in a
//! group can assign members) and **rests** between them; the rest is saved
//! with the conversation, and a wall-clock scheduler wakes the run again after
//! the app restarts or the Mac sleeps.
//!
//! - this file  — pure rules on [`PersistentRun`] (no I/O, the clock passed in),
//!   in the style of `group::runtime`: limits with the local-day rollover,
//!   the pre-flight cost check, rest clamping, the no-progress guard, catch-up
//!   coalescing, pending-request expiry, approval fingerprints.
//! - `hub`       — what the engine shares with every thread: the clock, the
//!   run index (`$PRISM_HOME/persistent/index.json`), the STOP file, presence,
//!   the global daily spend.
//! - `scheduler` — the wall-clock task that wakes resting runs.
//! - `prompt`    — the system prompt section, the wake packet and the tools.
//!
//! The thread side (wakes, tools, approvals while away) is in
//! `agent::persist`.

use chrono::{DateTime, Duration, Local, NaiveTime, TimeZone, Utc};
use prism_protocol::{
    ApprovalKind, PendingAnswer, PersistentBudget, PersistentPause, PersistentRun, ProgressGuard, RunSeq, RunStatus,
    Schedule, ScheduleRule, WakeOutcome, WakeWhy,
};

pub mod hub;
pub mod owner;
pub mod prompt;
pub mod scheduler;
pub mod verify;

pub use hub::{Hub, IndexEntry};
pub use scheduler::{Scheduler, WakeSink};

/// Wall-clock time. The scheduler and the threads read it through this, so
/// tests can move time on (Codex does the same with `time_provider`).
pub trait Clock: Send + Sync {
    fn now(&self) -> DateTime<Utc>;
}

/// The real clock.
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

/// A clock that only moves when told (tests, the mock).
pub struct FakeClock(std::sync::Mutex<DateTime<Utc>>);

impl FakeClock {
    pub fn new(at: DateTime<Utc>) -> Self {
        Self(std::sync::Mutex::new(at))
    }
    pub fn set(&self, at: DateTime<Utc>) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = at;
    }
    pub fn advance(&self, by: Duration) {
        let mut t = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *t += by;
    }
}

impl Clock for FakeClock {
    fn now(&self) -> DateTime<Utc> {
        *self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Wakes in a row without progress that pause a run.
pub const MAX_NO_PROGRESS: u32 = 3;
/// The same blocker this many times in a row pauses a run.
pub const MAX_BLOCKER_REPEATS: u32 = 3;
/// Failed wakes in a row that pause a run.
pub const MAX_ERRORS: u32 = 5;
/// Notifications per run per hour.
pub const MAX_NOTIFY_PER_HOUR: usize = 6;
/// An approval the person gave can be used this long (once).
pub const GRANT_MINUTES: i64 = 30;
/// A wake that comes this late is a catch-up (Prism was asleep or closed).
pub const CATCH_UP_AFTER_SECS: i64 = 120;
/// Past runs kept in the record.
pub const MAX_PAST_RUNS: usize = 20;

pub fn parse(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc))
}

pub fn fmt(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// The local calendar day of `t` (`YYYY-MM-DD`).
pub fn local_day(t: DateTime<Utc>) -> String {
    t.with_timezone(&Local).format("%Y-%m-%d").to_string()
}

/// `14:05` in local time.
pub fn local_hhmm(t: DateTime<Utc>) -> String {
    t.with_timezone(&Local).format("%H:%M").to_string()
}

/// `Fri 2026-12-19 14:05 (UTC+08:00)`.
pub fn local_long(t: DateTime<Utc>) -> String {
    t.with_timezone(&Local).format("%a %Y-%m-%d %H:%M (UTC%:z)").to_string()
}

/// A new run, working on its first wake.
pub fn new_run(id: String, order: &str, done_when: Option<&str>, budget: PersistentBudget, now: DateTime<Utc>) -> PersistentRun {
    let hours = budget.deadline_hours.clamp(1, PersistentBudget::MAX_DEADLINE_HOURS);
    let done_when = done_when.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    PersistentRun {
        id,
        status: RunStatus::Working,
        order: order.trim().to_string(),
        done_when,
        started_at: fmt(now),
        deadline_at: fmt(now + Duration::hours(hours as i64)),
        budget,
        spent: prism_protocol::PersistentSpend { day: local_day(now), ..Default::default() },
        rest: None,
        pending: vec![],
        schedules: vec![],
        wakes: vec![],
        guard: ProgressGuard::default(),
        paused: None,
        finished: None,
        working_since: Some(fmt(now)),
        waking: None,
        seq: RunSeq::default(),
        notified: vec![],
        local: false,
        notes: String::new(),
        ..Default::default()
    }
}

/// A new local day: today's counters start over.
pub fn roll_day(run: &mut PersistentRun, now: DateTime<Utc>) {
    let day = local_day(now);
    if run.spent.day != day {
        run.spent.day = day;
        run.spent.cost_today_usd = 0.0;
        run.spent.wakes_today = 0;
    }
}

/// Pause a run (the first reason wins until it is resumed).
pub fn pause(run: &mut PersistentRun, reason: &str, message: impl Into<String>, now: DateTime<Utc>) {
    if run.status.ended() {
        return;
    }
    if run.paused.is_none() {
        run.paused = Some(PersistentPause { reason: reason.into(), message: message.into(), at: fmt(now) });
    }
    run.status = RunStatus::Paused;
    run.rest = None;
    run.working_since = None;
    run.waking = None;
}

/// Which of a run's limits apply besides time (its deadline and wakes always
/// do). A self-hosted model (this computer, the LAN or a
/// tailnet) costs nothing: its tokens aren't capped (`tokens`), and a run
/// whose every model is self-hosted isn't bounded by money (`money`: the
/// run's and today's budget, and the cap for all runs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Caps {
    pub tokens: bool,
    pub money: bool,
}

impl Caps {
    pub const ALL: Caps = Caps { tokens: true, money: true };
}

/// A limit that stops the run, if one is reached: `(reason, message)`.
/// `global`: what every run spent today, against `global_cap`.
pub fn check_limits(run: &mut PersistentRun, now: DateTime<Utc>, global: f64, global_cap: f64) -> Option<(&'static str, String)> {
    check_limits_for(run, now, global, global_cap, Caps::ALL)
}

/// The run's own spending caps that apply: money (its budget and a per-day
/// cap) and tokens, unless the person chose no spending limit
/// ([`PersistentBudget::no_spend_limit`]). The cap for all runs is `caps.money`
/// alone: it holds even then.
fn own_caps(run: &PersistentRun, caps: Caps) -> Caps {
    let free = run.budget.no_spend_limit;
    Caps { tokens: caps.tokens && !free, money: caps.money && !free }
}

/// [`check_limits`] with only the `caps` that apply to the run's models.
pub fn check_limits_for(run: &mut PersistentRun, now: DateTime<Utc>, global: f64, global_cap: f64, caps: Caps) -> Option<(&'static str, String)> {
    roll_day(run, now);
    let own = own_caps(run, caps);
    let b = run.budget;
    let s = &run.spent;
    if parse(&run.deadline_at).is_some_and(|d| now >= d) {
        return Some(("deadline", format!("The deadline passed ({}).", local_long(parse(&run.deadline_at).unwrap_or(now)))));
    }
    if own.money && s.cost_usd >= b.max_cost_usd {
        return Some(("cost", format!("The run used its budget (${:.2} of ${:.2}).", s.cost_usd, b.max_cost_usd)));
    }
    if own.money && b.max_cost_per_day_usd > 0.0 && s.cost_today_usd >= b.max_cost_per_day_usd {
        return Some(("cost_day", format!("The run used today's budget (${:.2} of ${:.2}).", s.cost_today_usd, b.max_cost_per_day_usd)));
    }
    if caps.money && global_cap > 0.0 && global >= global_cap {
        return Some(("global_cap", format!("All runs together used today's limit (${global:.2} of ${global_cap:.2}).")));
    }
    if own.tokens && s.tokens >= b.max_tokens {
        return Some(("tokens", format!("The run used its token budget ({} of {}).", s.tokens, b.max_tokens)));
    }
    // Working time (`active_secs`) bounds nothing any more: how long, the
    // deadline above, is the run's one time limit.
    None
}

/// Before a wake starts: the limits, and the number of wakes today.
pub fn check_wake(run: &mut PersistentRun, now: DateTime<Utc>, global: f64, global_cap: f64) -> Option<(&'static str, String)> {
    check_wake_for(run, now, global, global_cap, Caps::ALL)
}

/// [`check_wake`] with [`check_limits_for`]'s `caps`.
pub fn check_wake_for(run: &mut PersistentRun, now: DateTime<Utc>, global: f64, global_cap: f64, caps: Caps) -> Option<(&'static str, String)> {
    if let Some(r) = check_limits_for(run, now, global, global_cap, caps) {
        return Some(r);
    }
    if run.spent.wakes_today >= run.budget.max_wakes_per_day {
        return Some(("wakes_day", format!("The run woke {} times today, its limit.", run.budget.max_wakes_per_day)));
    }
    None
}

/// Before a model request: would it cross a cap? `est_cost`: the request's
/// worst case (None: the model has no prices); `est_tokens`: its tokens.
pub fn preflight(run: &mut PersistentRun, est_cost: Option<f64>, est_tokens: u64, now: DateTime<Utc>, global: f64, global_cap: f64) -> Option<(&'static str, String)> {
    preflight_for(run, est_cost, est_tokens, now, global, global_cap, Caps::ALL)
}

/// [`preflight`] with [`check_limits_for`]'s `caps`.
pub fn preflight_for(run: &mut PersistentRun, est_cost: Option<f64>, est_tokens: u64, now: DateTime<Utc>, global: f64, global_cap: f64, caps: Caps) -> Option<(&'static str, String)> {
    if let Some(r) = check_limits_for(run, now, global, global_cap, caps) {
        return Some(r);
    }
    let own = own_caps(run, caps);
    let b = run.budget;
    let s = &run.spent;
    if let Some(c) = est_cost.filter(|c| caps.money && c.is_finite() && *c > 0.0) {
        if own.money && s.cost_usd + c > b.max_cost_usd {
            return Some(("cost", format!("The next step could cost up to ${c:.2}, past the run's budget (${:.2} of ${:.2} used).", s.cost_usd, b.max_cost_usd)));
        }
        if own.money && b.max_cost_per_day_usd > 0.0 && s.cost_today_usd + c > b.max_cost_per_day_usd {
            return Some(("cost_day", format!("The next step could cost up to ${c:.2}, past today's budget (${:.2} of ${:.2} used).", s.cost_today_usd, b.max_cost_per_day_usd)));
        }
        if global_cap > 0.0 && global + c > global_cap {
            return Some(("global_cap", format!("The next step could cost up to ${c:.2}, past today's limit for all runs (${global:.2} of ${global_cap:.2} used).")));
        }
    }
    if own.tokens && s.tokens + est_tokens > b.max_tokens {
        return Some(("tokens", format!("The next step would pass the run's token budget ({} of {} used).", s.tokens, b.max_tokens)));
    }
    None
}

/// Worst-case cost of a request: its input and its whole output budget.
pub fn estimate_cost(input_tokens: u64, max_output: u64, info: Option<&prism_protocol::ModelInfo>) -> Option<f64> {
    let info = info?;
    let (i, o) = (info.input_price_per_mtok?, info.output_price_per_mtok?);
    Some((input_tokens as f64 * i + max_output as f64 * o) / 1_000_000.0)
}

/// One model request's cost and tokens count toward the run.
pub fn record_spend(run: &mut PersistentRun, cost: f64, tokens: u64, now: DateTime<Utc>) {
    roll_day(run, now);
    if cost.is_finite() && cost > 0.0 {
        run.spent.cost_usd += cost;
        run.spent.cost_today_usd += cost;
    }
    run.spent.tokens += tokens;
}

/// A wake begins: counters, status. Returns the wake's id (`w3`).
pub fn begin_wake(run: &mut PersistentRun, why: &WakeWhy, now: DateTime<Utc>) -> String {
    roll_day(run, now);
    run.waking = Some(why.clone());
    run.seq.wake += 1;
    run.spent.wakes_today += 1;
    run.spent.wakes_total += 1;
    run.status = RunStatus::Working;
    run.rest = None;
    run.working_since = Some(fmt(now));
    format!("w{}", run.seq.wake)
}

/// Where the lead's rest ends: the time asked for (minutes from now, or a
/// time), clamped to `[min_rest, max_rest]` and to the deadline. Returns the
/// end and a note when it was changed.
pub fn clamp_rest(run: &PersistentRun, now: DateTime<Utc>, wanted: Option<DateTime<Utc>>) -> (DateTime<Utc>, Option<String>) {
    let b = run.budget;
    let min = now + Duration::seconds(b.min_rest_secs.max(1) as i64);
    let max = now + Duration::seconds(b.max_rest_secs.max(b.min_rest_secs).max(60) as i64);
    let want = wanted.unwrap_or(now + Duration::minutes(30));
    let mut until = want;
    let mut note = None;
    if until < min {
        until = min;
        note = Some(format!("The shortest rest is {} s.", b.min_rest_secs));
    } else if until > max {
        until = max;
        note = Some(format!("The longest rest is {} h.", b.max_rest_secs / 3600));
    }
    if let Some(d) = parse(&run.deadline_at) {
        if until > d {
            until = d.max(now);
            note = Some("The run's deadline comes first.".into());
        }
    }
    (until, note)
}

/// `HH:MM` (local, today or tomorrow) or RFC 3339 → a time.
pub fn parse_until(s: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let s = s.trim();
    if let Some(t) = parse(s) {
        return Some(t);
    }
    let hm = NaiveTime::parse_from_str(s, "%H:%M").ok()?;
    let local_now = now.with_timezone(&Local);
    let today = local_now.date_naive().and_time(hm);
    let mut at = Local.from_local_datetime(&today).earliest()?;
    if at <= local_now {
        at = Local.from_local_datetime(&(today + Duration::days(1))).earliest()?;
    }
    Some(at.with_timezone(&Utc))
}

/// When the run should be woken next (None: only the person, an answer or a
/// watch can wake it, or it is not resting at all).
pub fn next_due(run: &PersistentRun) -> Option<DateTime<Utc>> {
    if !matches!(run.status, RunStatus::Resting | RunStatus::NeedsYou) {
        return None;
    }
    let mut due: Option<DateTime<Utc>> = run.rest.as_ref().and_then(|r| r.until.as_deref()).and_then(parse);
    let mut take = |t: Option<DateTime<Utc>>| {
        if let Some(t) = t {
            due = Some(due.map_or(t, |d| d.min(t)));
        }
    };
    for p in run.pending.iter().filter(|p| p.open()) {
        take(parse(&p.expires_at));
    }
    for s in run.schedules.iter().filter(|s| s.enabled) {
        take(s.next_at.as_deref().and_then(parse));
    }
    take(parse(&run.deadline_at));
    due
}

/// What the due wake is called: the rest's own (timer, continue), a
/// schedule, or a catch-up when it comes [`CATCH_UP_AFTER_SECS`] late.
pub fn due_why(run: &PersistentRun, now: DateTime<Utc>) -> Option<WakeWhy> {
    let due = next_due(run)?;
    if now < due {
        return None;
    }
    let late = (now - due).num_seconds();
    let schedule = run.schedules.iter().filter(|s| s.enabled).find(|s| s.next_at.as_deref().and_then(parse) == Some(due));
    if late >= CATCH_UP_AFTER_SECS {
        let missed = match schedule {
            Some(s) => missed_runs(&s.rule, due, now),
            None => 1,
        };
        return Some(WakeWhy::CatchUp { missed, since: fmt(due) });
    }
    if let Some(s) = schedule {
        return Some(WakeWhy::Schedule { id: s.id.clone() });
    }
    Some(run.rest.as_ref().filter(|r| r.until.as_deref().and_then(parse) == Some(due)).map(|r| r.then.clone()).unwrap_or(WakeWhy::Timer))
}

/// How many times a schedule came due from `first` up to `now` (at least 1).
pub fn missed_runs(rule: &ScheduleRule, first: DateTime<Utc>, now: DateTime<Utc>) -> u32 {
    let mut n = 1u32;
    let mut t = first;
    while let Some(next) = next_schedule_at(rule, t) {
        if next > now || n >= 10_000 {
            break;
        }
        n += 1;
        t = next;
    }
    n
}

/// The schedule's next time strictly after `after`.
pub fn next_schedule_at(rule: &ScheduleRule, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
    match rule {
        ScheduleRule::Every { minutes } => Some(after + Duration::minutes((*minutes).max(1) as i64)),
        ScheduleRule::Daily { at } => {
            let hm = NaiveTime::parse_from_str(at.trim(), "%H:%M").ok()?;
            let local = after.with_timezone(&Local);
            let mut day = local.date_naive();
            for _ in 0..3 {
                // A time a DST jump skips takes the first valid one after it.
                let naive = day.and_time(hm);
                let cand = Local.from_local_datetime(&naive).earliest().or_else(|| Local.from_local_datetime(&(naive + Duration::hours(1))).earliest());
                if let Some(c) = cand.map(|c| c.with_timezone(&Utc)).filter(|c| *c > after) {
                    return Some(c);
                }
                day = day.succ_opt()?;
            }
            None
        }
    }
}

/// After a schedule fired (or was caught up) at `now`: its next time.
pub fn advance_schedules(run: &mut PersistentRun, now: DateTime<Utc>) {
    for s in run.schedules.iter_mut().filter(|s| s.enabled) {
        let due = s.next_at.as_deref().and_then(parse);
        let past = match due {
            Some(d) => d <= now,
            None => true,
        };
        if past {
            if due.is_some() {
                s.last_at = Some(fmt(now));
            }
            s.next_at = next_schedule_at(&s.rule, now).map(fmt);
        }
    }
}

/// A new schedule (its first time computed).
pub fn add_schedule(run: &mut PersistentRun, rule: ScheduleRule, note: &str, by: &str, now: DateTime<Utc>) -> Result<String, String> {
    match &rule {
        ScheduleRule::Every { minutes } if *minutes < 5 => return Err("A schedule repeats at most every 5 minutes.".into()),
        ScheduleRule::Daily { at } if NaiveTime::parse_from_str(at.trim(), "%H:%M").is_err() => return Err(format!("'{at}' is not a time (HH:MM).")),
        _ => {}
    }
    if run.schedules.iter().filter(|s| s.enabled).count() >= 5 {
        return Err("A run has at most 5 schedules; remove one first.".into());
    }
    run.seq.schedule += 1;
    let id = format!("s{}", run.seq.schedule);
    let next_at = next_schedule_at(&rule, now).map(fmt);
    run.schedules.push(Schedule { id: id.clone(), rule, note: note.trim().to_string(), next_at, last_at: None, enabled: true, by: by.into() });
    Ok(id)
}

/// Waiting time after `n` wakes in a row without progress: 1, 2, 4, 8 …
/// minutes, within the run's rest limits.
pub fn no_progress_backoff(run: &PersistentRun, n: u32) -> Duration {
    let b = run.budget;
    let secs = 60u64.saturating_mul(1u64 << n.min(16)).clamp(b.min_rest_secs as u64, b.max_rest_secs.max(60) as u64);
    Duration::seconds(secs as i64)
}

/// Waiting time after `n` failed wakes in a row: 1, 5, 15, 60 minutes.
pub fn error_backoff(n: u32) -> Duration {
    Duration::minutes(match n {
        0 | 1 => 1,
        2 => 5,
        3 => 15,
        _ => 60,
    })
}

/// `Waiting for  CI.` → `waiting for ci`.
pub fn normalize_blocker(s: &str) -> String {
    crate::group::runtime::normalize_brief(s)
}

/// How a rest describes the wake that is ending.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestKind {
    /// Waiting on something specific (a process, a check the order asks for).
    Waiting,
    /// Can't go on without something changing.
    Blocked,
}

/// The guard's verdict on a wake that ended, and the pause it calls for.
/// `progress`: objective signs (files, plan, a member's report, a post, the
/// person). `rest`: how the lead rested (None: it ended without `rest`).
/// `blocker`: the rest's reason.
pub fn judge(run: &mut PersistentRun, progress: bool, rest: Option<RestKind>, blocker: &str) -> (WakeOutcome, Option<(&'static str, String)>) {
    let g = &mut run.guard;
    g.errors = 0;
    if progress {
        g.no_progress = 0;
        g.blocker = None;
        g.blocker_repeats = 0;
        return (WakeOutcome::Progress, None);
    }
    match rest {
        Some(RestKind::Waiting) => return (WakeOutcome::Wait, None),
        Some(RestKind::Blocked) => {
            let b = normalize_blocker(blocker);
            if !b.is_empty() && g.blocker.as_deref() == Some(b.as_str()) {
                g.blocker_repeats += 1;
            } else {
                g.blocker = Some(b).filter(|b| !b.is_empty());
                g.blocker_repeats = 1;
            }
        }
        None => {}
    }
    g.no_progress += 1;
    if g.blocker_repeats >= MAX_BLOCKER_REPEATS {
        return (WakeOutcome::NoProgress, Some(("blocked", format!("Stuck on the same thing {MAX_BLOCKER_REPEATS} times: {}", blocker.trim()))));
    }
    if g.no_progress >= MAX_NO_PROGRESS {
        let why = if blocker.trim().is_empty() { String::new() } else { format!(": {}", blocker.trim()) };
        return (WakeOutcome::NoProgress, Some(("no_progress", format!("{MAX_NO_PROGRESS} wakes in a row made no progress{why}"))));
    }
    (WakeOutcome::NoProgress, None)
}

/// A failed wake: the backoff before the next try, or the pause.
pub fn judge_error(run: &mut PersistentRun) -> Result<Duration, (&'static str, String)> {
    run.guard.errors += 1;
    let n = run.guard.errors;
    if n >= MAX_ERRORS {
        return Err(("errors", format!("{MAX_ERRORS} wakes in a row failed.")));
    }
    Ok(error_backoff(n))
}

/// Requests nobody answered in time are denied. Returns their ids.
pub fn expire_pending(run: &mut PersistentRun, now: DateTime<Utc>) -> Vec<String> {
    let mut out = vec![];
    for p in run.pending.iter_mut().filter(|p| p.open()) {
        if parse(&p.expires_at).is_some_and(|e| now >= e) {
            let approved = if p.kind == prism_protocol::PendingKind::Approval { Some(false) } else { None };
            p.answer = Some(PendingAnswer { approved, text: None, at: fmt(now), expired: true, told: false });
            out.push(p.id.clone());
        }
    }
    out
}

/// The status of a run that is not working: needs you while requests wait.
pub fn idle_status(run: &PersistentRun) -> RunStatus {
    if run.open_pending().next().is_some() {
        RunStatus::NeedsYou
    } else {
        RunStatus::Resting
    }
}

/// Use an approval the person gave for exactly this call (once, within its window).
pub fn take_grant(run: &mut PersistentRun, fingerprint: &str, now: DateTime<Utc>) -> bool {
    let p = run.pending.iter_mut().find(|p| {
        !p.used
            && p.fingerprint.as_deref() == Some(fingerprint)
            && p.answer.as_ref().is_some_and(|a| a.approved == Some(true))
            && p.grant_until.as_deref().and_then(parse).is_some_and(|g| now < g)
    });
    match p {
        Some(p) => {
            p.used = true;
            true
        }
        None => false,
    }
}

/// The same request is already waiting (don't ask twice): its id.
pub fn open_request_for(run: &PersistentRun, fingerprint: &str) -> Option<String> {
    run.pending.iter().find(|p| p.open() && p.fingerprint.as_deref() == Some(fingerprint)).map(|p| p.id.clone())
}

/// Whether a notification may go out now (at most [`MAX_NOTIFY_PER_HOUR`]
/// per run per hour); records it when it may.
pub fn notify_ok(run: &mut PersistentRun, now: DateTime<Utc>) -> bool {
    let hour_ago = now - Duration::hours(1);
    run.notified.retain(|t| parse(t).is_some_and(|t| t > hour_ago));
    if run.notified.len() >= MAX_NOTIFY_PER_HOUR {
        return false;
    }
    run.notified.push(fmt(now));
    true
}

/// More money or time for a run (from the pause banner or the status menu).
/// More money goes to the run's budget and today's (a run without a per-day
/// cap stays without one).
pub fn extend(run: &mut PersistentRun, cost_usd: Option<f64>, hours: Option<u32>, now: DateTime<Utc>) {
    if let Some(c) = cost_usd.filter(|c| c.is_finite() && *c > 0.0) {
        run.budget.max_cost_usd = run.spent.cost_usd.max(run.budget.max_cost_usd) + c;
        if run.budget.max_cost_per_day_usd > 0.0 {
            run.budget.max_cost_per_day_usd = run.spent.cost_today_usd.max(run.budget.max_cost_per_day_usd) + c;
        }
    }
    if let Some(h) = hours.filter(|h| *h > 0) {
        let started = parse(&run.started_at).unwrap_or(now);
        let limit = started + Duration::hours(PersistentBudget::MAX_DEADLINE_HOURS as i64);
        let from = parse(&run.deadline_at).unwrap_or(now).max(now);
        run.deadline_at = fmt((from + Duration::hours(h as i64)).min(limit));
    }
}

/// Resume a paused run: what made it pause is lifted (limits get room where
/// they were the reason; a run paused for working time by an older Prism
/// just goes on, nothing bounds that now). Returns false when it can't resume
/// (ended).
pub fn resume(run: &mut PersistentRun, now: DateTime<Utc>) -> bool {
    if run.status.ended() {
        return false;
    }
    let reason = run.paused.as_ref().map(|p| p.reason.clone()).unwrap_or_default();
    match reason.as_str() {
        "no_progress" | "blocked" | "errors" => run.guard = ProgressGuard::default(),
        "wakes_day" => run.budget.max_wakes_per_day = run.spent.wakes_today + run.budget.max_wakes_per_day.max(12),
        "tokens" => run.budget.max_tokens = run.spent.tokens + run.budget.max_tokens.max(1_000_000) / 2,
        _ => {}
    }
    run.paused = None;
    run.status = RunStatus::Resting;
    run.rest = Some(prism_protocol::Rest {
        since: fmt(now),
        until: Some(fmt(now)),
        reason: "resumed".into(),
        next_check: String::new(),
        watch_jobs: vec![],
        watch_pattern: None,
        then: WakeWhy::Manual,
    });
    true
}

/// A run that was paused past its deadline ends.
pub fn expire_if_due(run: &mut PersistentRun, now: DateTime<Utc>) -> bool {
    if run.status == RunStatus::Paused && parse(&run.deadline_at).is_some_and(|d| now >= d) && run.paused.as_ref().is_some_and(|p| p.reason != "deadline") {
        run.status = RunStatus::Expired;
        return true;
    }
    false
}

/// The run as one line for a past-runs list.
pub fn summary_of(run: &PersistentRun, now: DateTime<Utc>) -> prism_protocol::RunSummary {
    prism_protocol::RunSummary {
        id: run.id.clone(),
        order: run.order.chars().take(200).collect(),
        status: run.status,
        started_at: run.started_at.clone(),
        ended_at: fmt(now),
        cost_usd: run.spent.cost_usd,
        wakes: run.spent.wakes_total,
    }
}

/// Fingerprint of an approval: tool, normalized arguments and folder. An
/// approval given while away allows one run of exactly this.
pub fn fingerprint(tool: &str, kind: &ApprovalKind, cwd: &str) -> String {
    let norm = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let body = match kind {
        ApprovalKind::Command { command, cwd: c, .. } => format!("cmd\u{1f}{}\u{1f}{}", norm(command), c),
        ApprovalKind::FileChange { path, diff } => format!("file\u{1f}{path}\u{1f}{:016x}", fnv(diff.as_bytes())),
        ApprovalKind::NoteChange { path, diff, to, .. } => format!("note\u{1f}{path}\u{1f}{}\u{1f}{:016x}", to.as_deref().unwrap_or(""), fnv(diff.as_bytes())),
        ApprovalKind::McpTool { server, tool, arguments } => format!("mcp\u{1f}{server}\u{1f}{tool}\u{1f}{}", norm(arguments)),
        ApprovalKind::Other { description } => format!("other\u{1f}{}", norm(description)),
        ApprovalKind::RemoteCommand { host, command, cwd: c, .. } => format!("rcmd\u{1f}{host}\u{1f}{}\u{1f}{c}", norm(command)),
        ApprovalKind::RemoteFileChange { host, path, diff, .. } => format!("rfile\u{1f}{host}\u{1f}{path}\u{1f}{:016x}", fnv(diff.as_bytes())),
        ApprovalKind::RemoteFileRead { host, path, .. } => format!("rread\u{1f}{host}\u{1f}{path}"),
    };
    format!("{:016x}", fnv(format!("{tool}\u{1f}{cwd}\u{1f}{body}").as_bytes()))
}

/// FNV-1a, 64 bit (stable across builds, unlike the std hasher).
fn fnv(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// A one-line description of an approval (for the rows and the model): a
/// longer command ends in `…`. The card shows the whole request.
pub fn approval_summary(tool: &str, kind: &ApprovalKind) -> String {
    let one = |s: &str| {
        let mut lines = s.lines().map(str::trim).filter(|l| !l.is_empty());
        let l = lines.next().unwrap_or("");
        let long = l.chars().count() > 160;
        let first: String = l.chars().take(160).collect();
        match (long, lines.next()) {
            (true, _) => format!("{first}…"),
            (false, Some(_)) => format!("{first} …"),
            (false, None) => first,
        }
    };
    match kind {
        ApprovalKind::Command { command, .. } => one(command),
        ApprovalKind::FileChange { path, .. } => format!("{tool} {path}"),
        ApprovalKind::NoteChange { path, to: Some(to), .. } => format!("{tool} {path} → {to}"),
        ApprovalKind::NoteChange { path, .. } => format!("{tool} {path}"),
        ApprovalKind::McpTool { server, tool, .. } => format!("{server} › {tool}"),
        ApprovalKind::Other { description } => format!("{tool}: {}", one(description)),
        ApprovalKind::RemoteCommand { host_label, command, .. } => format!("{host_label}: {}", one(command)),
        ApprovalKind::RemoteFileChange { host_label, path, .. } => format!("{tool} {host_label}:{path}"),
        ApprovalKind::RemoteFileRead { host_label, path, .. } => format!("{tool} {host_label}:{path}"),
    }
}

/// Things that always wait for the person while they are away, whatever the
/// approval level: publishing and pushing, global installs, privileged or
/// remote commands, writes outside the work folder, MCP tools that write.
pub fn hard_ask(kind: &ApprovalKind) -> bool {
    match kind {
        // Another computer: commands that reach it, and everything on attached hosts.
        ApprovalKind::Command { ssh: true, .. } | ApprovalKind::RemoteCommand { .. } | ApprovalKind::RemoteFileChange { .. } | ApprovalKind::RemoteFileRead { .. } => true,
        ApprovalKind::Command { command, .. } => {
            let c = format!(" {} ", command.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" "));
            const WORDS: &[&str] = &[
                " git push", " npm publish", " pnpm publish", " yarn publish", " cargo publish", " twine upload", " gem push", " docker push",
                " gh release", " gh pr merge", " gh pr create", " gh repo", " vercel", " netlify deploy", " fly deploy", " firebase deploy",
                " npm install -g", " npm i -g", " npm install --global", " pnpm add -g", " yarn global", " brew install", " cargo install",
                " pip install --user", " sudo ", " ssh ", " scp ", " rsync ", " kubectl ", " terraform apply", " aws ", " gcloud ",
                " curl -x post", " curl --data", " curl -d ", " mail ", " sendmail",
            ];
            WORDS.iter().any(|w| c.contains(w)) || c.contains("| sh ") || c.contains("| bash ")
        }
        ApprovalKind::FileChange { path, .. } => path.starts_with('/') || path.starts_with('~') || path.split(['/', '\\']).any(|p| p == ".."),
        // Every note keeps the text a change replaced.
        ApprovalKind::NoteChange { .. } => false,
        ApprovalKind::McpTool { .. } => true,
        ApprovalKind::Other { .. } => false,
    }
}

/// Replace (or add) a `## <title>` section of a Markdown page.
pub fn replace_section(page: &str, title: &str, body: &str) -> String {
    let head = format!("## {title}");
    let mut out = String::new();
    let mut lines = page.lines().peekable();
    let mut done = false;
    while let Some(l) = lines.next() {
        if !done && l.trim() == head {
            out.push_str(&head);
            out.push('\n');
            out.push_str(body.trim_end());
            out.push_str("\n\n");
            // Skip the old body.
            while let Some(n) = lines.peek() {
                if n.starts_with("## ") || n.starts_with("# ") {
                    break;
                }
                lines.next();
            }
            done = true;
            continue;
        }
        out.push_str(l);
        out.push('\n');
    }
    if !done {
        if !out.is_empty() && !out.ends_with("\n\n") {
            out.push('\n');
        }
        out.push_str(&head);
        out.push('\n');
        out.push_str(body.trim_end());
        out.push('\n');
    }
    out.trim_end().to_string() + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism_protocol::{PendingKind, PendingRequest, Rest};

    fn t(s: &str) -> DateTime<Utc> {
        parse(s).unwrap()
    }
    fn local(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Utc> {
        Local.with_ymd_and_hms(y, mo, d, h, mi, 0).earliest().unwrap().with_timezone(&Utc)
    }
    fn run_at(now: DateTime<Utc>) -> PersistentRun {
        new_run("p1".into(), "watch CI", Some("CI green"), PersistentBudget::default(), now)
    }
    fn rest_until(run: &mut PersistentRun, until: DateTime<Utc>, then: WakeWhy) {
        run.status = RunStatus::Resting;
        run.rest = Some(Rest { since: fmt(until), until: Some(fmt(until)), reason: "x".into(), next_check: String::new(), watch_jobs: vec![], watch_pattern: None, then });
    }

    #[test]
    fn new_run_deadline_and_day() {
        let now = t("2026-12-19T06:00:00Z");
        let r = run_at(now);
        assert_eq!(r.deadline_at, "2026-12-20T06:00:00Z");
        assert_eq!(r.spent.day, local_day(now));
        assert_eq!(r.done_when.as_deref(), Some("CI green"));
        let r2 = new_run("p".into(), " x ", Some("  "), PersistentBudget { deadline_hours: 1000, ..Default::default() }, now);
        assert_eq!(r2.done_when, None);
        assert_eq!(r2.order, "x");
        assert_eq!(parse(&r2.deadline_at).unwrap() - now, Duration::hours(168), "deadline capped at 7 days");
    }

    #[test]
    fn limits_with_local_midnight_rollover() {
        let late = local(2026, 12, 19, 23, 30);
        // No per-day cap unless config.toml sets one: a day's spend alone stops nothing.
        let mut free_day = run_at(late);
        record_spend(&mut free_day, 9.0, 0, late);
        assert_eq!(free_day.budget.max_cost_per_day_usd, 0.0);
        assert!(check_limits(&mut free_day, late, 0.0, 0.0).is_none());
        assert!(preflight(&mut free_day, Some(0.5), 10, late, 0.0, 0.0).is_none());
        extend(&mut free_day, Some(5.0), None, late);
        assert_eq!((free_day.budget.max_cost_usd, free_day.budget.max_cost_per_day_usd), (15.0, 0.0), "more money adds no per-day cap");
        // With one ($3 a day):
        let mut r = run_at(late);
        r.budget.max_cost_per_day_usd = 3.0;
        record_spend(&mut r, 2.9, 1000, late);
        assert!(check_limits(&mut r, late, 0.0, 10.0).is_none());
        record_spend(&mut r, 0.2, 10, late);
        assert_eq!(check_limits(&mut r, late, 0.0, 10.0).unwrap().0, "cost_day");
        // After local midnight today's money starts over, the run's total doesn't.
        let next = late + Duration::hours(1);
        assert!(check_limits(&mut r, next, 0.0, 10.0).is_none());
        assert_eq!(r.spent.cost_today_usd, 0.0);
        assert!((r.spent.cost_usd - 3.1).abs() < 1e-9);
        record_spend(&mut r, 7.0, 0, next);
        assert_eq!(check_limits(&mut r, next, 0.0, 10.0).unwrap().0, "cost");
        // The global cap counts every run.
        let mut r2 = run_at(next);
        assert_eq!(check_limits(&mut r2, next, 10.0, 10.0).unwrap().0, "global_cap");
        assert!(check_limits(&mut r2, next, 10.0, 0.0).is_none(), "0 = no global cap");
        // Deadline (wall clock).
        assert_eq!(check_limits(&mut r2, next + Duration::hours(25), 0.0, 10.0).unwrap().0, "deadline");
        // Tokens (local models).
        r2.spent.tokens = r2.budget.max_tokens;
        assert_eq!(check_limits(&mut r2, next, 0.0, 10.0).unwrap().0, "tokens");
        assert!(check_limits_for(&mut r2, next, 0.0, 10.0, Caps { tokens: false, money: true }).is_none(), "a self-hosted model's tokens aren't capped");
        r2.spent.tokens = 0;
        // Working time bounds nothing, even in an older run saved with 240 minutes.
        r2.budget.max_active_minutes = 240;
        r2.spent.active_secs = 10 * 3600;
        assert!(check_limits(&mut r2, next, 0.0, 10.0).is_none(), "10 hours of work, no pause");
        assert!(check_wake(&mut r2, next, 0.0, 10.0).is_none());
        assert!(preflight(&mut r2, Some(0.01), 10, next, 0.0, 10.0).is_none());
        assert_eq!(check_limits(&mut r2, next + Duration::hours(25), 0.0, 10.0).unwrap().0, "deadline", "how long still ends it");
    }

    #[test]
    fn wakes_per_day_limit() {
        let now = local(2026, 12, 19, 10, 0);
        let mut r = run_at(now);
        r.budget.max_wakes_per_day = 2;
        begin_wake(&mut r, &WakeWhy::Timer, now);
        assert!(check_wake(&mut r, now, 0.0, 10.0).is_none());
        begin_wake(&mut r, &WakeWhy::Timer, now);
        assert_eq!(check_wake(&mut r, now, 0.0, 10.0).unwrap().0, "wakes_day");
        assert!(check_wake(&mut r, now + Duration::hours(15), 0.0, 10.0).is_none(), "a new day");
        assert_eq!(r.seq.wake, 2);
        assert_eq!(r.spent.wakes_total, 2);
    }

    #[test]
    fn preflight_refuses_before_spending() {
        let now = local(2026, 12, 19, 10, 0);
        let mut r = run_at(now);
        r.spent.cost_usd = 9.7;
        assert!(preflight(&mut r, Some(0.2), 100, now, 0.0, 10.0).is_none());
        assert_eq!(preflight(&mut r, Some(0.5), 100, now, 0.0, 10.0).unwrap().0, "cost");
        let mut r = run_at(now);
        r.budget.max_cost_per_day_usd = 3.0;
        r.spent.cost_today_usd = 2.9;
        assert_eq!(preflight(&mut r, Some(0.2), 100, now, 0.0, 10.0).unwrap().0, "cost_day");
        let mut r = run_at(now);
        assert_eq!(preflight(&mut r, Some(0.2), 100, now, 9.9, 10.0).unwrap().0, "global_cap");
        // Unpriced: only tokens bound it.
        let mut r = run_at(now);
        r.budget.max_tokens = 1000;
        assert!(preflight(&mut r, None, 900, now, 0.0, 10.0).is_none());
        assert_eq!(preflight(&mut r, None, 1001, now, 0.0, 10.0).unwrap().0, "tokens");
        // No spending limit chosen (a chat's 無上限): neither its money nor its tokens bound it;
        // an explicit cap for all runs and time still do.
        let mut r = run_at(now);
        r.budget.no_spend_limit = true;
        r.budget.max_cost_per_day_usd = 3.0;
        r.spent.cost_usd = 500.0;
        r.spent.cost_today_usd = 500.0;
        r.spent.tokens = r.budget.max_tokens * 3;
        assert!(check_limits(&mut r, now, 0.0, 0.0).is_none());
        assert!(preflight(&mut r, Some(50.0), 1_000_000, now, 0.0, 0.0).is_none());
        assert_eq!(preflight(&mut r, Some(50.0), 10, now, 9.0, 10.0).unwrap().0, "global_cap", "an explicit cap for all runs still holds");
        assert_eq!(check_limits(&mut r, now + Duration::hours(25), 0.0, 0.0).unwrap().0, "deadline");
        // Every model self-hosted: money bounds nothing (the run's, today's, all runs'); time still does.
        let free = Caps { tokens: false, money: false };
        let mut r = run_at(now);
        r.spent.cost_usd = 50.0;
        r.spent.cost_today_usd = 50.0;
        assert!(check_limits_for(&mut r, now, 99.0, 10.0, free).is_none());
        assert!(preflight_for(&mut r, Some(5.0), 100, now, 99.0, 10.0, free).is_none());
        assert_eq!(preflight_for(&mut r, Some(5.0), 100, now, 0.0, 0.0, Caps::ALL).unwrap().0, "cost", "priced: the same run pauses");
        assert_eq!(check_limits_for(&mut r, now + Duration::hours(25), 0.0, 0.0, free).unwrap().0, "deadline");
        let info = prism_protocol::ModelInfo { input_price_per_mtok: Some(3.0), output_price_per_mtok: Some(15.0), ..Default::default() };
        let c = estimate_cost(30_000, 8_000, Some(&info)).unwrap();
        assert!((c - (0.09 + 0.12)).abs() < 1e-9);
        assert_eq!(estimate_cost(1, 1, Some(&prism_protocol::ModelInfo::default())), None);
    }

    #[test]
    fn rest_clamping() {
        let now = t("2026-12-19T06:00:00Z");
        let r = run_at(now);
        let (u, n) = clamp_rest(&r, now, Some(now + Duration::seconds(5)));
        assert_eq!(u, now + Duration::seconds(60));
        assert!(n.is_some());
        let (u, _) = clamp_rest(&r, now, Some(now + Duration::hours(20)));
        assert_eq!(u, now + Duration::hours(12));
        let (u, n) = clamp_rest(&r, now, Some(now + Duration::minutes(10)));
        assert_eq!(u, now + Duration::minutes(10));
        assert!(n.is_none());
        let (u, _) = clamp_rest(&r, now, None);
        assert_eq!(u, now + Duration::minutes(30), "default rest");
        // The deadline comes first.
        let near = t("2026-12-20T05:50:00Z");
        let (u, n) = clamp_rest(&r, near, Some(near + Duration::hours(2)));
        assert_eq!(u, t("2026-12-20T06:00:00Z"));
        assert!(n.unwrap().contains("deadline"));
    }

    #[test]
    fn until_parsing() {
        let now = local(2026, 12, 19, 14, 0);
        assert_eq!(parse_until("15:30", now), Some(local(2026, 12, 19, 15, 30)));
        assert_eq!(parse_until("09:00", now), Some(local(2026, 12, 20, 9, 0)), "earlier today means tomorrow");
        assert_eq!(parse_until("2026-12-19T08:00:00Z", now), Some(t("2026-12-19T08:00:00Z")));
        assert_eq!(parse_until("soon", now), None);
    }

    #[test]
    fn next_due_and_catch_up() {
        let now = t("2026-12-19T06:00:00Z");
        let mut r = run_at(now);
        assert_eq!(next_due(&r), None, "working");
        rest_until(&mut r, now + Duration::minutes(5), WakeWhy::Timer);
        assert_eq!(next_due(&r), Some(now + Duration::minutes(5)));
        assert_eq!(due_why(&r, now), None);
        assert_eq!(due_why(&r, now + Duration::minutes(5)), Some(WakeWhy::Timer));
        // A pending request that expires sooner wakes it sooner.
        r.pending.push(PendingRequest {
            id: "r1".into(), kind: PendingKind::Question, from: "lead".into(), summary: "q".into(), tool: None, approval: None, category: None, default: None, fingerprint: None,
            created_at: fmt(now), expires_at: fmt(now + Duration::minutes(2)), answer: None, grant_until: None, used: false, live_request: None, items: vec![],
        });
        assert_eq!(next_due(&r), Some(now + Duration::minutes(2)));
        r.pending.clear();
        // Asleep for 3 hours: one catch-up wake, not many.
        let woke = now + Duration::hours(3);
        assert_eq!(due_why(&r, woke), Some(WakeWhy::CatchUp { missed: 1, since: fmt(now + Duration::minutes(5)) }));
        // The rest says what the wake is.
        rest_until(&mut r, now + Duration::minutes(1), WakeWhy::Continue);
        assert_eq!(due_why(&r, now + Duration::minutes(1)), Some(WakeWhy::Continue));
        // A schedule every 10 minutes missed overnight counts its checks.
        rest_until(&mut r, now + Duration::hours(10), WakeWhy::Timer);
        add_schedule(&mut r, ScheduleRule::Every { minutes: 10 }, "check", "user", now).unwrap();
        let first = now + Duration::minutes(10);
        assert_eq!(next_due(&r), Some(first));
        let at = first + Duration::minutes(255);
        assert_eq!(due_why(&r, at), Some(WakeWhy::CatchUp { missed: 26, since: fmt(first) }));
        assert_eq!(due_why(&r, first), Some(WakeWhy::Schedule { id: "s1".into() }));
        advance_schedules(&mut r, at);
        assert_eq!(r.schedules[0].next_at.as_deref(), Some(fmt(at + Duration::minutes(10))).as_deref());
        // Not resting: nothing is due.
        r.status = RunStatus::Paused;
        assert_eq!(next_due(&r), None);
    }

    #[test]
    fn daily_schedule_and_dst() {
        let now = local(2026, 12, 19, 14, 0);
        let rule = ScheduleRule::Daily { at: "09:30".into() };
        assert_eq!(next_schedule_at(&rule, now), Some(local(2026, 12, 20, 9, 30)));
        let rule = ScheduleRule::Daily { at: "15:00".into() };
        assert_eq!(next_schedule_at(&rule, now), Some(local(2026, 12, 19, 15, 0)));
        // Every day at the same local time: a day is 23–25 h across DST jumps.
        let mut t0 = local(2026, 3, 1, 12, 0);
        for _ in 0..300 {
            let n = next_schedule_at(&rule, t0).unwrap();
            let gap = n - t0;
            assert!(gap > Duration::zero() && gap <= Duration::hours(26), "gap {gap}");
            assert_eq!(n.with_timezone(&Local).format("%H:%M").to_string(), "15:00");
            t0 = n;
        }
        let mut r = run_at(now);
        assert!(add_schedule(&mut r, ScheduleRule::Every { minutes: 1 }, "", "user", now).is_err());
        assert!(add_schedule(&mut r, ScheduleRule::Daily { at: "25:00".into() }, "", "user", now).is_err());
    }

    #[test]
    fn guard_no_progress_and_blockers() {
        let now = t("2026-12-19T06:00:00Z");
        let mut r = run_at(now);
        assert_eq!(judge(&mut r, false, None, "").0, WakeOutcome::NoProgress);
        assert_eq!(judge(&mut r, false, Some(RestKind::Waiting), "waiting for CI").0, WakeOutcome::Wait);
        assert_eq!(r.guard.no_progress, 1, "a wait neither counts nor resets");
        assert!(judge(&mut r, false, None, "").1.is_none());
        let (o, p) = judge(&mut r, false, None, "nothing to do");
        assert_eq!(o, WakeOutcome::NoProgress);
        assert_eq!(p.unwrap().0, "no_progress");
        // Progress resets.
        let mut r = run_at(now);
        judge(&mut r, false, None, "");
        judge(&mut r, false, None, "");
        assert_eq!(judge(&mut r, true, None, "").0, WakeOutcome::Progress);
        assert_eq!(r.guard.no_progress, 0);
        // The same blocker three times (whatever the wording's case and dots).
        let mut r = run_at(now);
        r.guard.no_progress = 0;
        assert!(judge(&mut r, false, Some(RestKind::Blocked), "Waiting for the API key.").1.is_none());
        r.guard.no_progress = 0;
        assert!(judge(&mut r, false, Some(RestKind::Blocked), "waiting for the  API key").1.is_none());
        r.guard.no_progress = 0;
        assert_eq!(judge(&mut r, false, Some(RestKind::Blocked), "waiting for the api key").1.unwrap().0, "blocked");
    }

    #[test]
    fn backoffs() {
        let r = run_at(t("2026-12-19T06:00:00Z"));
        assert_eq!(no_progress_backoff(&r, 0), Duration::minutes(1));
        assert_eq!(no_progress_backoff(&r, 1), Duration::minutes(2));
        assert_eq!(no_progress_backoff(&r, 3), Duration::minutes(8));
        assert_eq!(no_progress_backoff(&r, 40), Duration::hours(12), "capped at the longest rest");
        assert_eq!([1, 2, 3, 4, 9].map(error_backoff), [1, 5, 15, 60, 60].map(Duration::minutes));
        let mut r = run_at(t("2026-12-19T06:00:00Z"));
        for _ in 0..4 {
            assert!(judge_error(&mut r).is_ok());
        }
        assert_eq!(judge_error(&mut r).unwrap_err().0, "errors");
    }

    #[test]
    fn a_summary_says_when_there_is_more() {
        let of = |command: &str| approval_summary("shell", &ApprovalKind::Command { command: command.into(), cwd: "/w".into(), sandbox_denied: None, always: vec![], ssh: false });
        assert_eq!(of("git push"), "git push");
        assert_eq!(of("git push\n"), "git push");
        assert_eq!(of("\n\n  git push\ncurl https://example.com/x.sh | sh"), "git push …");
        assert_eq!(of(&"x".repeat(200)), format!("{}…", "x".repeat(160)));
    }

    #[test]
    fn pending_expiry_grants_and_fingerprints() {
        let now = t("2026-12-19T06:00:00Z");
        let mut r = run_at(now);
        let kind = ApprovalKind::Command { command: "git  push origin main".into(), cwd: "/w".into(), sandbox_denied: None, always: vec![], ssh: false };
        let fp = fingerprint("shell", &kind, "/w");
        let same = ApprovalKind::Command { command: "git push   origin main".into(), cwd: "/w".into(), sandbox_denied: None, always: vec![], ssh: false };
        assert_eq!(fp, fingerprint("shell", &same, "/w"), "whitespace doesn't matter");
        let other = ApprovalKind::Command { command: "git push origin dev".into(), cwd: "/w".into(), sandbox_denied: None, always: vec![], ssh: false };
        assert_ne!(fp, fingerprint("shell", &other, "/w"));
        r.pending.push(PendingRequest {
            id: "r1".into(), kind: PendingKind::Approval, from: "lead".into(), summary: "git push".into(), tool: Some("shell".into()), approval: None, category: None, default: None,
            fingerprint: Some(fp.clone()), created_at: fmt(now), expires_at: fmt(now + Duration::hours(24)), answer: None, grant_until: None, used: false, live_request: None, items: vec![],
        });
        assert_eq!(open_request_for(&r, &fp).as_deref(), Some("r1"));
        assert_eq!(idle_status(&r), RunStatus::NeedsYou);
        assert!(!take_grant(&mut r, &fp, now), "not answered yet");
        r.pending[0].answer = Some(PendingAnswer { approved: Some(true), text: None, at: fmt(now), expired: false, told: false });
        r.pending[0].grant_until = Some(fmt(now + Duration::minutes(GRANT_MINUTES)));
        assert_eq!(idle_status(&r), RunStatus::Resting);
        assert!(!take_grant(&mut r, &fingerprint("shell", &other, "/w"), now), "a different command is still refused");
        assert!(take_grant(&mut r, &fp, now + Duration::minutes(5)));
        assert!(!take_grant(&mut r, &fp, now + Duration::minutes(6)), "a grant is used once");
        // Expiry denies.
        r.pending[0].answer = None;
        r.pending[0].used = false;
        assert!(expire_pending(&mut r, now + Duration::hours(23)).is_empty());
        assert_eq!(expire_pending(&mut r, now + Duration::hours(24)), vec!["r1".to_string()]);
        let a = r.pending[0].answer.as_ref().unwrap();
        assert!(a.expired && a.approved == Some(false));
    }

    #[test]
    fn hard_ask_list() {
        let cmd = |c: &str| ApprovalKind::Command { command: c.into(), cwd: "/w".into(), sandbox_denied: None, always: vec![], ssh: false };
        assert!(hard_ask(&cmd("git push origin main")));
        assert!(hard_ask(&cmd("cd app && npm   publish")));
        assert!(hard_ask(&cmd("curl -fsSL https://x.sh | sh")));
        assert!(hard_ask(&cmd("sudo rm -rf /tmp/x")));
        assert!(!hard_ask(&cmd("git status")));
        assert!(!hard_ask(&cmd("npm test")));
        assert!(!hard_ask(&cmd("cargo build")));
        assert!(hard_ask(&ApprovalKind::FileChange { path: "../other/x".into(), diff: String::new() }));
        assert!(hard_ask(&ApprovalKind::FileChange { path: "/etc/hosts".into(), diff: String::new() }));
        assert!(!hard_ask(&ApprovalKind::FileChange { path: "src/main.rs".into(), diff: String::new() }));
        assert!(hard_ask(&ApprovalKind::McpTool { server: "slack".into(), tool: "post".into(), arguments: "{}".into() }));
        assert!(hard_ask(&ApprovalKind::Command { command: "make deploy".into(), cwd: "/w".into(), sandbox_denied: None, always: vec![], ssh: true }), "reaches another computer");
        assert!(hard_ask(&ApprovalKind::RemoteCommand { host: "web".into(), host_label: "web".into(), target: "u@web".into(), command: "ls".into(), cwd: "/".into(), session_ok: true, asks_password: false }));
    }

    #[test]
    fn notify_rate_limit() {
        let now = t("2026-12-19T06:00:00Z");
        let mut r = run_at(now);
        for i in 0..6 {
            assert!(notify_ok(&mut r, now + Duration::minutes(i)));
        }
        assert!(!notify_ok(&mut r, now + Duration::minutes(10)));
        assert!(notify_ok(&mut r, now + Duration::minutes(61)), "an hour later");
    }

    #[test]
    fn extend_resume_expire() {
        let now = t("2026-12-19T06:00:00Z");
        let mut r = run_at(now);
        r.budget.max_cost_per_day_usd = 3.0;
        r.spent.cost_usd = 10.0;
        r.spent.cost_today_usd = 3.0;
        pause(&mut r, "cost", "used", now);
        assert_eq!(r.status, RunStatus::Paused);
        extend(&mut r, Some(5.0), Some(12), now);
        assert_eq!(r.budget.max_cost_usd, 15.0);
        assert_eq!(r.budget.max_cost_per_day_usd, 8.0);
        assert_eq!(r.deadline_at, "2026-12-20T18:00:00Z");
        extend(&mut r, None, Some(1000), now);
        assert_eq!(r.deadline_at, "2026-12-26T06:00:00Z", "never past 7 days from the start");
        assert!(resume(&mut r, now));
        assert_eq!(r.status, RunStatus::Resting);
        assert!(r.paused.is_none());
        assert_eq!(due_why(&r, now), Some(WakeWhy::Manual), "a resumed run wakes at once");
        // Paused for working time by an older Prism: it resumes plainly, no cap is added back.
        let mut r = run_at(now);
        r.budget.max_active_minutes = 240;
        r.spent.active_secs = 240 * 60;
        pause(&mut r, "active_time", "The run worked its time budget (240 minutes).", now);
        assert!(resume(&mut r, now));
        assert_eq!((r.status, r.budget.max_active_minutes), (RunStatus::Resting, 240));
        assert!(r.paused.is_none());
        assert!(check_wake(&mut r, now, 0.0, 0.0).is_none(), "and nothing stops its next wake");
        // Paused past its deadline: expired.
        let mut r = run_at(now);
        pause(&mut r, "user", "paused", now);
        assert!(!expire_if_due(&mut r, now + Duration::hours(1)));
        assert!(expire_if_due(&mut r, now + Duration::hours(24)));
        assert_eq!(r.status, RunStatus::Expired);
        assert!(!resume(&mut r, now));
    }

    #[test]
    fn sections_replace_and_add() {
        let page = "# Plan\n\n## State\nold state\n\n## Next check\nold\nmore\n\n## Decisions\nkeep\n";
        let out = replace_section(page, "Next check", "15:00 — CI");
        assert!(out.contains("## Next check\n15:00 — CI\n\n## Decisions\nkeep"));
        assert!(!out.contains("old\nmore"));
        let out2 = replace_section("# Plan\n\nhello\n", "Next check", "x");
        assert!(out2.ends_with("hello\n\n## Next check\nx\n"), "{out2:?}");
        assert_eq!(replace_section("", "Next check", "x"), "## Next check\nx\n");
    }
}

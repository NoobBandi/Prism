//! Keep working (持續工作): a conversation (a group's room, or a chat with one
//! agent) that goes on working toward a standing order for hours or days. The
//! agent (a group's lead) works in **wakes** (bounded bursts of its normal turn
//! loop) and **rests** between them; a rest is saved with the conversation, so
//! a closed window, a sleeping Mac or a restart doesn't lose it. Budgets, a
//! deadline and a no-progress guard bound a run. A group's run lives in
//! [`crate::GroupThread::persistent`], a chat's in
//! [`crate::ThreadRecord::persistent`]; the engine's `persistent` module holds
//! the rules and the scheduler.

use serde::{Deserialize, Serialize};

use crate::group::AskCategory;

/// The first characters of a synthetic wake message (`[Wake w3] …`): a
/// user-role message the engine writes, not something the person said.
pub const WAKE_PREFIX: &str = "[Wake ";

/// Whether a user message text is a wake packet (not the person's words).
pub fn is_wake_text(text: &str) -> bool {
    text.starts_with(WAKE_PREFIX)
}

/// Where a run stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    /// A wake is running (the lead or its members are at work).
    #[default]
    Working,
    /// Waiting for a time, a background process, the person or an answer.
    Resting,
    /// Resting with questions or approvals that wait for the person.
    NeedsYou,
    /// Stopped by a limit or by the person; resume goes on.
    Paused,
    /// The lead called `finish`.
    Done,
    /// The person ended it.
    Stopped,
    /// The deadline passed while it was paused.
    Expired,
}

impl RunStatus {
    /// Still going (working, resting or waiting for the person).
    pub fn active(self) -> bool {
        matches!(self, RunStatus::Working | RunStatus::Resting | RunStatus::NeedsYou)
    }
    /// Over for good.
    pub fn ended(self) -> bool {
        matches!(self, RunStatus::Done | RunStatus::Stopped | RunStatus::Expired)
    }
}

/// Hard limits of one run. Money limits bound priced models; `max_tokens`
/// bounds models without prices that aren't self-hosted; the deadline (how
/// long, at most 7 days) and wakes per day bound every run. `no_spend_limit`
/// lifts the money and token ones.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PersistentBudget {
    pub max_cost_usd: f64,
    /// 0: no per-day cap (the default: config.toml's `[persistent]
    /// max_cost_per_day_usd` sets one for every run).
    pub max_cost_per_day_usd: f64,
    pub max_tokens: u64,
    /// Unused: working time no longer bounds a run (the deadline is its only
    /// time limit). Still read so older records load; no longer written.
    #[serde(skip_serializing)]
    pub max_active_minutes: u32,
    pub max_wakes_per_day: u32,
    /// Shortest rest (anti-spin floor).
    pub min_rest_secs: u32,
    /// Longest single rest.
    pub max_rest_secs: u32,
    /// From the start; renewable up to [`PersistentBudget::MAX_DEADLINE_HOURS`].
    pub deadline_hours: u32,
    /// The person chose no spending limit (a chat's 無上限): neither money
    /// (`max_cost_usd`, `max_cost_per_day_usd`) nor `max_tokens` bounds the run;
    /// its deadline, wakes per day, the stuck guard, Pause all and an explicit
    /// cap for all runs still do. Only an explicit choice sets it:
    /// a record without it (every earlier run) keeps its caps.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_spend_limit: bool,
}

impl PersistentBudget {
    pub const MAX_DEADLINE_HOURS: u32 = 7 * 24;
}

impl Default for PersistentBudget {
    fn default() -> Self {
        Self {
            max_cost_usd: 10.0,
            max_cost_per_day_usd: 0.0,
            max_tokens: 20_000_000,
            max_active_minutes: 240,
            max_wakes_per_day: 96,
            min_rest_secs: 60,
            max_rest_secs: 12 * 3600,
            deadline_hours: 24,
            no_spend_limit: false,
        }
    }
}

/// What a run has used so far.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct PersistentSpend {
    pub cost_usd: f64,
    pub tokens: u64,
    pub active_secs: u64,
    /// The local day `cost_today_usd` and `wakes_today` count (YYYY-MM-DD).
    pub day: String,
    pub cost_today_usd: f64,
    pub wakes_today: u32,
    pub wakes_total: u32,
}

/// Why a wake starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WakeWhy {
    /// The standing order itself.
    Start,
    /// The rest's time came.
    Timer,
    /// A schedule's time came.
    Schedule { id: String },
    /// A watched background process ended or printed what was watched for.
    Watch { job: String, detail: String },
    /// The person wrote in the room.
    Person,
    /// The person answered a pending request.
    Answer { request: String },
    /// The last wake ended without `rest` or `finish`.
    Continue,
    /// Prism was asleep or closed past the due time; the missed checks are one wake.
    CatchUp {
        missed: u32,
        /// When the first missed check was due (RFC 3339).
        since: String,
    },
    /// The person pressed "Wake now".
    Manual,
    /// Prism stopped during a wake (quit or crash).
    Restarted,
}

impl WakeWhy {
    /// Short stable code (UI, logs).
    pub fn code(&self) -> &'static str {
        match self {
            WakeWhy::Start => "start",
            WakeWhy::Timer => "timer",
            WakeWhy::Schedule { .. } => "schedule",
            WakeWhy::Watch { .. } => "watch",
            WakeWhy::Person => "person",
            WakeWhy::Answer { .. } => "answer",
            WakeWhy::Continue => "continue",
            WakeWhy::CatchUp { .. } => "catch_up",
            WakeWhy::Manual => "manual",
            WakeWhy::Restarted => "restarted",
        }
    }
}

/// How a wake went (the no-progress guard's verdict).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WakeOutcome {
    /// Files changed, the plan moved, work was handed back, a post, a finish.
    Progress,
    /// A deliberate wait (on a process, or a check the order asks for).
    Wait,
    #[default]
    NoProgress,
    Error,
    Interrupted,
}

/// One wake, for the room's rows and the guard.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WakeLog {
    /// `w1`, `w2` … (the wake message names it).
    pub id: String,
    /// RFC 3339.
    pub at: String,
    pub why: WakeWhy,
    #[serde(default)]
    pub steps: u32,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub secs: u32,
    #[serde(default)]
    pub outcome: WakeOutcome,
    /// `post` calls in this wake.
    #[serde(default)]
    pub posts: u32,
    /// Files changed in this wake (by the lead and its members).
    #[serde(default)]
    pub files: u32,
    /// How it ended, in a few words ("resting until 15:00", "paused: budget").
    #[serde(default)]
    pub note: String,
}

/// A saved rest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Rest {
    pub since: String,
    /// None: only a watch, the person or an answer ends it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    #[serde(default)]
    pub reason: String,
    /// What the lead will do when it wakes.
    #[serde(default)]
    pub next_check: String,
    /// Background processes (`bg1`) whose end, or matching output, ends the rest.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub watch_jobs: Vec<String>,
    /// A regular expression over the watched processes' new output lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_pattern: Option<String>,
    /// How the next wake is named when the time comes (timer, continue).
    #[serde(default = "timer")]
    pub then: WakeWhy,
}

fn timer() -> WakeWhy {
    WakeWhy::Timer
}

/// The no-progress guard's counters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ProgressGuard {
    /// Wakes in a row without progress.
    pub no_progress: u32,
    /// The last blocker the lead named (normalized), and how often in a row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker: Option<String>,
    pub blocker_repeats: u32,
    /// Failed wakes in a row.
    pub errors: u32,
}

/// Why a run paused. `reason`: `user` | `cost` | `cost_day` | `tokens` |
/// `active_time` (older runs only: working time no longer pauses a run) |
/// `wakes_day` | `deadline` | `no_progress` | `blocked` |
/// `errors` | `killed` | `global_cap` | `battery` | `provider`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PersistentPause {
    pub reason: String,
    pub message: String,
    #[serde(default)]
    pub at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingKind {
    Approval,
    Question,
}

/// The person's answer to a pending request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingAnswer {
    /// Approvals: allowed or not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved: Option<bool>,
    /// Questions: the answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub at: String,
    /// Nobody answered in time (treated as a denial).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub expired: bool,
    /// The run has been told (in a wake packet).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub told: bool,
}

/// A question or approval that outlives the wake that raised it: the run
/// goes on with other work (or rests), and an answer wakes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingRequest {
    /// `r1`, `r2` …
    pub id: String,
    pub kind: PendingKind,
    /// Member id of who asked.
    pub from: String,
    /// The command, file or question in one line.
    pub summary: String,
    /// Approvals: the tool.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// Approvals: what exactly would run (for the card).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<crate::events::ApprovalKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<AskCategory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    /// Questions: the decisions to pick from (a structured question).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<crate::group::AskItem>,
    /// Approvals: hash of (tool, normalized arguments, folder). An approval
    /// grants one run of exactly this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    pub created_at: String,
    pub expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<PendingAnswer>,
    /// Approved: the grant can be used until then (once).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_until: Option<String>,
    /// The grant was used.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub used: bool,
    /// The live approval/question request this came from (its card goes away).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_request: Option<String>,
}

impl PendingRequest {
    pub fn open(&self) -> bool {
        self.answer.is_none()
    }
}

/// A repeating wake the lead or the person set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Schedule {
    /// `s1`, `s2` …
    pub id: String,
    pub rule: ScheduleRule,
    /// What to do on that wake.
    #[serde(default)]
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_at: Option<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// `user` or the lead's member id.
    #[serde(default)]
    pub by: String,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleRule {
    Every { minutes: u32 },
    /// Local time `HH:MM`, every day.
    Daily { at: String },
}

/// How a run ended with `finish`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunFinish {
    pub summary: String,
    #[serde(default)]
    pub evidence: String,
    pub at: String,
    /// What Prism verified before it let the run finish (None: a run from
    /// before verification).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<Verification>,
}

// ── Verification ────────────────────────────────────────────────────────────
// Early in a run the agent says how completion will be verified (`set_checks`):
// concrete checks Prism itself runs when the agent calls `finish`, then an
// independent review. Failures come back to the agent as repair work and are
// remembered on the run, so it doesn't repeat itself.

/// What a check verifies and how.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CheckKind {
    /// A shell command that must exit 0 (in the run's folder), its output
    /// optionally matching `expect` (a regular expression).
    Command {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_secs: Option<u32>,
    },
    /// GET `url`: the response has `status` (200 when left out), its text
    /// optionally matching `expect`.
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect: Option<String>,
    },
    /// `path` exists (in the run's folder), its text optionally matching `expect`.
    File {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect: Option<String>,
    },
    /// What can't be checked mechanically: only the review judges it.
    Judgement,
}

impl CheckKind {
    /// Prism runs it (everything but a judgement).
    pub fn mechanical(&self) -> bool {
        !matches!(self, CheckKind::Judgement)
    }
}

/// One check of a run, with its latest result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunCheck {
    /// `c1`, `c2` …
    pub id: String,
    /// What it shows, in a few words (shown to the person).
    pub name: String,
    #[serde(flatten)]
    pub kind: CheckKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last: Option<CheckResult>,
}

/// How a check went when Prism last ran it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckResult {
    pub passed: bool,
    pub at: String,
    /// In a few words: `exit 0`, `exit 101`, `HTTP 503`, `missing`, `no match`,
    /// `timed out`, `waiting for your approval (r2)` …
    #[serde(default)]
    pub detail: String,
    /// The tail of its output (a command's, a page's start), capped.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub output: String,
    /// It waits for the person's approval (not a failure of the work).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
}

/// The checks as they were set or changed (the first set, then each change
/// with its reason), kept so a weakened check shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckRevision {
    /// 1 for the first set.
    pub rev: u32,
    pub at: String,
    /// Why they changed (empty for the first set).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason: String,
    /// The checks of this revision (without results).
    pub checks: Vec<RunCheck>,
}

/// Where a verification attempt failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptStage {
    Checks,
    Review,
}

/// A finish that didn't pass, remembered so the agent doesn't repeat itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VerifyAttempt {
    /// 1, 2 … over the run.
    pub n: u32,
    pub at: String,
    pub stage: AttemptStage,
    /// What failed, in a line or two (which check and how; the review's issues).
    pub failed: String,
    /// The failing check and its first error lines, normalized: the same
    /// failure again has the same signature.
    #[serde(default)]
    pub signature: String,
    /// The agent's one line of what it tried before this verification.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub approach: String,
}

/// One round of the independent review.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReviewRound {
    /// 1, 2, 3.
    pub n: u32,
    pub at: String,
    pub passed: bool,
    /// Concrete issues (empty when it passed).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<String>,
    /// Who reviewed (a group's review member, or `reviewer`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub by: String,
    /// It couldn't be done (the reviewer failed): why.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
}

/// Where verification stands, for the run's row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum VerifyState {
    /// Prism is running the checks.
    Checking,
    /// The checks failed: the agent repairs (`attempt`: the how-manyth).
    Repairing { attempt: u32 },
    /// The independent review is running.
    Reviewing,
    /// The review found `issues`: the agent fixes them.
    Fixing { issues: u32 },
    /// Checks and review passed (or the review's last issues are listed).
    Verified,
}

/// What Prism verified before a run finished.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Verification {
    /// The checks with their final results.
    pub checks: Vec<RunCheck>,
    /// The review passed (false: it didn't, or wasn't done; see `unresolved`).
    pub reviewed: bool,
    /// Issues the review still had when the run finished (after its last
    /// round, or near the deadline), listed as unresolved.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unresolved: Vec<String>,
    /// Finishes it took that didn't pass (checks or review).
    pub repairs: u32,
    /// Review rounds done.
    pub rounds: u32,
    /// Why there was no review (the deadline was near, the reviewer failed).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// A run that keeps failing the same way: what Prism posted before it paused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunBlocker {
    pub at: String,
    /// The summary posted to the person: what it tries, what was tried, where it fails.
    pub text: String,
    pub signature: String,
}

/// One Keep-working episode of a conversation (a group's room or a chat).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct PersistentRun {
    pub id: String,
    pub status: RunStatus,
    /// The standing order, verbatim.
    pub order: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_when: Option<String>,
    pub started_at: String,
    /// Wall clock (includes sleep).
    pub deadline_at: String,
    #[serde(default)]
    pub budget: PersistentBudget,
    #[serde(default)]
    pub spent: PersistentSpend,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rest: Option<Rest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending: Vec<PendingRequest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub schedules: Vec<Schedule>,
    /// Newest last, at most [`PersistentRun::MAX_WAKES`].
    #[serde(default)]
    pub wakes: Vec<WakeLog>,
    #[serde(default)]
    pub guard: ProgressGuard,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<PersistentPause>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished: Option<RunFinish>,
    /// When the current wake started (RFC 3339; None while not working).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_since: Option<String>,
    /// Why the current wake started (None while not working).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waking: Option<WakeWhy>,
    /// Counters for ids.
    #[serde(default)]
    pub seq: RunSeq,
    /// Times of the latest notifications (rate limit).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notified: Vec<String>,
    /// The lead or a member runs on a model without prices (a local one):
    /// the battery policy and the token cap apply.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub local: bool,
    /// A chat's run: the agent's own notes of where things stand (given with
    /// `rest`), its memory across rests and context resets together with its
    /// plan. A group's run keeps that in the shared plan instead.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// How completion is verified: the checks the agent set (Prism runs the
    /// mechanical ones at `finish`), read-only to the person.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<RunCheck>,
    /// Every set and change of the checks, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub check_revisions: Vec<CheckRevision>,
    /// Finishes that didn't pass verification, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attempts: Vec<VerifyAttempt>,
    /// Review rounds, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reviews: Vec<ReviewRound>,
    /// Where verification stands (None: not started yet).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify: Option<VerifyState>,
    /// What the agent last said it tried after a failure (from `rest`), for
    /// the next attempt that fails.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub approach: String,
    /// Where the run's changes are measured from (for the review's diff): the
    /// workspace checkpoint taken as it started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_checkpoint: Option<String>,
    /// Posted when the same failure came back too often (the run paused).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocker: Option<RunBlocker>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RunSeq {
    pub wake: u32,
    pub request: u32,
    pub schedule: u32,
}

impl PersistentRun {
    pub const MAX_WAKES: usize = 200;
    /// Wakes carried in events (the record keeps more).
    pub const EVENT_WAKES: usize = 60;

    /// Open requests waiting for the person.
    pub fn open_pending(&self) -> impl Iterator<Item = &PendingRequest> {
        self.pending.iter().filter(|p| p.open())
    }

    /// A copy for an event: the newest wakes only.
    pub fn for_event(&self) -> PersistentRun {
        let mut r = self.clone();
        if r.wakes.len() > Self::EVENT_WAKES {
            r.wakes.drain(..r.wakes.len() - Self::EVENT_WAKES);
        }
        r
    }
}

/// A finished run, kept short in [`crate::GroupThread::past_runs`] (a chat's in
/// [`crate::ThreadRecord::past_runs`]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunSummary {
    pub id: String,
    pub order: String,
    pub status: RunStatus,
    pub started_at: String,
    pub ended_at: String,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub wakes: u32,
}

/// A group's Keep-working settings (in the group's definition).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PersistentDefaults {
    /// Every message in the room starts Keep working (the ∞ toggle is on by default).
    pub always_on: bool,
    pub max_cost_usd: f64,
    /// Ignored: a run's per-day cap comes from config.toml only. Still read,
    /// so groups saved with one load; no longer written.
    #[serde(skip_serializing)]
    pub max_cost_per_day_usd: f64,
    pub deadline_hours: u32,
}

impl Default for PersistentDefaults {
    fn default() -> Self {
        let b = PersistentBudget::default();
        Self { always_on: false, max_cost_usd: b.max_cost_usd, max_cost_per_day_usd: b.max_cost_per_day_usd, deadline_hours: b.deadline_hours }
    }
}

impl PersistentDefaults {
    /// The budget a new run starts with (no per-day cap: config.toml's, if
    /// any, is set by the engine).
    pub fn budget(&self) -> PersistentBudget {
        let mut b = PersistentBudget::default();
        if self.max_cost_usd > 0.0 {
            b.max_cost_usd = self.max_cost_usd;
        }
        if self.deadline_hours > 0 {
            b.deadline_hours = self.deadline_hours.min(PersistentBudget::MAX_DEADLINE_HOURS);
        }
        b
    }
}

/// Limits the person chose for one run as it starts (a chat's chip popover).
/// Each amount left out, zero, negative or not a number keeps the
/// conversation's default (a chat's `[persistent]` keys, a group's own
/// settings): never "no limit". No limit is only ever the explicit
/// `no_spend_limit: true` (a chat's 無上限), which lifts the run's money and
/// token budgets ([`PersistentBudget::no_spend_limit`]) and makes
/// `max_cost_usd` moot. A group's run ignores it (groups don't offer it).
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RunLimits {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_cost_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_cost_per_day_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deadline_hours: Option<u32>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_spend_limit: bool,
}

impl RunLimits {
    /// `base` with these limits over it (the deadline at most
    /// [`PersistentBudget::MAX_DEADLINE_HOURS`]).
    pub fn over(&self, base: PersistentBudget) -> PersistentBudget {
        let money = |v: Option<f64>| v.filter(|c| c.is_finite() && *c > 0.0);
        let mut b = base;
        if self.no_spend_limit {
            b.no_spend_limit = true;
        } else if let Some(c) = money(self.max_cost_usd) {
            b.max_cost_usd = c;
        }
        if let Some(c) = money(self.max_cost_per_day_usd) {
            b.max_cost_per_day_usd = c;
        }
        if let Some(h) = self.deadline_hours.filter(|h| *h > 0) {
            b.deadline_hours = h.min(PersistentBudget::MAX_DEADLINE_HOURS);
        }
        b
    }
}

/// What the person does with a run (`Op::Persistent`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum PersistentAction {
    /// Start a run: `order` is the person's message (it shows in the room).
    /// `max_cost_usd`, `max_cost_per_day_usd`, `deadline_hours`,
    /// `no_spend_limit` (optional, beside the others): this run's own limits
    /// ([`RunLimits`]).
    Start {
        order: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        done_when: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<crate::ops::ImageInput>,
        #[serde(flatten)]
        limits: RunLimits,
    },
    /// Pause after the current step (the running wake is stopped).
    Pause,
    /// Go on (from a pause); optionally with more money or time.
    Resume {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hours: Option<u32>,
    },
    /// End the run.
    Stop,
    /// Wake now (from a rest).
    WakeNow,
    /// More money (added to the run's and today's caps) or time.
    Extend {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hours: Option<u32>,
    },
    /// Change the order or the done-when.
    Edit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        order: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        done_when: Option<String>,
    },
    /// Answer a pending request (approve/deny, or a question's answer).
    /// A structured question: `picks`, one per item (none: the defaults), with `text` as a note.
    Answer {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approve: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        picks: Vec<crate::group::AskPick>,
    },
    /// The global kill switch ("Pause all", the STOP file).
    PauseAll,
    /// Undo "Pause all" for this run.
    ResumeAll,
}

/// A notification a run asks for (`Event::PersistentNotify`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotifyKind {
    NeedsYou,
    Report,
    Paused,
    Done,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verification_round_trips() {
        let check = |id: &str, kind: CheckKind, last: Option<CheckResult>| RunCheck { id: id.into(), name: format!("check {id}"), kind, last };
        let passed = CheckResult { passed: true, at: "2026-12-20T02:00:00Z".into(), detail: "exit 0".into(), output: "ok".into(), pending: false };
        let checks = vec![
            check("c1", CheckKind::Command { command: "cargo test".into(), expect: Some("test result: ok".into()), timeout_secs: Some(300) }, Some(passed.clone())),
            check("c2", CheckKind::Http { url: "https://example.com/health".into(), status: None, expect: None }, None),
            check("c3", CheckKind::File { path: "README.md".into(), expect: None }, None),
            check("c4", CheckKind::Judgement, None),
        ];
        let run = PersistentRun {
            id: "run-1".into(),
            order: "Make the tests pass".into(),
            checks: checks.clone(),
            check_revisions: vec![CheckRevision { rev: 1, at: "t".into(), reason: String::new(), checks: checks.clone() }],
            attempts: vec![VerifyAttempt { n: 1, at: "t".into(), stage: AttemptStage::Checks, failed: "c1: exit 101".into(), signature: "c1|cargo test|exit #".into(), approach: "pinned serde".into() }],
            reviews: vec![ReviewRound { n: 1, at: "t".into(), passed: false, issues: vec!["README not updated".into()], by: "reviewer".into(), unavailable: None }],
            verify: Some(VerifyState::Repairing { attempt: 2 }),
            approach: "tried X".into(),
            base_checkpoint: Some("abc123".into()),
            blocker: Some(RunBlocker { at: "t".into(), text: "Stuck".into(), signature: "s".into() }),
            finished: Some(RunFinish { summary: "done".into(), evidence: String::new(), at: "t".into(), verification: Some(Verification { checks, reviewed: false, unresolved: vec!["no test".into()], repairs: 2, rounds: 3, note: None }) }),
            ..Default::default()
        };
        let j = serde_json::to_string(&run).unwrap();
        assert!(j.contains(r#""kind":"command","command":"cargo test""#) && j.contains(r#""verify":{"state":"repairing","attempt":2}"#), "{j}");
        assert_eq!(serde_json::from_str::<PersistentRun>(&j).unwrap(), run);
        assert_eq!(run.for_event().checks.len(), 4, "events carry the checks");
        // A run saved before verification has none of it.
        let old: PersistentRun = serde_json::from_str(r#"{"id":"r","status":"done","order":"o","started_at":"t","deadline_at":"t","finished":{"summary":"s","at":"t"}}"#).unwrap();
        assert!(old.checks.is_empty() && old.verify.is_none() && old.finished.unwrap().verification.is_none());
        assert!(!serde_json::to_string(&PersistentRun::default()).unwrap().contains("checks"), "nothing written while empty");
        // A check from a newer kind's sibling fields: a judgement needs only its name.
        let c: RunCheck = serde_json::from_str(r#"{"id":"c9","name":"reads well","kind":"judgement"}"#).unwrap();
        assert!(!c.kind.mechanical());
    }

    #[test]
    fn defaults_and_round_trip() {
        let b = PersistentBudget::default();
        assert_eq!(b.max_cost_usd, 10.0);
        assert_eq!(b.max_cost_per_day_usd, 0.0, "no per-day cap");
        assert_eq!(b.deadline_hours, 24);
        let d = PersistentDefaults { always_on: true, max_cost_usd: 5.0, max_cost_per_day_usd: 4.0, deadline_hours: 999 };
        let b2 = d.budget();
        assert_eq!(b2.max_cost_usd, 5.0);
        assert_eq!(b2.max_cost_per_day_usd, 0.0, "a group's stored per-day value is ignored");
        assert_eq!(b2.deadline_hours, PersistentBudget::MAX_DEADLINE_HOURS);
        // Older groups saved one: still read, no longer written.
        let old: PersistentDefaults = serde_json::from_str(r#"{"always_on":true,"max_cost_usd":10,"max_cost_per_day_usd":3,"deadline_hours":24}"#).unwrap();
        assert_eq!((old.always_on, old.max_cost_per_day_usd), (true, 3.0));
        assert!(!serde_json::to_string(&old).unwrap().contains("per_day"));

        let why = WakeWhy::CatchUp { missed: 3, since: "2026-12-19T01:00:00Z".into() };
        let j = serde_json::to_string(&why).unwrap();
        assert_eq!(j, r#"{"kind":"catch_up","missed":3,"since":"2026-12-19T01:00:00Z"}"#);
        assert_eq!(serde_json::from_str::<WakeWhy>(&j).unwrap(), why);

        let a: PersistentAction = serde_json::from_str(r#"{"action":"answer","request_id":"r1","approve":true}"#).unwrap();
        assert_eq!(a, PersistentAction::Answer { request_id: "r1".into(), approve: Some(true), text: None, picks: vec![] });
        let s: PersistentAction = serde_json::from_str(r#"{"action":"start","order":"watch CI"}"#).unwrap();
        assert!(matches!(s, PersistentAction::Start { ref order, limits, .. } if order == "watch CI" && limits == RunLimits::default()));
        assert_eq!(serde_json::to_string(&s).unwrap(), r#"{"action":"start","order":"watch CI"}"#);
        // A run's own limits travel beside the order (whole dollars as integers too).
        let s: PersistentAction = serde_json::from_str(r#"{"action":"start","order":"o","done_when":"green","max_cost_usd":20,"max_cost_per_day_usd":5.5,"deadline_hours":72}"#).unwrap();
        let PersistentAction::Start { done_when, limits, .. } = &s else { panic!("{s:?}") };
        assert_eq!(done_when.as_deref(), Some("green"));
        assert_eq!(*limits, RunLimits { max_cost_usd: Some(20.0), max_cost_per_day_usd: Some(5.5), deadline_hours: Some(72), no_spend_limit: false });
        assert_eq!(serde_json::from_str::<PersistentAction>(&serde_json::to_string(&s).unwrap()).unwrap(), s);
        let b3 = RunLimits { max_cost_usd: Some(20.0), max_cost_per_day_usd: Some(-1.0), deadline_hours: Some(1000), no_spend_limit: false }.over(d.budget());
        assert_eq!((b3.max_cost_usd, b3.max_cost_per_day_usd, b3.deadline_hours), (20.0, 0.0, PersistentBudget::MAX_DEADLINE_HOURS));
        assert_eq!(RunLimits::default().over(d.budget()), d.budget());
        // No limit only when asked for in so many words; a zero, negative, null or missing amount keeps the default.
        let s: PersistentAction = serde_json::from_str(r#"{"action":"start","order":"o","no_spend_limit":true,"max_cost_usd":5,"deadline_hours":72}"#).unwrap();
        let PersistentAction::Start { limits, .. } = &s else { panic!("{s:?}") };
        let b4 = limits.over(d.budget());
        assert!(b4.no_spend_limit && b4.deadline_hours == 72);
        assert_eq!(serde_json::from_str::<PersistentAction>(&serde_json::to_string(&s).unwrap()).unwrap(), s);
        for j in [r#"{"action":"start","order":"o","max_cost_usd":0}"#, r#"{"action":"start","order":"o","max_cost_usd":-3}"#, r#"{"action":"start","order":"o","max_cost_usd":null}"#, r#"{"action":"start","order":"o","no_spend_limit":false}"#, r#"{"action":"start","order":"o"}"#] {
            let PersistentAction::Start { limits, .. } = serde_json::from_str::<PersistentAction>(j).unwrap() else { panic!() };
            let b = limits.over(d.budget());
            assert!(!b.no_spend_limit && b.max_cost_usd == 5.0, "{j}");
        }
        // A run saved before keeps its caps; the flag is written only when set.
        let old: PersistentBudget = serde_json::from_str(r#"{"max_cost_usd":10,"max_cost_per_day_usd":3,"max_tokens":20000000,"max_active_minutes":240,"max_wakes_per_day":96,"min_rest_secs":60,"max_rest_secs":43200,"deadline_hours":24}"#).unwrap();
        assert!(!old.no_spend_limit);
        assert!(!serde_json::to_string(&old).unwrap().contains("no_spend_limit"));
        assert_eq!(old.max_active_minutes, 240, "an older record's working-time budget is still read");
        assert!(!serde_json::to_string(&old).unwrap().contains("max_active_minutes"), "and no longer written");
        assert!(serde_json::to_string(&b4).unwrap().contains(r#""no_spend_limit":true"#));
        assert!(is_wake_text("[Wake w2] Fri"));
        assert!(!is_wake_text("Wake up"));
        assert!(RunStatus::NeedsYou.active() && !RunStatus::Paused.active() && RunStatus::Expired.ended());
    }
}

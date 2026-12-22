//! The wall-clock scheduler: wakes resting runs when their time comes, when
//! a watched background process ends or prints what was watched for, and
//! after the app restarts.
//!
//! It never sleeps longer than 30 s and re-reads the wall clock every time.
//! On macOS `Instant` (and so `tokio::time::sleep`) stops while the Mac
//! sleeps: a one-hour sleep started before a two-hour system sleep would fire
//! an hour after waking. Re-reading the wall clock makes an overdue run due at
//! the next tick; however late it is, it gets **one** wake (the thread names
//! it a catch-up).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Duration, Utc};
use prism_protocol::{BackgroundJob, BackgroundStatus, Op, PersistentAction, RunStatus, WakeWhy};

use super::{Hub, IndexEntry};

/// Longest sleep between ticks.
pub const MAX_TICK: std::time::Duration = std::time::Duration::from_secs(30);
/// A wake sent this recently isn't sent again until the run says where it stands.
const REFIRE_SECS: i64 = 120;

/// Delivers ops to conversations (the bridge starts one from disk when it isn't running).
pub trait WakeSink: Send + Sync {
    fn send(&self, thread_id: &str, op: Op);
}

#[derive(Default)]
struct State {
    last_tick: Option<DateTime<Utc>>,
    /// Wakes sent and not yet answered by an index update: when, and the entry's seq then.
    fired: HashMap<String, (DateTime<Utc>, u64)>,
    /// The STOP file was seen (its pauses are sent once).
    killed: bool,
    /// Output already looked at, per background job.
    seen: HashMap<String, u64>,
}

pub struct Scheduler {
    hub: Arc<Hub>,
    sink: Arc<dyn WakeSink>,
    /// Background processes (watches); None: no watches.
    background: Option<Arc<crate::tools::Background>>,
    state: Mutex<State>,
}

/// How often a second Prism on the same home looks whether the first is gone.
const OWNER_POLL: std::time::Duration = std::time::Duration::from_secs(5);

/// How often output watches are looked at while a run rests on one.
const OUTPUT_POLL: std::time::Duration = std::time::Duration::from_secs(5);

impl Scheduler {
    pub fn new(hub: Arc<Hub>, sink: Arc<dyn WakeSink>, background: Option<Arc<crate::tools::Background>>) -> Arc<Self> {
        Arc::new(Self { hub, sink, background, state: Mutex::new(State::default()) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Start-up: runs that were working when Prism stopped get a `Restarted`
    /// wake (overdue rests are left to [`Scheduler::tick`]).
    pub fn startup(&self) -> Vec<(String, WakeWhy)> {
        let cfg = self.hub.config();
        if !cfg.enabled || !cfg.resume_on_launch || self.hub.stopped() {
            return vec![];
        }
        let now = self.hub.now();
        let mut out = vec![];
        for e in self.hub.entries().into_iter().filter(|e| e.status == RunStatus::Working) {
            self.fire(&e.thread_id, WakeWhy::Restarted, now);
            out.push((e.thread_id, WakeWhy::Restarted));
        }
        out
    }

    fn fire(&self, thread_id: &str, why: WakeWhy, now: DateTime<Utc>) {
        let seq = self.hub.entry(thread_id).map(|e| e.seq).unwrap_or(0);
        self.lock().fired.insert(thread_id.to_string(), (now, seq));
        self.sink.send(thread_id, Op::Wake { why });
    }

    /// Sent recently and the run hasn't said where it stands since.
    fn in_flight(&self, e: &IndexEntry, now: DateTime<Utc>) -> bool {
        let Some((at, seq)) = self.lock().fired.get(&e.thread_id).copied() else { return false };
        e.seq == seq && now - at < Duration::seconds(REFIRE_SECS)
    }

    /// One pass: the kill file, then every run that is due (at most
    /// `max_parallel_runs` working at once; the rest wait, earliest first).
    /// Returns the wakes it sent.
    pub fn tick(&self) -> Vec<(String, WakeWhy)> {
        let now = self.hub.now();
        {
            let mut s = self.lock();
            if let Some(last) = s.last_tick {
                if now - last > Duration::seconds(90) {
                    tracing::info!(gap_secs = (now - last).num_seconds(), "Keep working: the clock jumped (the system slept); catching up");
                }
            }
            s.last_tick = Some(now);
        }
        let entries = self.hub.entries();
        if self.hub.stopped() {
            let first = !std::mem::replace(&mut self.lock().killed, true);
            if first {
                for e in entries.iter().filter(|e| e.status.active()) {
                    self.sink.send(&e.thread_id, Op::Persistent { action: PersistentAction::PauseAll });
                }
            }
            return vec![];
        }
        self.lock().killed = false;
        let cfg = self.hub.config();
        if !cfg.enabled {
            return vec![];
        }
        let mut working = entries.iter().filter(|e| e.status == RunStatus::Working || self.in_flight(e, now)).count();
        let mut due: Vec<(&IndexEntry, DateTime<Utc>)> = entries
            .iter()
            .filter(|e| matches!(e.status, RunStatus::Resting | RunStatus::NeedsYou))
            .filter_map(|e| Hub::due_of(e).filter(|d| *d <= now).map(|d| (e, d)))
            .filter(|(e, _)| !self.in_flight(e, now) && self.hub.power_allows(e.local))
            .collect();
        due.sort_by_key(|(_, d)| *d);
        let mut out = self.check_watches(&entries);
        working += out.len();
        let room = (cfg.max_parallel_runs.max(1) as usize).saturating_sub(working);
        for (e, _) in due.into_iter().take(room) {
            // The thread names it (timer, continue, schedule, catch-up) from its run.
            self.fire(&e.thread_id, WakeWhy::Timer, now);
            out.push((e.thread_id.clone(), WakeWhy::Timer));
        }
        out
    }

    /// Runs resting on background processes: one that printed what was
    /// watched for, or that is gone (Prism restarted), wakes its run.
    fn check_watches(&self, entries: &[IndexEntry]) -> Vec<(String, WakeWhy)> {
        let Some(bg) = &self.background else { return vec![] };
        let mut out = vec![];
        for e in entries.iter().filter(|e| matches!(e.status, RunStatus::Resting | RunStatus::NeedsYou) && !e.watch_jobs.is_empty()) {
            for id in &e.watch_jobs {
                let why = match bg.info(id) {
                    Some(job) => self.on_job(&e.thread_id, &job),
                    None => {
                        let now = self.hub.now();
                        if self.in_flight(e, now) || !self.hub.power_allows(e.local) {
                            continue;
                        }
                        let why = WakeWhy::Watch { job: id.clone(), detail: format!("Background job {id} is gone: Prism restarted, and processes stop with it.") };
                        self.fire(&e.thread_id, why.clone(), now);
                        Some(why)
                    }
                };
                if let Some(w) = why {
                    out.push((e.thread_id.clone(), w));
                    break;
                }
            }
        }
        out
    }

    /// A background process changed: wake a run resting on it.
    pub fn on_job(&self, thread_id: &str, job: &BackgroundJob) -> Option<WakeWhy> {
        let e = self.hub.entry(thread_id)?;
        if !matches!(e.status, RunStatus::Resting | RunStatus::NeedsYou) || !e.watch_jobs.iter().any(|j| j == &job.id) {
            return None;
        }
        if self.hub.stopped() || !self.hub.config().enabled || !self.hub.power_allows(e.local) {
            return None;
        }
        let now = self.hub.now();
        let tail = job.tail.iter().rev().take(40).rev().cloned().collect::<Vec<_>>().join("\n");
        let why = if job.status != BackgroundStatus::Running {
            let how = match (job.status, job.exit_code) {
                (BackgroundStatus::Exited, Some(c)) => format!("exited with code {c}"),
                (BackgroundStatus::Exited, None) => "exited".to_string(),
                (BackgroundStatus::Stopped, _) => "was stopped".to_string(),
                _ => "could not be watched any more".to_string(),
            };
            WakeWhy::Watch { job: job.id.clone(), detail: format!("Background job {} (`{}`) {how}. Last lines:\n{tail}", job.id, job.command) }
        } else {
            let pattern = e.watch_pattern.as_deref().filter(|p| !p.is_empty())?;
            let re = regex::Regex::new(pattern).ok()?;
            // Output from before the rest doesn't count: the first look only notes where it is.
            let before = self.lock().seen.insert(job.id.clone(), job.output_bytes)?;
            if job.output_bytes <= before {
                return None;
            }
            let line = job.tail.iter().rev().find(|l| re.is_match(l))?;
            WakeWhy::Watch { job: job.id.clone(), detail: format!("Background job {} (`{}`) printed a line matching /{pattern}/:\n{line}\nLast lines:\n{tail}", job.id, job.command) }
        };
        if self.in_flight(&e, now) {
            return None;
        }
        self.fire(thread_id, why.clone(), now);
        Some(why)
    }

    /// How long to sleep before the next tick: until the earliest due run,
    /// at most [`MAX_TICK`].
    pub fn wait(&self) -> std::time::Duration {
        let now = self.hub.now();
        let next = self.hub.entries().iter().filter(|e| matches!(e.status, RunStatus::Resting | RunStatus::NeedsYou)).filter_map(Hub::due_of).min();
        let watching = self.background.is_some() && self.hub.entries().iter().any(|e| matches!(e.status, RunStatus::Resting | RunStatus::NeedsYou) && e.watch_pattern.is_some() && !e.watch_jobs.is_empty());
        let cap = if watching { OUTPUT_POLL } else { MAX_TICK };
        match next {
            Some(d) if d > now => (d - now).to_std().unwrap_or(cap).min(cap).max(std::time::Duration::from_millis(200)),
            Some(_) => std::time::Duration::from_secs(1).min(cap),
            None => cap,
        }
    }

    /// The scheduler task: start-up wakes, then ticks until the engine goes.
    /// Only one Prism per home does this (owner.rs); another one waits its turn.
    pub async fn run(self: Arc<Self>) {
        let mut changed = self.hub.subscribe();
        let mut jobs = self.background.as_ref().map(|b| b.subscribe());
        let mut owner = false;
        loop {
            if !owner && self.hub.claim() {
                owner = true;
                self.startup();
            }
            let wait = if owner {
                self.tick();
                self.wait()
            } else {
                OWNER_POLL
            };
            let mut closed = false;
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                r = changed.changed() => {
                    if r.is_err() {
                        return;
                    }
                }
                j = async {
                    match jobs.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match j {
                        Ok((thread, job)) if owner => {
                            self.on_job(&thread, &job);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => closed = true,
                        _ => {}
                    }
                }
            }
            if closed {
                jobs = None;
            }
        }
    }
}

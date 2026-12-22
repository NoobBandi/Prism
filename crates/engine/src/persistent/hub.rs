//! What the engine shares with every thread for Keep working: the clock, the
//! run index, the STOP file, the person's presence and the global daily spend.
//! Groups' and chats' runs share all of it (one index, one global cap).
//!
//! The index (`$PRISM_HOME/persistent/index.json`) lists every run with its
//! state and when it is next due, so the scheduler finds them at start-up
//! without reading every conversation. Threads rewrite their entry on every
//! change (temp file + rename). `$PRISM_HOME/persistent/STOP` is the kill
//! file: while it exists no wake starts, and working runs pause.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use chrono::{DateTime, Duration, Utc};
use prism_config::PersistentConfig;
use prism_protocol::{PersistentRun, RunStatus};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::{fmt, local_day, next_due, parse, Clock, SystemClock};

/// One run in the index.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexEntry {
    pub thread_id: String,
    /// The group's name; for a chat, its title.
    #[serde(default)]
    pub group: String,
    /// A chat's run (one agent), not a group's.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub chat: bool,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_due: Option<String>,
    #[serde(default)]
    pub deadline_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub watch_jobs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_pattern: Option<String>,
    #[serde(default)]
    pub pending: u32,
    /// Runs on a model without prices (the battery policy applies).
    #[serde(default)]
    pub local: bool,
    /// Why it paused, or what it rests for.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason: String,
    /// The order, one line (the tray, the list).
    #[serde(default)]
    pub order: String,
    /// Bumped on every write (the scheduler knows a wake it sent was answered).
    #[serde(default, skip_serializing)]
    pub seq: u64,
}

impl IndexEntry {
    pub fn of(thread_id: &str, group: &str, run: &PersistentRun, now: DateTime<Utc>) -> Self {
        let rest = run.rest.as_ref();
        let reason = match (&run.paused, rest) {
            (Some(p), _) => p.reason.clone(),
            (None, Some(r)) => r.reason.clone(),
            _ => String::new(),
        };
        Self {
            thread_id: thread_id.into(),
            group: group.into(),
            chat: false,
            status: run.status,
            next_due: next_due(run).map(fmt),
            deadline_at: run.deadline_at.clone(),
            updated_at: now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            watch_jobs: rest.map(|r| r.watch_jobs.clone()).unwrap_or_default(),
            watch_pattern: rest.and_then(|r| r.watch_pattern.clone()),
            pending: run.open_pending().count() as u32,
            local: run.local,
            reason,
            order: run.order.lines().next().unwrap_or("").chars().take(120).collect(),
            seq: 0,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct IndexFile {
    #[serde(default)]
    global_day: String,
    #[serde(default)]
    global_cost_usd: f64,
    #[serde(default)]
    runs: Vec<IndexEntry>,
}

/// Whether the person is at the app (window visible and focused).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Presence {
    pub present: bool,
    /// When it last changed.
    pub since: DateTime<Utc>,
}

struct State {
    runs: BTreeMap<String, IndexEntry>,
    global_day: String,
    global_cost: f64,
    seq: u64,
}

pub struct Hub {
    clock: Arc<dyn Clock>,
    /// `$PRISM_HOME/persistent` (None: nothing is written; tests).
    dir: Option<PathBuf>,
    state: Mutex<State>,
    changed: watch::Sender<u64>,
    presence: watch::Sender<Presence>,
    config: RwLock<PersistentConfig>,
    on_battery: AtomicBool,
    /// Whether the host can sandbox commands (Full auto while away needs it).
    sandbox: AtomicBool,
    /// Held while this Prism wakes the runs (owner.rs).
    owner: Mutex<Option<super::owner::Owner>>,
}

impl Hub {
    /// The real hub of an engine at `home`.
    pub fn new(home: Option<&Path>, config: PersistentConfig) -> Arc<Self> {
        Self::with_clock(Arc::new(SystemClock), home, config)
    }

    pub fn with_clock(clock: Arc<dyn Clock>, home: Option<&Path>, config: PersistentConfig) -> Arc<Self> {
        let dir = home.map(|h| h.join("persistent"));
        let file: IndexFile = dir.as_ref().and_then(|d| std::fs::read(d.join("index.json")).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let now = clock.now();
        let state = State { runs: file.runs.into_iter().map(|e| (e.thread_id.clone(), e)).collect(), global_day: file.global_day, global_cost: file.global_cost_usd, seq: 0 };
        Arc::new(Self {
            clock,
            dir,
            state: Mutex::new(state),
            changed: watch::channel(0).0,
            presence: watch::channel(Presence { present: true, since: now }).0,
            config: RwLock::new(config),
            on_battery: AtomicBool::new(false),
            sandbox: AtomicBool::new(crate::sandbox::backend().is_some()),
            owner: Mutex::new(None),
        })
    }

    pub fn now(&self) -> DateTime<Utc> {
        self.clock.now()
    }

    pub fn clock(&self) -> Arc<dyn Clock> {
        self.clock.clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ── config, platform ──

    pub fn config(&self) -> PersistentConfig {
        self.config.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set_config(&self, c: PersistentConfig) {
        *self.config.write().unwrap_or_else(|e| e.into_inner()) = c;
        self.poke();
    }

    pub fn set_on_battery(&self, on: bool) {
        if self.on_battery.swap(on, Ordering::SeqCst) != on {
            self.poke();
        }
    }

    pub fn on_battery(&self) -> bool {
        self.on_battery.load(Ordering::SeqCst)
    }

    /// Whether a run of this kind (local models or not) may wake on the current power source.
    pub fn power_allows(&self, local: bool) -> bool {
        if !self.on_battery() {
            return true;
        }
        match self.config().on_battery.as_str() {
            "pause_all" => false,
            "run" => true,
            _ => !local,
        }
    }

    pub fn set_sandbox(&self, available: bool) {
        self.sandbox.store(available, Ordering::SeqCst);
    }

    pub fn sandbox(&self) -> bool {
        self.sandbox.load(Ordering::SeqCst)
    }

    // ── one Prism per home (owner.rs) ──

    /// Take charge of the runs; false: another Prism has them. Newly in
    /// charge, what the other one last wrote about the runs is read first.
    pub fn claim(&self) -> bool {
        let mut owner = self.owner.lock().unwrap_or_else(|e| e.into_inner());
        if owner.is_some() {
            return true;
        }
        let Some(dir) = &self.dir else { return true };
        *owner = super::owner::claim(dir);
        if owner.is_some() {
            self.reload();
        }
        owner.is_some()
    }

    /// Entries newer on disk than here replace the ones here.
    fn reload(&self) {
        let Some(file) = self.dir.as_ref().and_then(|d| std::fs::read(d.join("index.json")).ok()).and_then(|b| serde_json::from_slice::<IndexFile>(&b).ok()) else { return };
        let mut s = self.lock();
        for e in file.runs {
            if s.runs.get(&e.thread_id).is_none_or(|old| parse(&old.updated_at) < parse(&e.updated_at)) {
                s.runs.insert(e.thread_id.clone(), e);
            }
        }
        if file.global_day > s.global_day || (file.global_day == s.global_day && file.global_cost_usd > s.global_cost) {
            s.global_day = file.global_day;
            s.global_cost = file.global_cost_usd;
        }
    }

    // ── the kill file ──

    pub fn stop_path(&self) -> Option<PathBuf> {
        self.dir.as_ref().map(|d| d.join("STOP"))
    }

    /// The kill file exists.
    pub fn stopped(&self) -> bool {
        self.stop_path().is_some_and(|p| p.exists())
    }

    /// Create or remove the kill file.
    pub fn set_stopped(&self, on: bool) -> std::io::Result<()> {
        let Some(p) = self.stop_path() else { return Ok(()) };
        if on {
            if let Some(d) = p.parent() {
                std::fs::create_dir_all(d)?;
            }
            std::fs::write(&p, "Prism Keep working is paused while this file exists. Delete it (or press Resume all) to go on.\n")?;
        } else if p.exists() {
            std::fs::remove_file(&p)?;
        }
        self.poke();
        Ok(())
    }

    // ── presence ──

    pub fn set_presence(&self, present: bool) {
        let now = self.now();
        self.presence.send_if_modified(|p| {
            if p.present == present {
                return false;
            }
            *p = Presence { present, since: now };
            true
        });
    }

    pub fn presence(&self) -> Presence {
        *self.presence.borrow()
    }

    pub fn presence_rx(&self) -> watch::Receiver<Presence> {
        self.presence.subscribe()
    }

    /// The person has been away long enough that approvals queue.
    pub fn away(&self) -> bool {
        self.away_from().is_some_and(|t| self.now() >= t)
    }

    /// When the person counts as away (None: they are here).
    pub fn away_from(&self) -> Option<DateTime<Utc>> {
        let p = self.presence();
        (!p.present).then(|| p.since + Duration::seconds(self.config().away_after_secs as i64))
    }

    // ── the index ──

    /// Something changed (an entry, the STOP file, the power source).
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    fn poke(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    pub fn update(&self, mut entry: IndexEntry) {
        let same = {
            let mut s = self.lock();
            s.seq += 1;
            entry.seq = s.seq;
            let same = s.runs.get(&entry.thread_id).is_some_and(|old| IndexEntry { seq: entry.seq, updated_at: entry.updated_at.clone(), ..old.clone() } == entry);
            s.runs.insert(entry.thread_id.clone(), entry);
            same
        };
        // Every write answers a wake (the seq moved); only real changes are saved.
        if !same {
            self.save();
        }
        self.poke();
    }

    pub fn remove(&self, thread_id: &str) {
        let had = self.lock().runs.remove(thread_id).is_some();
        if had {
            self.save();
            self.poke();
        }
    }

    pub fn entries(&self) -> Vec<IndexEntry> {
        self.lock().runs.values().cloned().collect()
    }

    pub fn entry(&self, thread_id: &str) -> Option<IndexEntry> {
        self.lock().runs.get(thread_id).cloned()
    }

    /// Whether the index file exists (else it is rebuilt from the records).
    pub fn has_index(&self) -> bool {
        self.dir.as_ref().is_some_and(|d| d.join("index.json").exists())
    }

    /// Start-up without an index: the runs found in the conversations.
    pub fn rebuild(&self, entries: Vec<IndexEntry>) {
        {
            let mut s = self.lock();
            for e in entries {
                s.runs.insert(e.thread_id.clone(), e);
            }
        }
        self.save();
        self.poke();
    }

    // ── money across runs ──

    /// What every run spent today (local day).
    pub fn global_today(&self) -> f64 {
        let day = local_day(self.now());
        let s = self.lock();
        if s.global_day == day {
            s.global_cost
        } else {
            0.0
        }
    }

    pub fn add_global(&self, cost: f64) {
        if !(cost.is_finite() && cost > 0.0) {
            return;
        }
        let day = local_day(self.now());
        {
            let mut s = self.lock();
            if s.global_day != day {
                s.global_day = day;
                s.global_cost = 0.0;
            }
            s.global_cost += cost;
        }
        self.save();
    }

    /// What every run may spend together today (`[persistent]
    /// global_daily_cap_usd`, only in config.toml); 0, the default: no such cap.
    pub fn global_cap(&self) -> f64 {
        self.config().global_daily_cap_usd
    }

    /// Counts by state, for the tray and the Dock badge.
    pub fn summary(&self) -> serde_json::Value {
        let s = self.lock();
        let n = |st: RunStatus| s.runs.values().filter(|e| e.status == st).count();
        serde_json::json!({
            "working": n(RunStatus::Working),
            "resting": n(RunStatus::Resting),
            "needs_you": n(RunStatus::NeedsYou),
            "paused": n(RunStatus::Paused),
            "stopped": self.stopped(),
            "runs": s.runs.values().filter(|e| e.status.active() || e.status == RunStatus::Paused).collect::<Vec<_>>(),
        })
    }

    /// Whether any run is active (working, resting or waiting for the person).
    pub fn any_active(&self) -> bool {
        self.lock().runs.values().any(|e| e.status.active())
    }

    fn save(&self) {
        let Some(dir) = &self.dir else { return };
        let file = {
            let s = self.lock();
            IndexFile { global_day: s.global_day.clone(), global_cost_usd: s.global_cost, runs: s.runs.values().cloned().collect() }
        };
        let Ok(json) = serde_json::to_vec_pretty(&file) else { return };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let tmp = dir.join(format!(".index.{}.tmp", uuid::Uuid::new_v4().simple()));
        if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, dir.join("index.json")).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }

    /// The entry's next due time.
    pub fn due_of(e: &IndexEntry) -> Option<DateTime<Utc>> {
        e.next_due.as_deref().and_then(parse)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistent::FakeClock;

    fn t(s: &str) -> DateTime<Utc> {
        parse(s).unwrap()
    }

    #[test]
    fn index_survives_and_global_rolls_over() {
        let home = tempfile::tempdir().unwrap();
        let clock = Arc::new(FakeClock::new(t("2026-12-19T06:00:00Z")));
        let hub = Hub::with_clock(clock.clone(), Some(home.path()), PersistentConfig::default());
        assert!(!hub.has_index());
        let mut run = crate::persistent::new_run("p1".into(), "x", None, Default::default(), clock.now());
        run.status = RunStatus::Resting;
        hub.update(IndexEntry::of("t1", "Team", &run, clock.now()));
        hub.add_global(1.5);
        assert!(hub.has_index());
        let again = Hub::with_clock(clock.clone(), Some(home.path()), PersistentConfig::default());
        assert_eq!(again.entries().len(), 1);
        assert_eq!(again.global_today(), 1.5);
        clock.advance(Duration::days(1));
        assert_eq!(again.global_today(), 0.0, "a new day");
        again.remove("t1");
        assert!(again.entries().is_empty());
    }

    /// A second Prism on the same home stays out until the first is gone, then
    /// goes by what the first wrote last.
    #[test]
    fn one_hub_in_charge_per_home() {
        let home = tempfile::tempdir().unwrap();
        let clock = Arc::new(FakeClock::new(t("2026-12-19T06:00:00Z")));
        let entry = |status, at: &str| IndexEntry { status, updated_at: at.into(), ..serde_json::from_str(r#"{"thread_id":"a","status":"resting"}"#).unwrap() };
        let first = Hub::with_clock(clock.clone(), Some(home.path()), PersistentConfig::default());
        first.update(entry(RunStatus::Working, "2026-12-19T06:00:00.000Z"));
        let second = Hub::with_clock(clock.clone(), Some(home.path()), PersistentConfig::default());
        assert!(first.claim() && first.claim());
        assert!(!second.claim());
        first.update(entry(RunStatus::Paused, "2026-12-19T06:05:00.000Z"));
        assert_eq!(second.entry("a").unwrap().status, RunStatus::Working);
        drop(first);
        assert!(second.claim());
        assert_eq!(second.entry("a").unwrap().status, RunStatus::Paused);
    }

    #[test]
    fn stop_file_and_presence() {
        let home = tempfile::tempdir().unwrap();
        let clock = Arc::new(FakeClock::new(t("2026-12-19T06:00:00Z")));
        let hub = Hub::with_clock(clock.clone(), Some(home.path()), PersistentConfig::default());
        assert!(!hub.stopped());
        hub.set_stopped(true).unwrap();
        assert!(hub.stopped());
        assert!(home.path().join("persistent/STOP").exists());
        hub.set_stopped(false).unwrap();
        assert!(!hub.stopped());

        assert!(!hub.away());
        hub.set_presence(false);
        assert!(!hub.away(), "not away for the first two minutes");
        clock.advance(Duration::seconds(121));
        assert!(hub.away());
        hub.set_presence(true);
        assert!(!hub.away());
    }

    #[test]
    fn battery_policy() {
        let hub = Hub::with_clock(Arc::new(FakeClock::new(t("2026-12-19T06:00:00Z"))), None, PersistentConfig::default());
        assert!(hub.power_allows(true));
        hub.set_on_battery(true);
        assert!(!hub.power_allows(true), "local models pause on battery");
        assert!(hub.power_allows(false));
        hub.set_config(PersistentConfig { on_battery: "pause_all".into(), ..Default::default() });
        assert!(!hub.power_allows(false));
    }
}

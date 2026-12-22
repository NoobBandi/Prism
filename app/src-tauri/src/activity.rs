//! Keeps macOS from napping the app while work runs.
//!
//! The engine runs inside the app process. When the window is hidden or
//! covered, macOS may App-Nap the process: timers are coalesced and it gets a
//! lower priority, which slows streaming and tool runs. Every engine event
//! passes through [`Guard::observe`]; while any conversation has a turn in
//! flight (a group's run is its lead's turn) or other long work is under way
//! (an image being drawn, a video being waited for), the app holds an `NSProcessInfo` activity
//! (user-initiated, idle system sleep still allowed) and ends it as soon as
//! all is quiet, so an idle Prism naps like any other app.
//! Windows and Linux: no activity, only the bookkeeping.

use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::Value;

/// What is running: the conversations with a turn in flight, and other work.
#[derive(Debug, Default)]
pub struct Work {
    turns: HashSet<String>,
    videos: HashSet<String>,
    other: usize,
}

impl Work {
    /// Takes in one bridge event payload (`{thread_id, event}`). Only the
    /// conversation's own turn counts: a subagent's or a group member's
    /// events come wrapped (`subagent`, `group_member`) and are not turns.
    pub fn observe(&mut self, payload: &Value) {
        let text = |p: &str| payload.pointer(p).and_then(Value::as_str);
        if let (Some("image_job"), Some(id)) = (text("/event/type"), text("/event/generation/id")) {
            if matches!(text("/event/generation/status"), Some("sending" | "queued" | "running")) {
                self.videos.insert(id.to_owned());
            } else {
                self.videos.remove(id);
            }
            return;
        }
        let Some(id) = payload.get("thread_id").and_then(Value::as_str) else { return };
        match payload.pointer("/event/type").and_then(Value::as_str) {
            Some("turn_started") => {
                self.turns.insert(id.to_owned());
            }
            Some("turn_complete" | "shutdown_complete") => {
                self.turns.remove(id);
            }
            _ => {}
        }
    }

    pub fn begin_other(&mut self) {
        self.other += 1;
    }

    pub fn end_other(&mut self) {
        self.other = self.other.saturating_sub(1);
    }

    pub fn busy(&self) -> bool {
        !self.turns.is_empty() || !self.videos.is_empty() || self.other > 0
    }
}

/// The work, and the activity held while there is any.
#[derive(Default)]
pub struct Guard(Mutex<(Work, Option<platform::Activity>)>);

impl Guard {
    pub fn observe(&self, payload: &Value) {
        let mut g = self.lock();
        g.0.observe(payload);
        Self::sync(&mut g);
    }

    /// Holds the activity until the returned value is dropped (a long call).
    pub fn hold(&self) -> Hold<'_> {
        let mut g = self.lock();
        g.0.begin_other();
        Self::sync(&mut g);
        Hold(self)
    }

    /// Whether the activity is held right now.
    #[cfg(test)]
    fn holding(&self) -> bool {
        self.lock().1.is_some()
    }

    fn lock(&self) -> MutexGuard<'_, (Work, Option<platform::Activity>)> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn sync(g: &mut (Work, Option<platform::Activity>)) {
        match (g.0.busy(), g.1.is_some()) {
            (true, false) => g.1 = Some(platform::Activity::begin()),
            (false, true) => g.1 = None,
            _ => {}
        }
    }
}

/// See [`Guard::hold`].
pub struct Hold<'a>(&'a Guard);

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        let mut g = self.0.lock();
        g.0.end_other();
        Guard::sync(&mut g);
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

    /// An `NSProcessInfo` activity, ended when dropped.
    pub struct Activity(Retained<ProtocolObject<dyn NSObjectProtocol>>);

    // SAFETY: the token is an opaque object that is only ever handed back to
    // `NSProcessInfo`, which may be used from any thread.
    unsafe impl Send for Activity {}

    impl Activity {
        pub fn begin() -> Self {
            let reason = NSString::from_str("Prism is working on a task");
            let token = NSProcessInfo::processInfo()
                .beginActivityWithOptions_reason(NSActivityOptions::UserInitiatedAllowingIdleSystemSleep, &reason);
            Self(token)
        }
    }

    impl Drop for Activity {
        fn drop(&mut self) {
            // SAFETY: the token came from `beginActivityWithOptions:reason:`.
            unsafe { NSProcessInfo::processInfo().endActivity(&self.0) };
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub struct Activity;

    impl Activity {
        pub fn begin() -> Self {
            Self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(thread: &str, kind: &str) -> Value {
        json!({ "thread_id": thread, "event": { "type": kind } })
    }

    #[test]
    fn busy_while_any_turn_runs() {
        let mut w = Work::default();
        assert!(!w.busy());
        w.observe(&ev("a", "turn_started"));
        w.observe(&ev("b", "turn_started"));
        w.observe(&ev("a", "text_delta"));
        w.observe(&ev("a", "turn_complete"));
        assert!(w.busy(), "b still runs");
        w.observe(&ev("b", "turn_complete"));
        assert!(!w.busy());
    }

    #[test]
    fn a_turn_counts_once_and_strays_do_nothing() {
        let mut w = Work::default();
        w.observe(&ev("a", "turn_started"));
        w.observe(&ev("a", "turn_started"));
        w.observe(&ev("a", "turn_complete"));
        assert!(!w.busy(), "a second start of the same turn is not a second turn");
        w.observe(&ev("x", "turn_complete"));
        assert!(!w.busy());
        w.observe(&ev("a", "turn_started"));
        w.observe(&ev("a", "shutdown_complete"));
        assert!(!w.busy(), "a thread that shut down runs nothing");
    }

    #[test]
    fn members_and_subagents_are_not_turns() {
        let mut w = Work::default();
        w.observe(&json!({ "thread_id": "a", "event": { "type": "subagent", "event": { "type": "turn_started" } } }));
        w.observe(&json!({ "thread_id": "a", "event": { "type": "group_member", "event": { "type": "turn_started" } } }));
        w.observe(&json!({ "thread_id": null, "event": { "type": "turn_started" } }));
        assert!(!w.busy());
    }

    #[test]
    fn a_video_counts_until_it_ends() {
        let mut w = Work::default();
        let job = |id: &str, status: &str| json!({ "thread_id": null, "event": { "type": "image_job", "session_id": "s", "generation": { "id": id, "status": status } } });
        for (id, status, busy) in [("a", "sending", true), ("a", "queued", true), ("b", "running", true), ("a", "done", true), ("b", "expired", false), ("c", "canceled", false)] {
            w.observe(&job(id, status));
            assert_eq!(w.busy(), busy, "{id} {status}");
        }
    }

    #[test]
    fn other_work_counts_too() {
        let mut w = Work::default();
        w.begin_other();
        w.begin_other();
        w.end_other();
        assert!(w.busy());
        w.end_other();
        w.end_other();
        assert!(!w.busy(), "never below zero");
    }

    #[test]
    fn the_activity_is_held_only_while_busy() {
        let g = Guard::default();
        assert!(!g.holding());
        g.observe(&ev("a", "turn_started"));
        assert!(g.holding());
        {
            let _h = g.hold();
            g.observe(&ev("a", "turn_complete"));
            assert!(g.holding(), "the image call still runs");
        }
        assert!(!g.holding());
    }
}

//! One Prism per home wakes the runs.
//!
//! Two Prisms can run on the same `$PRISM_HOME`: at login the login item
//! starts one while macOS reopens the other, or a second copy of the app is
//! opened. Both would find the same run due and wake it twice (twice the work
//! and the money, two writers on one conversation). So the scheduler works
//! only while it holds `$PRISM_HOME/persistent/owner.lock`, a lock the system
//! drops when the process ends, however it ends. The other one keeps trying
//! and takes over once the first is gone.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;

const LOCK: &str = "owner.lock";
/// Who holds it (a file of its own: Windows refuses reads of a locked one).
const PID: &str = "owner.pid";

/// The lock, held until dropped.
pub struct Owner(#[allow(dead_code)] Option<File>);

fn open(dir: &Path) -> std::io::Result<File> {
    std::fs::create_dir_all(dir)?;
    OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(LOCK))
}

/// Take the lock of `dir` (`$PRISM_HOME/persistent`); None: another Prism has
/// it. Where files can't be locked (some network drives), everyone may work,
/// as before there was a lock.
pub fn claim(dir: &Path) -> Option<Owner> {
    let file = match open(dir) {
        Ok(f) => f,
        Err(e) => {
            tracing::warn!("Keep working: no owner lock ({e})");
            return Some(Owner(None));
        }
    };
    match file.try_lock() {
        Ok(()) => {
            let _ = std::fs::write(dir.join(PID), std::process::id().to_string());
            Some(Owner(Some(file)))
        }
        Err(TryLockError::WouldBlock) => None,
        Err(TryLockError::Error(e)) => {
            tracing::warn!("Keep working: the owner lock can't be used here ({e})");
            Some(Owner(None))
        }
    }
}

/// Another process looks after the runs of `home` right now.
pub fn elsewhere(home: &Path) -> bool {
    let dir = home.join("persistent");
    let Ok(file) = OpenOptions::new().write(true).open(dir.join(LOCK)) else { return false };
    if !matches!(file.try_lock(), Err(TryLockError::WouldBlock)) {
        return false; // free (and let go again here)
    }
    let pid = std::fs::read_to_string(dir.join(PID)).ok().and_then(|s| s.trim().parse::<u32>().ok());
    pid != Some(std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_owner_at_a_time() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("persistent");
        assert!(!elsewhere(home.path()), "no lock yet");
        let a = claim(&dir).expect("free");
        assert!(claim(&dir).is_none(), "taken");
        assert!(!elsewhere(home.path()), "held by this process");
        std::fs::write(dir.join(PID), "1").unwrap();
        assert!(elsewhere(home.path()), "held by another one");
        drop(a);
        assert!(!elsewhere(home.path()));
        assert!(claim(&dir).is_some(), "free again");
    }
}

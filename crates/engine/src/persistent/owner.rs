//! One Prism per home wakes the runs.
//!
//! The desktop app opens once per home (its instance.rs), but the development
//! server, or a new Prism beside a stuck one, can still share
//! `$PRISM_HOME`. Both would find the same run due and wake it twice (twice
//! the work and the money, two writers on one conversation). So the scheduler
//! works only while it holds `$PRISM_HOME/persistent/owner.lock`, a lock the
//! system drops when the process ends, however it ends. The other one keeps
//! trying and takes over once the first is gone.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;

const LOCK: &str = "owner.lock";

/// The lock, held until dropped.
pub struct Owner(Option<File>);

impl Drop for Owner {
    /// Unlock, not just close: a program being started at this moment has a
    /// copy of the open file until it runs, and would hold the lock with it.
    fn drop(&mut self) {
        if let Some(f) = &self.0 {
            let _ = f.unlock();
        }
    }
}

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
        Ok(()) => Some(Owner(Some(file))),
        Err(TryLockError::WouldBlock) => None,
        Err(TryLockError::Error(e)) => {
            tracing::warn!("Keep working: the owner lock can't be used here ({e})");
            Some(Owner(None))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_owner_at_a_time() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("persistent");
        let a = claim(&dir).expect("free");
        assert!(claim(&dir).is_none(), "taken");
        drop(a);
        assert!(claim(&dir).is_some(), "free again");
    }

    /// A program started just then has a copy of the open file for a moment.
    #[test]
    fn free_again_though_a_copy_of_the_file_is_open() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("persistent");
        let a = claim(&dir).expect("free");
        let copy = a.0.as_ref().unwrap().try_clone().unwrap();
        drop(a);
        assert!(claim(&dir).is_some());
        drop(copy);
    }
}

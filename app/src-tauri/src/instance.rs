//! One Prism at a time on one `$PRISM_HOME`.
//!
//! macOS keeps a person from opening the same app twice, but not the login
//! item (launchd starts the program itself), nor a second copy of the app, nor
//! Windows and Linux at all. The first Prism holds `$PRISM_HOME/app.lock` (the
//! system lets it go when the process ends, however it ends) and listens on a
//! loopback port named in `app.port`. Another one asks it there to show its
//! window, and leaves. A Prism that is quitting (an update restarting it) says
//! so, and the new one waits for its lock.

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const LOCK: &str = "app.lock";
const PORT: &str = "app.port";
/// How long a new Prism waits for one that neither answers nor ends. After
/// that it starts anyway: a stuck Prism must not lock the person out (the
/// engine's own lock still keeps a run from being woken twice).
const PATIENCE: Duration = Duration::from_secs(12);
const TALK: Duration = Duration::from_secs(1);

/// This process is the one Prism of its home.
pub struct Instance {
    home: PathBuf,
    leaving: Arc<AtomicBool>,
    _lock: Option<File>,
}

/// Become the one Prism of `home`. None: another one is open (and shows its
/// window now, unless this start is a quiet one, the login item's).
pub fn claim(home: &Path, quiet: bool) -> Option<Instance> {
    claim_within(home, quiet, PATIENCE)
}

fn claim_within(home: &Path, quiet: bool, patience: Duration) -> Option<Instance> {
    let mine = |lock| Some(Instance { home: home.to_path_buf(), leaving: Arc::default(), _lock: lock });
    let _ = std::fs::create_dir_all(home);
    let Ok(file) = OpenOptions::new().create(true).truncate(false).write(true).open(home.join(LOCK)) else { return mine(None) };
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return mine(Some(file)),
            // No locks here (some network drives): as before there was one.
            Err(TryLockError::Error(_)) => return mine(None),
            Err(TryLockError::WouldBlock) => {}
        }
        if quiet || ask_to_show(home) {
            return None;
        }
        if start.elapsed() >= patience {
            return mine(None);
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Ask the open Prism for its window. False: no answer, or it is quitting.
fn ask_to_show(home: &Path) -> bool {
    let answer = || -> Option<String> {
        let text = std::fs::read_to_string(home.join(PORT)).ok()?;
        let (port, token) = text.trim().split_once(' ')?;
        let mut s = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port.parse().ok()?).into(), TALK).ok()?;
        s.set_read_timeout(Some(TALK)).ok()?;
        writeln!(s, "{token} show").ok()?;
        let mut line = String::new();
        BufReader::new(s).read_line(&mut line).ok()?;
        Some(line)
    };
    answer().is_some_and(|a| a.trim() == "shown")
}

impl Instance {
    /// Answer other Prisms from now on: `show` brings the window forward.
    pub fn listen(&self, show: impl Fn() + Send + 'static) -> std::io::Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        // Not a secret (all it does is show the window): it tells this Prism
        // from whatever else may have the port after a crash.
        let token = format!("{:x}-{nanos:x}", std::process::id());
        std::fs::write(self.home.join(PORT), format!("{} {token}\n", listener.local_addr()?.port()))?;
        let leaving = self.leaving.clone();
        std::thread::spawn(move || {
            for s in listener.incoming().flatten() {
                let _ = s.set_read_timeout(Some(TALK));
                let mut line = String::new();
                let mut r = BufReader::new(std::io::Read::take(&s, 200));
                if r.read_line(&mut line).is_err() || line.trim() != format!("{token} show") {
                    continue;
                }
                let gone = leaving.load(Ordering::SeqCst);
                if !gone {
                    show();
                }
                let _ = writeln!(&s, "{}", if gone { "leaving" } else { "shown" });
            }
        });
        Ok(())
    }

    /// This Prism is quitting: a new one waits for it instead of leaving.
    pub fn leave(&self) {
        self.leaving.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn home(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("prism-instance-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn the_second_one_shows_the_first_and_leaves() {
        let h = home("two");
        let shown = Arc::new(AtomicUsize::new(0));
        let first = claim(&h, false).expect("nobody there");
        let n = shown.clone();
        first.listen(move || { n.fetch_add(1, Ordering::SeqCst); }).unwrap();
        assert!(claim(&h, false).is_none());
        assert_eq!(shown.load(Ordering::SeqCst), 1);
        assert!(claim(&h, true).is_none(), "the login item leaves too");
        assert_eq!(shown.load(Ordering::SeqCst), 1, "and shows nothing");
        drop(first);
        assert!(claim(&h, true).is_some());
        let _ = std::fs::remove_dir_all(&h);
    }

    #[test]
    fn a_quitting_one_is_waited_for() {
        let h = home("restart");
        let first = claim(&h, false).unwrap();
        first.listen(|| panic!("it is quitting")).unwrap();
        first.leave();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            drop(first);
        });
        let start = Instant::now();
        assert!(claim(&h, false).is_some());
        assert!(start.elapsed() >= Duration::from_millis(400));
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&h);
    }

    #[test]
    fn a_stuck_one_does_not_lock_the_person_out() {
        let h = home("stuck");
        let first = claim(&h, false).unwrap();
        // Nobody listens; a stale port file points nowhere useful.
        std::fs::write(h.join(PORT), "1 x\n").unwrap();
        assert!(claim_within(&h, false, Duration::from_millis(300)).is_some());
        drop(first);
        let _ = std::fs::remove_dir_all(&h);
    }
}

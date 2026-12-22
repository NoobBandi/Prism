//! Members that write at the same time: each works in its own copy of the
//! work folder, and what it changed is merged back when it is done.
//!
//! - A copy is made of everything as it is now, uncommitted work and
//!   installed dependencies included (on macOS a clone: it takes no space
//!   until files change). The project need not use git: contents are compared
//!   in a throwaway repository beside the copies, never in the user's `.git`.
//! - Merging is three-way, against what the copy started from. A file only the
//!   member changed is taken over; one that changed on both sides is merged by
//!   line. Where both changed the same place **nothing** is written to the
//!   work folder: the copy is brought up to date instead, with conflict
//!   markers in those files, for the member to settle and try again.
//! - Files git ignores (`.env`, large files) are taken over when the work
//!   folder's own is unchanged. Whole ignored folders (`node_modules`,
//!   `dist`) stay behind.
//! - What can't be merged is kept as a patch.
//!
//! Everything here blocks: call it in `spawn_blocking`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use anyhow::{bail, Context};

use crate::store::checkpoint::{CheckpointStore, TooLarge};

/// Where cloning is not free, a folder over this (dependencies included) isn't copied.
const MAX_PLAIN_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Free space to leave on the disk.
const KEEP_FREE_BYTES: u64 = 1024 * 1024 * 1024;
/// Copies a crash left behind are removed after this.
const STALE: Duration = Duration::from_secs(24 * 3600);
const MARK_YOURS: &str = "<<<<<<< yours";

/// Why the members work one after another instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// Too many files, or too large to copy.
    Large,
    /// Not enough free space.
    Space,
    /// Repositories inside the folder (their changes couldn't be merged).
    Nested,
    /// No git, or the copy failed.
    Failed,
}

impl Why {
    pub fn code(self) -> &'static str {
        match self {
            Why::Large => "large",
            Why::Space => "space",
            Why::Nested => "nested",
            Why::Failed => "failed",
        }
    }
}

/// The copies of one hand-off to several writers.
pub struct Copies {
    /// Holds the copies, the repository and the index files; removed at the end.
    root: PathBuf,
    main: PathBuf,
    /// One merge at a time (the lock also guards the shared repository).
    lock: Mutex<()>,
    /// The only place some work is in: don't remove.
    stay: AtomicBool,
}

/// One member's copy of the work folder.
pub struct WorkCopy {
    pub dir: PathBuf,
    all: Arc<Copies>,
    index: PathBuf,
    state: Mutex<State>,
}

struct State {
    /// What the copy started from (a tree id); the latest once brought up to date.
    base: String,
    /// Ignored files at the start: (the copy's stamp, the work folder's).
    loose: BTreeMap<String, (Stamp, Option<Stamp>)>,
    /// Files the member still has to settle.
    conflicts: Vec<String>,
    /// Merged (or found unchanged): what came of it.
    done: Option<Merge>,
    /// Why merging broke off (the disk is full …).
    error: Option<String>,
}

/// How a member's copy ended.
#[derive(Debug)]
pub enum End {
    /// `files` are in the work folder; `left`: see [`Merge::Done`].
    Merged { files: Vec<String>, left: Vec<String> },
    /// Not in the work folder: `files` changed, and are kept `aside`.
    /// `conflicts`: what it could not settle; `error`: merging failed.
    Kept { aside: Aside, files: Vec<String>, conflicts: Vec<String>, error: Option<String> },
}

/// Where work that is not in the work folder is.
#[derive(Debug, PartialEq, Eq)]
pub enum Aside {
    /// It changed nothing.
    Nothing,
    Patch(PathBuf),
    /// No patch could be written: the copy itself stays, for [`STALE`].
    Copy(PathBuf),
}

type Stamp = (u64, Option<SystemTime>);

/// How a merge went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Merge {
    /// In the work folder now. `left`: ignored files changed on both sides, not taken over.
    Done { files: Vec<String>, left: Vec<String> },
    /// Both sides changed these places. The copy is up to date otherwise.
    Conflict { files: Vec<String> },
}

/// One changed path between two trees.
#[derive(Debug, Clone)]
struct Change {
    path: String,
    old: Option<(String, String)>,
    new: Option<(String, String)>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn stamp(p: &Path) -> Option<Stamp> {
    let m = p.symlink_metadata().ok().filter(|m| !m.is_dir())?;
    Some((m.len(), m.modified().ok()))
}

impl Drop for Copies {
    fn drop(&mut self) {
        self.remove();
    }
}

impl Copies {
    /// A copy of `main` for each of `names`. `home`: Prism's folder, where
    /// copies go when it is on the same disk.
    pub fn make(main: &Path, names: &[String], home: &Path) -> Result<Vec<Arc<WorkCopy>>, Why> {
        let main = main.canonicalize().map_err(|_| Why::Failed)?;
        let (place, cheap) = place_for(&main, home).ok_or(Why::Failed)?;
        sweep(&place);
        if !cheap {
            let size = plain_size(&main).ok_or(Why::Large)?;
            if free_space(&place).is_some_and(|f| f < size * names.len() as u64 + KEEP_FREE_BYTES) {
                return Err(Why::Space);
            }
        } else if free_space(&place).is_some_and(|f| f < KEEP_FREE_BYTES) {
            return Err(Why::Space);
        }
        let root = place.join(uuid::Uuid::new_v4().simple().to_string());
        let all = Arc::new(Copies { root, main, lock: Mutex::new(()), stay: AtomicBool::new(false) });
        let made = all.clone().make_all(names);
        match made {
            Ok(v) => Ok(v),
            Err(e) => {
                all.remove();
                if e.downcast_ref::<TooLarge>().is_some() {
                    return Err(Why::Large);
                }
                if e.downcast_ref::<Nested>().is_some() {
                    return Err(Why::Nested);
                }
                tracing::warn!("no copies of the work folder: {e:#}");
                Err(Why::Failed)
            }
        }
    }

    fn make_all(self: Arc<Self>, names: &[String]) -> anyhow::Result<Vec<Arc<WorkCopy>>> {
        // The folder keeps its name: tools take the project's name from it.
        let name = self.main.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "work".into());
        let dirs: Vec<PathBuf> = (0..names.len()).map(|i| self.root.join(format!("{}-{}", i + 1, prism_config::groups::slug(&names[i]))).join(&name)).collect();
        for d in &dirs {
            copy_folder(&self.main, d).with_context(|| format!("copy the work folder to {}", d.display()))?;
        }
        let _g = lock(&self.lock);
        let mut out = vec![];
        for (i, dir) in dirs.into_iter().enumerate() {
            let index = self.root.join(format!("{}.index", i + 1));
            let store = self.store(&dir, &index)?;
            let (base, nested) = store.tree()?;
            if nested {
                bail!(Nested);
            }
            let loose = loose_files(&store)?
                .into_iter()
                .filter_map(|p| Some((p.clone(), (stamp(&dir.join(&p))?, stamp(&self.main.join(&p))))))
                .collect();
            out.push(Arc::new(WorkCopy { dir: dir.canonicalize()?, all: self.clone(), index, state: Mutex::new(State { base, loose, conflicts: vec![], done: None, error: None }) }));
        }
        Ok(out)
    }

    fn store(&self, dir: &Path, index: &Path) -> anyhow::Result<CheckpointStore> {
        CheckpointStore::shared(dir.to_path_buf(), self.root.join("git"), index.to_path_buf())
    }

    /// Remove every copy. (Waits for a merge that is being written.)
    pub fn remove(&self) {
        let _g = lock(&self.lock);
        if self.stay.load(Ordering::Relaxed) {
            return;
        }
        if let Err(e) = std::fs::remove_dir_all(&self.root) {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("could not remove {}: {e}", self.root.display());
            }
        }
        // (Only when empty: the hidden folder at the top of a disk goes too.)
        if let Some(p) = self.root.parent() {
            let _ = std::fs::remove_dir(p);
        }
    }
}

#[derive(Debug)]
struct Nested;
impl std::fmt::Display for Nested {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the folder holds repositories of its own")
    }
}
impl std::error::Error for Nested {}

impl WorkCopy {
    /// The folder it is a copy of.
    pub fn main(&self) -> &Path {
        &self.all.main
    }

    pub fn copies(&self) -> &Arc<Copies> {
        &self.all
    }

    /// What became of the work: call it when the member has stopped. (Waits
    /// for a merge that is being written.) Work that isn't in the work folder
    /// is written to `patch_to`.
    pub fn end(&self, patch_to: &Path) -> End {
        let (done, conflicts, error) = {
            let _g = lock(&self.all.lock);
            let st = lock(&self.state);
            (st.done.clone(), st.conflicts.clone(), st.error.clone())
        };
        if let Some(Merge::Done { files, left }) = done {
            return End::Merged { files, left };
        }
        let (saved, files) = match self.patch() {
            Ok(None) => return End::Kept { aside: Aside::Nothing, files: vec![], conflicts, error },
            Ok(Some((patch, files))) => {
                let dir = patch_to.parent().unwrap_or(patch_to);
                (std::fs::create_dir_all(dir).and_then(|()| std::fs::write(patch_to, patch)).map_err(anyhow::Error::from), files)
            }
            Err(e) => (Err(e), vec![]),
        };
        let aside = match saved {
            Ok(()) => Aside::Patch(patch_to.to_path_buf()),
            Err(e) => {
                tracing::warn!("no patch of a member's work, its copy stays: {e:#}");
                let _ = std::fs::remove_file(patch_to);
                self.all.stay.store(true, Ordering::Relaxed);
                Aside::Copy(self.dir.clone())
            }
        };
        End::Kept { aside, files, conflicts, error }
    }

    /// `text` as it reads in the copy: the work folder's path becomes the copy's.
    pub fn into_copy(&self, text: &str) -> String {
        let (main, copy) = (self.all.main.to_string_lossy(), self.dir.to_string_lossy());
        let text = swap_path(text, &main, &copy);
        // People and models also write `~/project`.
        match dirs::home_dir().and_then(|h| self.all.main.strip_prefix(&h).ok().map(|r| format!("~/{}", r.display()))) {
            Some(short) if short.len() > 2 => swap_path(&text, &short, &copy),
            _ => text,
        }
    }

    /// `text` as it reads in the work folder (the copy is gone afterwards).
    pub fn out_of_copy(&self, text: &str) -> String {
        swap_path(text, &self.dir.to_string_lossy(), &self.all.main.to_string_lossy())
    }

    /// Bring what the member changed into the work folder (see the module docs).
    pub fn merge(&self) -> anyhow::Result<Merge> {
        let r = self.try_merge();
        if let Err(e) = &r {
            lock(&self.state).error = Some(format!("{e:#}"));
        }
        r
    }

    fn try_merge(&self) -> anyhow::Result<Merge> {
        let _g = lock(&self.all.lock);
        let mut st = lock(&self.state);
        let unsettled: Vec<String> = st.conflicts.iter().filter(|p| has_marks(&self.dir.join(p))).cloned().collect();
        if !unsettled.is_empty() {
            return Ok(Merge::Conflict { files: unsettled });
        }
        let copy = self.all.store(&self.dir, &self.index)?;
        let (mine, _) = copy.tree()?;
        let main = self.all.store(&self.all.main, &self.all.root.join("main.index"))?;
        let (now, _) = main.tree()?;
        let changes = diff(&copy, &st.base, &mine)?;
        let theirs: HashMap<String, Change> = diff(&copy, &st.base, &now)?.into_iter().map(|c| (c.path.clone(), c)).collect();
        // Decide everything before anything is written.
        let mut take: Vec<(&Change, Option<Vec<u8>>)> = vec![];
        let mut conflicts: Vec<(String, Option<Vec<u8>>)> = vec![];
        let mut mixed: Vec<(String, Vec<u8>)> = vec![];
        for c in &changes {
            let Some(t) = theirs.get(&c.path) else {
                take.push((c, None));
                continue;
            };
            if t.new == c.new {
                continue;
            }
            match merge_file(&copy, &self.all.root, c, t)? {
                Some((text, true)) => {
                    mixed.push((c.path.clone(), text.clone()));
                    take.push((c, Some(text)));
                }
                Some((text, false)) => conflicts.push((c.path.clone(), Some(text))),
                None => conflicts.push((c.path.clone(), None)),
            }
        }
        if !conflicts.is_empty() {
            // The member's copy gets the others' work; the work folder stays as it is.
            let own: std::collections::HashSet<&str> = changes.iter().map(|c| c.path.as_str()).collect();
            for t in theirs.values().filter(|t| !own.contains(t.path.as_str())) {
                let (from, to) = (self.all.main.join(&t.path), self.dir.join(&t.path));
                if t.new.is_some() {
                    put(&from, &to)?;
                } else {
                    delete(&to, &self.dir)?;
                }
            }
            for (path, text) in mixed.iter().map(|(p, t)| (p, Some(t))).chain(conflicts.iter().map(|(p, t)| (p, t.as_ref()))) {
                if let Some(text) = text {
                    write(&self.dir.join(path), text)?;
                }
            }
            st.base = now;
            st.conflicts = conflicts.into_iter().map(|(p, _)| p).collect();
            return Ok(Merge::Conflict { files: st.conflicts.clone() });
        }
        let mut undo = Undo::new(self.all.root.join("undo"));
        let applied = take.iter().try_for_each(|(c, text)| {
            let to = self.all.main.join(&c.path);
            undo.keep(&to)?;
            match (text, &c.new) {
                (Some(t), _) => write(&to, t),
                (None, Some(_)) => put(&self.dir.join(&c.path), &to),
                (None, None) => delete(&to, &self.all.main),
            }
        });
        if let Err(e) = applied {
            undo.roll_back();
            return Err(e.context("write the merged files"));
        }
        let mut files: Vec<String> = take.iter().map(|(c, _)| c.path.clone()).collect();
        let mut left = vec![];
        for p in loose_files(&copy)? {
            let Some(at) = stamp(&self.dir.join(&p)) else { continue };
            let start = st.loose.get(&p);
            if start.is_some_and(|(s, _)| *s == at) {
                continue;
            }
            let to = self.all.main.join(&p);
            if stamp(&to) == start.and_then(|(_, m)| *m) {
                put(&self.dir.join(&p), &to)?;
                files.push(p);
            } else {
                left.push(p);
            }
        }
        let done = Merge::Done { files, left };
        st.conflicts = vec![];
        st.done = Some(done.clone());
        Ok(done)
    }

    /// The member's changes as a patch, for what was not merged. None: it changed nothing.
    fn patch(&self) -> anyhow::Result<Option<(Vec<u8>, Vec<String>)>> {
        let _g = lock(&self.all.lock);
        let st = lock(&self.state);
        let copy = self.all.store(&self.dir, &self.index)?;
        let (mine, _) = copy.tree()?;
        let files: Vec<String> = diff(&copy, &st.base, &mine)?.into_iter().map(|c| c.path).collect();
        if files.is_empty() {
            return Ok(None);
        }
        Ok(Some((copy.git_raw(["diff", "--binary", "--no-color", "--no-ext-diff", &st.base, &mine])?, files)))
    }
}

/// Replace the folder path `from` by `to` where it stands as a whole
/// (`/a/site/x`, not `/a/site-old` or `/b/a/site`).
fn swap_path(text: &str, from: &str, to: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find(from) {
        let (before, after) = (&rest[..i], &rest[i + from.len()..]);
        let mut next = after.chars();
        let ends = match next.next() {
            Some('.') => !next.next().is_some_and(word),
            Some(c) => !word(c),
            None => true,
        };
        let starts = !before.chars().next_back().or(out.chars().next_back()).is_some_and(|c| word(c) || matches!(c, '.' | '~'));
        out.push_str(before);
        out.push_str(if ends && starts { to } else { from });
        rest = after;
    }
    out.push_str(rest);
    out
}

/// Changed paths between two trees (a rename is a deletion and a new file).
fn diff(git: &CheckpointStore, from: &str, to: &str) -> anyhow::Result<Vec<Change>> {
    let raw = git.git_raw(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", from, to])?;
    let mut out = vec![];
    let mut parts = raw.split(|b| *b == 0).filter(|p| !p.is_empty());
    while let (Some(head), Some(path)) = (parts.next(), parts.next()) {
        let head = String::from_utf8_lossy(head);
        let f: Vec<&str> = head.trim_start_matches(':').split(' ').collect();
        if f.len() < 5 {
            bail!("unexpected diff line {head:?}");
        }
        let side = |mode: &str, id: &str| (mode != "000000").then(|| (mode.to_string(), id.to_string()));
        out.push(Change { path: String::from_utf8(path.to_vec()).context("a file name that isn't UTF-8")?, old: side(f[0], f[2]), new: side(f[1], f[3]) });
    }
    Ok(out)
}

/// Merge one file both sides changed: the text, and whether it went without
/// conflict. None: it can't be merged by line (deleted on a side, binary, a link).
fn merge_file(git: &CheckpointStore, tmp: &Path, mine: &Change, theirs: &Change) -> anyhow::Result<Option<(Vec<u8>, bool)>> {
    let regular = |s: &Option<(String, String)>| s.as_ref().filter(|(m, _)| m.starts_with("100")).map(|(_, id)| id.clone());
    let (Some(a), Some(b)) = (regular(&mine.new), regular(&theirs.new)) else { return Ok(None) };
    let mut files = vec![];
    for (n, id) in [("yours", Some(a)), ("base", regular(&mine.old)), ("latest", Some(b))] {
        let p = tmp.join(format!("merge-{n}"));
        std::fs::write(&p, id.map(|id| git.git_raw(["cat-file", "blob", &id])).transpose()?.unwrap_or_default())?;
        files.push(p);
    }
    let out = git.base_command().args(["merge-file", "-p", "-L", "yours", "-L", "before", "-L", "latest"]).args(&files).stdout(Stdio::piped()).stderr(Stdio::piped()).output()?;
    match out.status.code() {
        Some(0) => Ok(Some((out.stdout, true))),
        // The number of conflicts; 255 is an error (a binary file).
        Some(n) if n < 128 => Ok(Some((out.stdout, false))),
        _ => Ok(None),
    }
}

fn has_marks(p: &Path) -> bool {
    std::fs::read(p).is_ok_and(|b| b.split(|c| *c == b'\n').any(|l| l.starts_with(MARK_YOURS.as_bytes())))
}

/// Files the repository leaves out one by one (ignored, too large), not whole folders.
fn loose_files(git: &CheckpointStore) -> anyhow::Result<Vec<String>> {
    let out = git.git_raw(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])?;
    Ok(out
        .split(|b| *b == 0)
        .filter_map(|p| String::from_utf8(p.to_vec()).ok())
        .filter(|p| !p.is_empty() && !p.ends_with('/') && !p.ends_with(".DS_Store"))
        .collect())
}

fn beside(p: &Path) -> anyhow::Result<PathBuf> {
    let dir = p.parent().context("no parent folder")?;
    std::fs::create_dir_all(dir)?;
    Ok(dir.join(format!(".prism-{}.tmp", uuid::Uuid::new_v4().simple())))
}

/// Write `text` to `to` in one step, keeping an existing file's permissions.
fn write(to: &Path, text: &[u8]) -> anyhow::Result<()> {
    let tmp = beside(to)?;
    let r = std::fs::write(&tmp, text).and_then(|()| {
        if let Ok(m) = std::fs::metadata(to) {
            std::fs::set_permissions(&tmp, m.permissions())?;
        }
        std::fs::rename(&tmp, to)
    });
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r.with_context(|| format!("write {}", to.display()))
}

/// `from` (a file or a link) in place of `to`, in one step.
fn put(from: &Path, to: &Path) -> anyhow::Result<()> {
    let tmp = beside(to)?;
    let r = copy_file(from, &tmp).and_then(|()| std::fs::rename(&tmp, to));
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r.with_context(|| format!("copy {} to {}", from.display(), to.display()))
}

/// Delete a file and the folders it leaves empty (not `root`).
fn delete(p: &Path, root: &Path) -> anyhow::Result<()> {
    match std::fs::remove_file(p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e).with_context(|| format!("delete {}", p.display())),
        _ => {}
    }
    let mut dir = p.parent();
    while let Some(d) = dir.filter(|d| *d != root && d.starts_with(root)) {
        if std::fs::remove_dir(d).is_err() {
            break;
        }
        dir = d.parent();
    }
    Ok(())
}

/// What the work folder had before a merge, to put back when writing fails halfway.
struct Undo {
    dir: PathBuf,
    kept: Vec<(PathBuf, Option<PathBuf>)>,
}

impl Undo {
    fn new(dir: PathBuf) -> Self {
        let _ = std::fs::remove_dir_all(&dir);
        Self { dir, kept: vec![] }
    }
    fn keep(&mut self, p: &Path) -> anyhow::Result<()> {
        let old = if p.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
            let to = self.dir.join(self.kept.len().to_string());
            put(p, &to)?;
            Some(to)
        } else {
            None
        };
        self.kept.push((p.to_path_buf(), old));
        Ok(())
    }
    fn roll_back(self) {
        for (p, old) in self.kept.into_iter().rev() {
            let r = match old {
                Some(o) => put(&o, &p).is_ok(),
                None => !p.is_file() || std::fs::remove_file(&p).is_ok(),
            };
            if !r {
                tracing::warn!("could not put back {}", p.display());
            }
        }
    }
}

fn copy_file(from: &Path, to: &Path) -> std::io::Result<()> {
    let m = from.symlink_metadata()?;
    if m.file_type().is_symlink() {
        let target = std::fs::read_link(from)?;
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, to);
        #[cfg(windows)]
        return if from.is_dir() { std::os::windows::fs::symlink_dir(target, to) } else { std::os::windows::fs::symlink_file(target, to) };
    }
    std::fs::copy(from, to).map(|_| ())
}

/// The whole folder, hidden files and dependencies included. A `.git` that is
/// a file points at the real repository (a worktree): left out, so nothing in
/// the copy can touch that.
fn copy_folder(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        if e.file_name() == ".git" && !e.file_type()?.is_dir() {
            continue;
        }
        let (a, b) = (e.path(), to.join(e.file_name()));
        if !clone(&a, &b) {
            // (A clone that failed halfway leaves nothing.)
            copy_any(&a, &b)?;
        }
    }
    Ok(())
}

fn copy_any(from: &Path, to: &Path) -> std::io::Result<()> {
    let t = from.symlink_metadata()?.file_type();
    if t.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)? {
            let e = e?;
            copy_any(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else if t.is_file() || t.is_symlink() {
        copy_file(from, to)
    } else {
        Ok(()) // a socket or a pipe
    }
}

/// Clone a file or a folder with all it holds (macOS, on one APFS volume).
#[cfg(target_os = "macos")]
fn clone(from: &Path, to: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let c = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes());
    let (Ok(a), Ok(b)) = (c(from), c(to)) else { return false };
    const CLONE_NOFOLLOW: u32 = 1;
    // SAFETY: both are valid NUL-terminated paths that outlive the call.
    unsafe { libc::clonefile(a.as_ptr(), b.as_ptr(), CLONE_NOFOLLOW) == 0 }
}
#[cfg(not(target_os = "macos"))]
fn clone(_from: &Path, _to: &Path) -> bool {
    false
}

/// Where the copies go, and whether copying there is free (a clone): Prism's
/// folder; a hidden folder at the top of the disk the work folder is on, when
/// only that allows clones.
fn place_for(main: &Path, home: &Path) -> Option<(PathBuf, bool)> {
    let ours = home.join("parallel");
    std::fs::create_dir_all(&ours).ok()?;
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        let dev = |p: &Path| p.metadata().map(|m| m.dev()).ok();
        let disk = dev(main)?;
        if dev(&ours) == Some(disk) {
            return Some((ours.clone(), clones(&ours)));
        }
        let up: Vec<&Path> = main.ancestors().skip(1).take_while(|a| dev(a) == Some(disk)).collect();
        if let Some(there) = up.iter().rev().map(|a| a.join(".prism-parallel")).find(|p| std::fs::create_dir_all(p).is_ok()) {
            if clones(&there) {
                return Some((there, true));
            }
            let _ = std::fs::remove_dir(&there);
        }
    }
    let _ = main;
    Some((ours, false))
}

/// Whether this folder's disk can clone files.
#[cfg(target_os = "macos")]
fn clones(dir: &Path) -> bool {
    let (a, b) = (dir.join(format!(".probe-{}", uuid::Uuid::new_v4().simple())), dir.join(format!(".probe-{}", uuid::Uuid::new_v4().simple())));
    let ok = std::fs::write(&a, b"x").is_ok() && clone(&a, &b);
    let _ = std::fs::remove_file(&a);
    let _ = std::fs::remove_file(&b);
    ok
}

/// Bytes a plain copy takes. None: over [`MAX_PLAIN_BYTES`].
fn plain_size(dir: &Path) -> Option<u64> {
    let mut total = 0u64;
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        for e in std::fs::read_dir(&d).ok()?.flatten() {
            let Ok(m) = e.path().symlink_metadata() else { continue };
            if m.is_dir() {
                todo.push(e.path());
            } else {
                // (A block at least: many small files add up.)
                total += m.len().max(4096);
                if total > MAX_PLAIN_BYTES {
                    return None;
                }
            }
        }
    }
    Some(total)
}

#[cfg(unix)]
#[allow(clippy::unnecessary_cast)] // the field types differ between systems
fn free_space(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let p = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: a zeroed statvfs is valid to be filled in; the path outlives the call.
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        (libc::statvfs(p.as_ptr(), &mut s) == 0).then(|| s.f_bavail as u64 * s.f_frsize as u64)
    }
}
#[cfg(not(unix))]
fn free_space(_dir: &Path) -> Option<u64> {
    None
}

/// Remove copies a crash left behind.
fn sweep(place: &Path) {
    let Ok(rd) = std::fs::read_dir(place) else { return };
    for e in rd.flatten() {
        let ours = e.file_name().to_str().is_some_and(|n| n.len() == 32 && n.bytes().all(|b| b.is_ascii_hexdigit()));
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > STALE);
        if ours && old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct T {
        main: PathBuf,
        copies: Vec<Arc<WorkCopy>>,
        _tmp: tempfile::TempDir,
    }

    fn save(dir: &Path, name: &str, text: &str) {
        let p = dir.join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn load(dir: &Path, name: &str) -> String {
        std::fs::read_to_string(dir.join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn two(files: &[(&str, &str)]) -> T {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("site");
        for (n, t) in files {
            save(&main, n, t);
        }
        let copies = Copies::make(&main, &["Coder".into(), "助手".into()], &tmp.path().join("home")).unwrap();
        T { main: main.canonicalize().unwrap(), copies, _tmp: tmp }
    }

    const PAGE: &str = "title\n\none\ntwo\nthree\nfour\nfive\nsix\nseven\nend\n";

    #[test]
    fn different_files_and_different_places_come_together() {
        let t = two(&[("page.txt", PAGE), ("old.txt", "x"), ("node_modules/a/index.js", "dep"), (".gitignore", "dist/\n.env\n"), (".env", "A=1")]);
        let (a, b) = (&t.copies[0], &t.copies[1]);
        assert!(a.dir.ends_with("site") && a.dir != b.dir);
        assert_eq!((load(&a.dir, "node_modules/a/index.js"), load(&b.dir, ".env")), ("dep".into(), "A=1".into()), "dependencies and ignored files are there");
        save(&a.dir, "page.txt", &PAGE.replace("title", "Title"));
        save(&a.dir, "new/deep.txt", "new");
        std::fs::remove_file(a.dir.join("old.txt")).unwrap();
        save(&a.dir, "dist/out.js", "built");
        save(&b.dir, "page.txt", &PAGE.replace("end", "The end"));
        save(&b.dir, ".env", "A=1\nB=2");
        // The work folder is untouched while they work.
        assert_eq!(load(&t.main, "page.txt"), PAGE);
        let Merge::Done { mut files, left } = a.merge().unwrap() else { panic!() };
        files.sort();
        assert_eq!((files, left), (vec!["new/deep.txt".into(), "old.txt".into(), "page.txt".into()], vec![]));
        let Merge::Done { files, .. } = b.merge().unwrap() else { panic!() };
        assert_eq!(files, ["page.txt", ".env"]);
        assert_eq!(load(&t.main, "page.txt"), PAGE.replace("title", "Title").replace("end", "The end"));
        assert_eq!((load(&t.main, "new/deep.txt"), load(&t.main, ".env")), ("new".into(), "A=1\nB=2".into()));
        assert!(!t.main.join("old.txt").exists() && !t.main.join("dist").exists() && !t.main.join(".git").exists());
        let root = a.copies().root.clone();
        a.copies().remove();
        assert!(!root.exists());
    }

    #[test]
    fn the_same_place_waits_for_the_member() {
        let t = two(&[("page.txt", PAGE), ("other.txt", "o\n")]);
        let (a, b) = (&t.copies[0], &t.copies[1]);
        save(&a.dir, "page.txt", &PAGE.replace("one", "ONE by a"));
        save(&a.dir, "other.txt", "o by a\n");
        save(&b.dir, "page.txt", &PAGE.replace("one", "one by b"));
        save(&b.dir, "mine.txt", "b\n");
        assert!(matches!(a.merge().unwrap(), Merge::Done { .. }));
        assert_eq!(b.merge().unwrap(), Merge::Conflict { files: vec!["page.txt".into()] });
        // Nothing of b's is in the work folder; b's copy has a's work and the marks.
        assert!(load(&t.main, "page.txt").contains("ONE by a") && !t.main.join("mine.txt").exists());
        let marked = load(&b.dir, "page.txt");
        assert!(marked.contains("<<<<<<< yours\none by b\n") && marked.contains("ONE by a\n>>>>>>> latest"), "{marked}");
        assert_eq!((load(&b.dir, "other.txt"), load(&b.dir, "mine.txt")), ("o by a\n".into(), "b\n".into()));
        // Not settled yet: still a conflict, and the copy keeps what it has.
        assert_eq!(b.merge().unwrap(), Merge::Conflict { files: vec!["page.txt".into()] });
        assert_eq!(load(&b.dir, "page.txt"), marked);
        save(&b.dir, "page.txt", &PAGE.replace("one", "ONE by a and b"));
        assert!(matches!(b.merge().unwrap(), Merge::Done { .. }));
        assert_eq!((load(&t.main, "page.txt"), load(&t.main, "mine.txt")), (PAGE.replace("one", "ONE by a and b"), "b\n".into()));
    }

    #[test]
    fn deleted_here_changed_there_and_binaries_are_conflicts_too() {
        let t = two(&[("page.txt", PAGE), ("same.txt", "s\n")]);
        std::fs::write(t.main.join("x"), b"").unwrap();
        let (a, b) = (&t.copies[0], &t.copies[1]);
        std::fs::remove_file(a.dir.join("page.txt")).unwrap();
        std::fs::write(a.dir.join("pic.bin"), b"\0\x01a").unwrap();
        save(&a.dir, "same.txt", "both\n");
        save(&b.dir, "page.txt", "rewritten\n");
        std::fs::write(b.dir.join("pic.bin"), b"\0\x01b").unwrap();
        save(&b.dir, "same.txt", "both\n");
        assert!(matches!(a.merge().unwrap(), Merge::Done { .. }));
        let Merge::Conflict { mut files } = b.merge().unwrap() else { panic!() };
        files.sort();
        assert_eq!(files, ["page.txt", "pic.bin"], "the same change on both sides is none");
        // b's own versions stay in its copy; merging again takes b's word for it.
        assert_eq!(load(&b.dir, "page.txt"), "rewritten\n");
        let (patch, of) = b.patch().unwrap().unwrap();
        assert!(of.len() == 2 && String::from_utf8_lossy(&patch).contains("+rewritten"));
        assert!(matches!(b.merge().unwrap(), Merge::Done { .. }));
        assert_eq!(load(&t.main, "page.txt"), "rewritten\n");
        assert!(matches!(b.end(&t.main.join("x.patch")), End::Merged { .. }));
    }

    #[test]
    fn the_persons_own_edit_meanwhile_is_kept() {
        let t = two(&[("page.txt", PAGE), (".gitignore", ".env\n"), (".env", "A=1")]);
        let a = &t.copies[0];
        save(&t.main, "page.txt", &PAGE.replace("end", "end, says the person"));
        save(&t.main, ".env", "A=person");
        save(&a.dir, "page.txt", &PAGE.replace("title", "Title"));
        save(&a.dir, ".env", "A=member");
        assert_eq!(a.merge().unwrap(), Merge::Done { files: vec!["page.txt".into()], left: vec![".env".into()] });
        assert_eq!(load(&t.main, "page.txt"), PAGE.replace("title", "Title").replace("end", "end, says the person"));
        assert_eq!(load(&t.main, ".env"), "A=person");
    }

    #[test]
    fn a_merge_that_fails_halfway_puts_everything_back() {
        let t = two(&[("a.txt", "a\n")]);
        let a = &t.copies[0];
        save(&a.dir, "a.txt", "changed\n");
        save(&a.dir, "b/c.txt", "new\n");
        // A folder where the member's file should go (made meanwhile, empty: git doesn't see it).
        std::fs::create_dir_all(t.main.join("b/c.txt")).unwrap();
        assert!(a.merge().is_err());
        assert_eq!(load(&t.main, "a.txt"), "a\n");
        let to = t.main.with_file_name("kept").join("a.patch");
        let End::Kept { aside, error: Some(_), .. } = a.end(&to) else { panic!("the work is still there to keep") };
        assert_eq!(aside, Aside::Patch(to.clone()));
        assert!(std::fs::read_to_string(&to).unwrap().contains("+changed"));
        // Nowhere to write a patch: the copy itself stays.
        let End::Kept { aside, .. } = a.end(&t.main.join("a.txt/a.patch")) else { panic!() };
        assert_eq!(aside, Aside::Copy(a.dir.clone()));
        a.copies().remove();
        assert_eq!(load(&a.dir, "a.txt"), "changed\n");
        assert_eq!(load(&t.main, "a.txt"), "a\n");
    }

    #[test]
    fn repositories_inside_mean_one_after_another() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("site");
        save(&main, "a.txt", "a");
        save(&main, "lib/x/.git/HEAD", "ref: refs/heads/main");
        assert_eq!(Copies::make(&main, &["a".into(), "b".into()], &tmp.path().join("home")).err(), Some(Why::Nested));
        assert!(!tmp.path().join("home/parallel").exists(), "nothing is left behind");
    }

    #[test]
    fn paths_are_swapped_whole() {
        let s = |t: &str| swap_path(t, "/a/site", "/c/1/site");
        assert_eq!(s("see /a/site/x.rs, `/a/site` and /a/site."), "see /c/1/site/x.rs, `/c/1/site` and /c/1/site.");
        assert_eq!(s("/a/site的檔案"), "/c/1/site的檔案");
        for same in ["/a/site-old/x", "/a/site2", "/a/site.bak/x", "/b/a/site/x", "~/a/site"] {
            assert_eq!(s(same), same);
        }
    }

    #[test]
    fn a_worktrees_git_file_stays_out_of_the_copy() {
        let t = two(&[("a.txt", "a"), (".git", "gitdir: /somewhere/real\n")]);
        assert!(!t.copies[0].dir.join(".git").exists());
        save(&t.copies[0].dir, "a.txt", "b");
        assert!(matches!(t.copies[0].merge().unwrap(), Merge::Done { .. }));
        assert_eq!(load(&t.main, ".git"), "gitdir: /somewhere/real\n");
    }

    /// Times for a real folder: `COPY_OF=<folder> COPY_HOME=<home> cargo test … real_folder -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_folder() {
        let (main, home) = (PathBuf::from(std::env::var("COPY_OF").unwrap()), PathBuf::from(std::env::var("COPY_HOME").unwrap()));
        let t = std::time::Instant::now();
        let r = Copies::make(&main, &["a".into(), "b".into()], &home);
        println!("copies: {:?} {:?}", t.elapsed(), r.as_ref().map(|c| c[0].dir.clone()));
        let Ok(c) = r else { return };
        save(&c[0].dir, "prism-new.txt", "x");
        save(&c[1].dir, "prism-new.txt", "y");
        let t = std::time::Instant::now();
        // (Nothing is merged into the real folder: only compared.)
        println!("patch: {:?} {:?}", c[0].patch().map(|p| p.map(|p| p.1)), t.elapsed());
        let t = std::time::Instant::now();
        c[0].copies().remove();
        println!("remove: {:?}", t.elapsed());
    }
}

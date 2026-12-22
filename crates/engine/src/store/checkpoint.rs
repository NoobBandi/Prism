//! Workspace checkpoints in a hidden git repository (shadow git dir under
//! `$PRISM_HOME/checkpoints/<workspace-hash>`), never touching the user's own `.git`.
//! (owned by tools/policy implementer)
//!
//! ## Implementation choice: `git` CLI, not `gix`
//! The plan names `gix`, but gix's worktree status/checkout/index-writing
//! support is still partial and pulls in a large dependency tree. We drive the
//! system `git` binary with `--git-dir=<shadow> --work-tree=<workspace>`
//! instead: it is battle-tested, honours `.gitignore` exactly like the user
//! expects, and is installed on essentially every developer machine. If `git`
//! is missing, `open` fails and the agent loop simply runs without checkpoints.
//!
//! ## Behaviour
//! - Excluded from snapshots: `.git` (always), anything the workspace's
//!   `.gitignore` files ignore, `target/`, `node_modules/` and a few other
//!   build/cache directories (see [`DEFAULT_EXCLUDES`]), and nested git
//!   repositories (directories containing their own `.git`; git cannot add
//!   their contents without touching them).
//! - `snapshot` always creates a commit (`--allow-empty`), so every call
//!   returns a fresh checkpoint id even when nothing changed.
//! - `restore` rewrites tracked files from the snapshot, recreates deleted
//!   ones and removes files created since (only if they are not ignored under
//!   the restored ignore rules). Ignored files are never touched. Restore does
//!   not move the shadow `HEAD`, so later checkpoints stay listed.
//! - Label, turn and timestamp live in the commit message as trailers
//!   (`Prism-Turn:`, `Prism-Created-At:`) and are parsed back by `list`.
//! - All operations are blocking and serialized by a process-wide lock; call
//!   them via `spawn_blocking`.
//!
//! ## Size limits
//! A snapshot copies every file it covers into `$PRISM_HOME`, so it is kept
//! small: a workspace that is a whole drive, the home folder or anything that
//! contains it is refused when the store opens; single files over
//! [`MAX_FILE_BYTES`] are left out of snapshots; and a workspace with more
//! than [`MAX_FILES`] files or [`MAX_TOTAL_BYTES`] in total fails with
//! [`TooLarge`] (the agent then runs without checkpoints). A snapshot that
//! fails removes git's temporary files, so nothing large is left behind.
//!
//! ## Space
//! [`usage`] measures the stores, [`remove_orphans`] deletes those whose work
//! folder no conversation uses any more and [`remove_all`] deletes them all.
//! [`existing`] tells which checkpoint ids of a record can still be restored.
//! A store deleted while a conversation is open is created again at its next
//! snapshot.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

use anyhow::{anyhow, bail, Context};
use prism_protocol::CheckpointInfo;

/// Always-excluded paths (gitignore syntax), in addition to `.gitignore`.
pub const DEFAULT_EXCLUDES: &[&str] = &[
    ".git/",
    "target/",
    "node_modules/",
    ".venv/",
    "__pycache__/",
    ".DS_Store",
    ".gradle/",
    ".next/",
    ".turbo/",
];

/// Files larger than this are left out of snapshots.
pub const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
/// More files than this (after ignores) and the workspace isn't checkpointed.
pub const MAX_FILES: usize = 50_000;
/// More bytes than this (after ignores and left-out large files) and the
/// workspace isn't checkpointed.
pub const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

/// The workspace is too large to checkpoint (see the module docs).
#[derive(Debug)]
pub struct TooLarge {
    pub files: usize,
    pub bytes: u64,
}

impl std::fmt::Display for TooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "the workspace is too large for checkpoints (over {} files or {} MB)",
            MAX_FILES,
            MAX_TOTAL_BYTES / (1024 * 1024)
        )
    }
}

impl std::error::Error for TooLarge {}

const TRAILER_TURN: &str = "Prism-Turn:";
const TRAILER_TIME: &str = "Prism-Created-At:";

/// Serializes all shadow-repo operations in this process (git index locks).
static GIT_LOCK: Mutex<()> = Mutex::new(());

pub struct CheckpointStore {
    workspace: PathBuf,
    git_dir: PathBuf,
    limits: Limits,
    /// An index of its own, when several folders share the git directory
    /// (see `group::copies`).
    index: Option<PathBuf>,
}

/// Size limits for snapshots (see the module docs).
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub file_bytes: u64,
    pub files: usize,
    pub total_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self { file_bytes: MAX_FILE_BYTES, files: MAX_FILES, total_bytes: MAX_TOTAL_BYTES }
    }
}

/// Stable 64-bit FNV-1a hash (std's `DefaultHasher` is not stable across releases).
fn fnv1a64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in data {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Where the shadow repos live: `$PRISM_HOME/checkpoints`.
pub fn default_root() -> PathBuf {
    prism_config::prism_home().join("checkpoints")
}

/// Directory name of the shadow repo of a (canonical) workspace path.
fn store_name(workspace: &Path) -> String {
    format!("{:016x}", fnv1a64(workspace.to_string_lossy().as_bytes()))
}

impl CheckpointStore {
    /// Open (creating if needed) the shadow repo for `workspace`.
    pub fn open(workspace: &Path) -> anyhow::Result<Self> {
        Self::open_at(workspace, &default_root())
    }

    /// Delete the shadow repo of `workspace` (under `$PRISM_HOME`), if any.
    /// For a folder that is about to go away; call it while it still exists.
    pub fn forget(workspace: &Path) {
        let Ok(ws) = workspace.canonicalize() else { return };
        let _ = std::fs::remove_dir_all(default_root().join(store_name(&ws)));
    }

    /// Like [`open`](Self::open) but with an explicit directory holding the
    /// shadow repos (used by tests; avoids depending on `$PRISM_HOME`).
    pub fn open_at(workspace: &Path, shadow_root: &Path) -> anyhow::Result<Self> {
        let workspace = workspace
            .canonicalize()
            .with_context(|| format!("workspace {} is not accessible", workspace.display()))?;
        if !workspace.is_dir() {
            bail!("workspace {} is not a directory", workspace.display());
        }
        if let Some(why) = too_broad(&workspace) {
            bail!("refusing to checkpoint {} ({why})", workspace.display());
        }
        let git_dir = shadow_root.join(store_name(&workspace));
        let store = Self { workspace, git_dir, limits: Limits::default(), index: None };
        let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        store.init()?;
        Ok(store)
    }

    /// One of several folders over one git directory, each with its own index
    /// file (copies of a work folder: their contents are compared).
    pub(crate) fn shared(workspace: PathBuf, git_dir: PathBuf, index: PathBuf) -> anyhow::Result<Self> {
        let store = Self { workspace, git_dir, limits: Limits::default(), index: Some(index) };
        store.init()?;
        Ok(store)
    }

    /// The folder's contents now as a git tree id, and whether it holds
    /// repositories of its own (which are left out).
    pub(crate) fn tree(&self) -> anyhow::Result<(String, bool)> {
        let nested = self.write_excludes()?;
        self.git_raw(["add", "--all"])?;
        Ok((String::from_utf8(self.git_raw(["write-tree"])?)?.trim().to_string(), nested))
    }

    /// Other size limits (tests).
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    /// Canonical workspace root.
    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    /// Location of the shadow git directory.
    pub fn git_dir(&self) -> &Path {
        &self.git_dir
    }

    fn init(&self) -> anyhow::Result<()> {
        if !self.git_dir.join("HEAD").exists() {
            std::fs::create_dir_all(&self.git_dir)
                .with_context(|| format!("create {}", self.git_dir.display()))?;
            self.git_raw(["init", "--quiet"])?;
            for (k, v) in [
                ("core.autocrlf", "false"),
                ("core.safecrlf", "false"),
                ("core.quotepath", "off"),
                ("core.longpaths", "true"),
                ("commit.gpgsign", "false"),
                ("user.name", "Prism"),
                ("user.email", "prism@localhost"),
            ] {
                self.git_raw(["config", k, v])?;
            }
            // Never run the user's global hooks in the shadow repo.
            let hooks = self.git_dir.join("hooks");
            std::fs::create_dir_all(&hooks)?;
            self.git_raw([OsStr::new("config"), OsStr::new("core.hooksPath"), hooks.as_os_str()])?;
            std::fs::write(self.git_dir.join("prism-workspace"), self.workspace.to_string_lossy().as_bytes())?;
        }
        Ok(())
    }

    pub(crate) fn base_command(&self) -> Command {
        let mut c = Command::new("git");
        c.arg("--git-dir").arg(&self.git_dir).arg("--work-tree").arg(&self.workspace);
        c.current_dir(&self.workspace);
        for v in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_NAMESPACE",
            "GIT_CEILING_DIRECTORIES",
            "GIT_COMMON_DIR",
        ] {
            c.env_remove(v);
        }
        if let Some(i) = &self.index {
            c.env("GIT_INDEX_FILE", i);
        }
        c.env("GIT_TERMINAL_PROMPT", "0").env("GIT_OPTIONAL_LOCKS", "0");
        c.stdin(Stdio::null());
        c
    }

    /// Run git with the shadow dir/worktree; return stdout bytes.
    pub(crate) fn git_raw<I, S>(&self, args: I) -> anyhow::Result<Vec<u8>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.git_with_input(args, None)
    }

    fn git_with_input<I, S>(&self, args: I, input: Option<&[u8]>) -> anyhow::Result<Vec<u8>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let args: Vec<std::ffi::OsString> = args.into_iter().map(|a| a.as_ref().to_os_string()).collect();
        let mut cmd = self.base_command();
        cmd.args(&args).stdout(Stdio::piped()).stderr(Stdio::piped());
        if input.is_some() {
            cmd.stdin(Stdio::piped());
        }
        let mut child = cmd.spawn().context("failed to run `git` (is git installed?)")?;
        if let Some(data) = input {
            use std::io::Write;
            let mut stdin = child.stdin.take().unwrap();
            // Write from a thread to avoid pipe deadlocks with large outputs.
            let data = data.to_vec();
            let writer = std::thread::spawn(move || {
                let _ = stdin.write_all(&data);
            });
            let out = child.wait_with_output()?;
            let _ = writer.join();
            return Self::check(&args, out);
        }
        let out = child.wait_with_output()?;
        Self::check(&args, out)
    }

    fn check(args: &[std::ffi::OsString], out: std::process::Output) -> anyhow::Result<Vec<u8>> {
        if out.status.success() {
            Ok(out.stdout)
        } else {
            let a: Vec<String> = args.iter().map(|a| a.to_string_lossy().into_owned()).collect();
            Err(anyhow!("git {} failed: {}", a.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
        }
    }

    /// Rewrite `info/exclude`: defaults, nested git repositories and files
    /// over [`MAX_FILE_BYTES`]. Fails with [`TooLarge`] when what's left is
    /// over [`MAX_FILES`] or [`MAX_TOTAL_BYTES`]. True: there are nested repositories.
    fn write_excludes(&self) -> anyhow::Result<bool> {
        let mut lines: Vec<String> = DEFAULT_EXCLUDES.iter().map(|s| s.to_string()).collect();
        let ws = self.workspace.clone();
        let skip_dirs: HashSet<&str> = DEFAULT_EXCLUDES
            .iter()
            .filter_map(|e| e.strip_suffix('/'))
            .collect();
        let walker = ignore::WalkBuilder::new(&ws)
            .hidden(false)
            .require_git(false)
            .follow_links(false)
            .filter_entry(move |e| {
                let is_dir = e.file_type().is_some_and(|t| t.is_dir());
                !(is_dir && e.file_name().to_str().is_some_and(|n| skip_dirs.contains(n)))
            })
            .build();
        let rel_of = |p: &Path| -> Option<String> {
            p.strip_prefix(&ws).ok().map(|r| escape_gitignore(&r.to_string_lossy().replace('\\', "/")))
        };
        let mut nested: Vec<PathBuf> = Vec::new();
        let (mut files, mut bytes) = (0usize, 0u64);
        for entry in walker.flatten() {
            if entry.depth() == 0 {
                continue;
            }
            let p = entry.path();
            if nested.iter().any(|n| p.starts_with(n)) {
                continue;
            }
            let Some(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                if p.join(".git").exists() {
                    nested.push(p.to_path_buf());
                    if let Some(rel) = rel_of(p) {
                        lines.push(format!("/{rel}/"));
                    }
                }
                continue;
            }
            let size = if ft.is_file() { entry.metadata().map(|m| m.len()).unwrap_or(0) } else { 0 };
            if size > self.limits.file_bytes {
                if let Some(rel) = rel_of(p) {
                    lines.push(format!("/{rel}"));
                }
                continue;
            }
            files += 1;
            bytes += size;
            if files > self.limits.files || bytes > self.limits.total_bytes {
                return Err(TooLarge { files, bytes }.into());
            }
        }
        let info = self.git_dir.join("info");
        std::fs::create_dir_all(&info)?;
        std::fs::write(info.join("exclude"), lines.join("\n") + "\n")?;
        Ok(!nested.is_empty())
    }

    /// Remove what an interrupted or failed git write leaves behind.
    fn remove_temp_files(&self) {
        let objects = self.git_dir.join("objects");
        for dir in [objects.join("pack"), objects.clone()] {
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let name = e.file_name();
                let name = name.to_string_lossy();
                if name.starts_with("tmp_") || name.starts_with("incoming-") {
                    let p = e.path();
                    let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
                }
            }
        }
        let _ = std::fs::remove_file(self.git_dir.join("index.lock"));
    }

    fn has_head(&self) -> bool {
        self.git_raw(["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok()
    }

    /// Snapshot the current workspace state. Blocking; call via spawn_blocking.
    pub fn snapshot(&self, label: &str, turn: u32) -> anyhow::Result<CheckpointInfo> {
        let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // The store was cleared (Settings › General) while this was open.
        self.init()?;
        // Leftovers from a snapshot that was cut short (the app quit, say).
        self.remove_temp_files();
        let r = self.snapshot_locked(label, turn);
        if r.is_err() {
            self.remove_temp_files();
        }
        r
    }

    fn snapshot_locked(&self, label: &str, turn: u32) -> anyhow::Result<CheckpointInfo> {
        self.write_excludes()?;
        self.git_raw(["add", "--all"])?;
        let created_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let label_line = label.lines().next().unwrap_or("").trim();
        let label_line = if label_line.is_empty() { "checkpoint" } else { label_line };
        let msg = format!("{label_line}\n\n{TRAILER_TURN} {turn}\n{TRAILER_TIME} {created_at}\n");
        self.git_with_input(["commit", "--quiet", "--allow-empty", "--no-verify", "--no-gpg-sign", "-F", "-"], Some(msg.as_bytes()))?;
        let id = String::from_utf8(self.git_raw(["rev-parse", "HEAD"])?)?.trim().to_string();
        Ok(CheckpointInfo { id, label: label_line.to_string(), created_at, turn })
    }

    /// What changed in the workspace between two snapshots: a stat line per
    /// file, then the patch, at most `max` characters. Blocking.
    pub fn diff(&self, from: &str, to: &str, max: usize) -> anyhow::Result<String> {
        for id in [from, to] {
            if id.len() < 4 || id.len() > 64 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
                bail!("invalid checkpoint id {id:?}");
            }
        }
        let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let stat = String::from_utf8_lossy(&self.git_raw(["diff", "--stat", "--no-color", from, to])?).into_owned();
        let patch = String::from_utf8_lossy(&self.git_raw(["diff", "--no-color", "--no-ext-diff", from, to])?).into_owned();
        let mut out = format!("{}\n{}", stat.trim_end(), patch);
        if out.chars().count() > max {
            out = out.chars().take(max).collect::<String>() + "\n… (diff cut here)";
        }
        Ok(out)
    }

    /// Restore workspace files to the snapshot (files created later are removed,
    /// ignored files untouched). Blocking.
    pub fn restore(&self, checkpoint_id: &str) -> anyhow::Result<()> {
        let id = checkpoint_id.trim();
        if id.len() < 4 || id.len() > 64 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
            bail!("invalid checkpoint id {checkpoint_id:?}");
        }
        let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let commit = format!("{id}^{{commit}}");
        let full = String::from_utf8(
            self.git_raw(["rev-parse", "--verify", "--quiet", &commit])
                .map_err(|_| anyhow!("unknown checkpoint {id}"))?,
        )?
        .trim()
        .to_string();

        // 1. Current non-ignored files (per current ignore rules).
        self.write_excludes()?;
        self.git_raw(["add", "--all"])?;
        let current = split_z(&self.git_raw(["ls-files", "-z"])?);

        // 2. Snapshot files.
        let snap: HashSet<String> = split_z(&self.git_raw(["ls-tree", "-r", "-z", "--name-only", &full])?).into_iter().collect();

        // 3. Remove files that will be replaced by directories (or vice versa) first,
        //    then write the snapshot into the index and worktree.
        let created: Vec<String> = current.into_iter().filter(|p| !snap.contains(p)).collect();
        let snap_dirs: HashSet<String> = snap
            .iter()
            .flat_map(|s| Path::new(s.as_str()).ancestors().skip(1).map(|a| a.to_string_lossy().replace('\\', "/")))
            .filter(|a| !a.is_empty())
            .collect();
        let blocking: Vec<&String> = created
            .iter()
            .filter(|p| {
                // file `p` must become a directory, or `p` lives under a path that must become a file
                snap_dirs.contains(p.as_str())
                    || Path::new(p.as_str()).ancestors().skip(1).any(|a| snap.contains(&*a.to_string_lossy()))
            })
            .collect();
        for p in &blocking {
            let abs = self.workspace.join(p);
            if std::fs::remove_file(&abs).is_ok() {
                self.prune_empty_dirs(abs.parent());
            }
        }
        self.git_raw(["read-tree", &full])?;
        self.git_raw(["checkout-index", "--all", "--force"])?;

        // 4. Delete files created after the snapshot unless the restored ignore
        //    rules ignore them.
        let candidates: Vec<&String> = created.iter().filter(|p| self.workspace.join(p).symlink_metadata().is_ok()).collect();
        if !candidates.is_empty() {
            let mut input = Vec::new();
            for c in &candidates {
                input.extend_from_slice(c.as_bytes());
                input.push(0);
            }
            // Exit code 1 means "nothing ignored", which is not an error for us.
            let ignored: HashSet<String> = match self.git_with_input(["check-ignore", "-z", "--stdin", "--no-index"], Some(&input)) {
                Ok(out) => split_z(&out).into_iter().collect(),
                Err(_) => HashSet::new(),
            };
            for c in candidates {
                if ignored.contains(c.as_str()) {
                    continue;
                }
                let abs = self.workspace.join(c);
                if std::fs::remove_file(&abs).is_ok() {
                    self.prune_empty_dirs(abs.parent());
                }
            }
        }
        Ok(())
    }

    fn prune_empty_dirs(&self, mut dir: Option<&Path>) {
        while let Some(d) = dir {
            if d == self.workspace || !d.starts_with(&self.workspace) {
                break;
            }
            if std::fs::remove_dir(d).is_err() {
                break; // not empty (or not removable)
            }
            dir = d.parent();
        }
    }

    /// All checkpoints, newest first.
    pub fn list(&self) -> anyhow::Result<Vec<CheckpointInfo>> {
        let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        if !self.has_head() {
            return Ok(Vec::new());
        }
        let out = self.git_raw(["log", "-z", "--format=%H%n%B"])?;
        let mut v = Vec::new();
        for rec in out.split(|b| *b == 0) {
            let rec = String::from_utf8_lossy(rec);
            let rec = rec.trim_start_matches('\n');
            if rec.trim().is_empty() {
                continue;
            }
            let mut lines = rec.lines();
            let id = lines.next().unwrap_or("").trim().to_string();
            let label = lines.next().unwrap_or("").trim().to_string();
            let mut turn = 0;
            let mut created_at = String::new();
            for l in lines {
                if let Some(t) = l.strip_prefix(TRAILER_TURN) {
                    turn = t.trim().parse().unwrap_or(0);
                } else if let Some(t) = l.strip_prefix(TRAILER_TIME) {
                    created_at = t.trim().to_string();
                }
            }
            v.push(CheckpointInfo { id, label, created_at, turn });
        }
        Ok(v)
    }
}

/// Space used by the shadow repos (see [`usage`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct Usage {
    /// All stores together.
    pub bytes: u64,
    pub stores: usize,
    /// Stores of work folders no conversation uses any more.
    pub orphan_bytes: u64,
    pub orphan_stores: usize,
}

/// What a cleanup deleted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct Removed {
    pub stores: usize,
    pub bytes: u64,
}

/// The shadow repos under `root` (directories named by a workspace hash).
fn stores(root: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(root) else { return Vec::new() };
    rd.flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| {
            let n = e.file_name();
            let n = n.to_string_lossy();
            n.len() == 16 && n.chars().all(|c| c.is_ascii_hexdigit())
        })
        .map(|e| e.path())
        .collect()
}

/// Bytes of the files under `dir` (links not followed).
fn dir_bytes(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_bytes(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// Whether the store at `dir` belongs to one of `workspaces` (the work
/// folders of the remaining conversations): by its name, or by the folder it
/// recorded when it was created (a folder that no longer exists can't be
/// resolved to its canonical path).
fn owned(dir: &Path, names: &HashSet<String>, paths: &HashSet<String>) -> bool {
    let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if names.contains(&name) {
        return true;
    }
    std::fs::read_to_string(dir.join("prism-workspace")).is_ok_and(|p| paths.contains(p.trim()))
}

/// Store names and paths the given work folders may have used.
fn owners(workspaces: &[PathBuf]) -> (HashSet<String>, HashSet<String>) {
    let (mut names, mut paths) = (HashSet::new(), HashSet::new());
    for w in workspaces {
        for p in [Some(w.clone()), w.canonicalize().ok()].into_iter().flatten() {
            names.insert(store_name(&p));
            paths.insert(p.to_string_lossy().into_owned());
        }
    }
    (names, paths)
}

/// Space used under `root`; stores that belong to none of `workspaces` are
/// counted as orphans. Blocking (walks the stores).
pub fn usage(root: &Path, workspaces: &[PathBuf]) -> Usage {
    let (names, paths) = owners(workspaces);
    let mut u = Usage::default();
    for dir in stores(root) {
        let b = dir_bytes(&dir);
        u.bytes += b;
        u.stores += 1;
        if !owned(&dir, &names, &paths) {
            u.orphan_bytes += b;
            u.orphan_stores += 1;
        }
    }
    u
}

/// Delete the stores under `root` that belong to none of `workspaces`. Blocking.
pub fn remove_orphans(root: &Path, workspaces: &[PathBuf]) -> Removed {
    let (names, paths) = owners(workspaces);
    remove_where(root, |dir| !owned(dir, &names, &paths))
}

/// Delete every store under `root`: no checkpoint can be restored after this. Blocking.
pub fn remove_all(root: &Path) -> Removed {
    remove_where(root, |_| true)
}

fn remove_where(root: &Path, pick: impl Fn(&Path) -> bool) -> Removed {
    // Not while a snapshot or a restore runs.
    let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut r = Removed::default();
    for dir in stores(root).into_iter().filter(|d| pick(d)) {
        let b = dir_bytes(&dir);
        if std::fs::remove_dir_all(&dir).is_ok() {
            r.stores += 1;
            r.bytes += b;
        }
    }
    r
}

/// Which of `ids` (checkpoints of a conversation in `workspace`) are still in
/// its store under `root`. Never creates a store. Blocking.
pub fn existing(workspace: &Path, root: &Path, ids: &[String]) -> HashSet<String> {
    let ids: Vec<&String> = ids
        .iter()
        .filter(|id| (4..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit()))
        .collect();
    let Ok(ws) = workspace.canonicalize() else { return HashSet::new() };
    let git_dir = root.join(store_name(&ws));
    if ids.is_empty() || !git_dir.join("HEAD").exists() {
        return HashSet::new();
    }
    let store = CheckpointStore { workspace: ws, git_dir, limits: Limits::default(), index: None };
    let input: String = ids.iter().map(|id| format!("{id}^{{commit}}\n")).collect();
    let _g = GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(out) = store.git_with_input(["cat-file", "--batch-check=%(objecttype)"], Some(input.as_bytes())) else {
        return HashSet::new();
    };
    // One answer line per id, in order: `commit`, or `<id>^{commit} missing`.
    String::from_utf8_lossy(&out)
        .lines()
        .zip(ids)
        .filter(|(line, _)| line.trim() == "commit")
        .map(|(_, id)| id.to_string())
        .collect()
}

/// Why `workspace` is too broad to checkpoint: the filesystem root, a drive
/// (a mount point, such as `/Volumes/Data`), the home folder or a folder that
/// contains it.
fn too_broad(workspace: &Path) -> Option<&'static str> {
    let Some(parent) = workspace.parent() else { return Some("filesystem root") };
    if let Some(home) = dirs::home_dir().and_then(|h| h.canonicalize().ok()) {
        if home == workspace {
            return Some("home folder");
        }
        if home.starts_with(workspace) {
            return Some("contains the home folder");
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (workspace.metadata(), parent.metadata()) {
            if a.dev() != b.dev() {
                return Some("a whole drive");
            }
        }
    }
    #[cfg(windows)]
    {
        // `D:\` has no parent; a mounted folder is rare enough to leave.
        let _ = parent;
    }
    None
}

fn split_z(out: &[u8]) -> Vec<String> {
    out.split(|b| *b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect()
}

fn escape_gitignore(p: &str) -> String {
    let mut s = String::with_capacity(p.len());
    for c in p.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '!' | '#' | '\\') {
            s.push('\\');
        }
        s.push(c);
    }
    s
}

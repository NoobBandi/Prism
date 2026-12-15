//! OS sandbox for the agent's commands (`shell`, including background
//! processes).
//!
//! With `[sandbox] mode = "workspace_write"` (the default) a command can read
//! everything, but write only in the conversation's folder, its git
//! repository (not the hooks or config), the temp folders and the caches that
//! build tools fill (cargo, npm, pip ...), plus `writable_roots` from the
//! config. Prism's own folder stays read-only, except a scratch conversation's
//! folder inside it. `network = false` leaves only this computer (localhost)
//! reachable.
//!
//! A [`SandboxPolicy`] says what is allowed, independent of the system; a
//! [`Backend`] turns it into the system's rules. Only macOS has a backend
//! for now ([`seatbelt`], `/usr/bin/sandbox-exec`, after OpenAI Codex); on
//! other systems [`backend`] is `None` and commands run as before. A Linux
//! backend (Landlock, bubblewrap) would implement the same trait.
//!
//! A command the sandbox stopped is recognised by [`denial`]: the agent loop
//! then asks the user whether to run it again without the sandbox.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use prism_config::{SandboxConfig, SandboxMode};
use serde_json::{json, Value};

pub mod seatbelt;

/// What a sandboxed command may do. Paths are real paths (symlinks
/// resolved), because that is what the system checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPolicy {
    /// The conversation's folder.
    pub workspace: PathBuf,
    /// Folders (and a few files) commands may write in; the workspace first.
    pub writable_roots: Vec<PathBuf>,
    /// Paths that stay read-only even inside a writable root (git hooks and
    /// config, Prism's own folder). A writable root inside one of them stays
    /// writable (a scratch conversation's folder inside Prism's folder).
    pub read_only: Vec<PathBuf>,
    /// Outside network allowed; when false only localhost can be reached.
    pub network: bool,
}

/// A system mechanism that confines a process to a [`SandboxPolicy`].
pub trait Backend: Send + Sync {
    /// Short name, e.g. `seatbelt`; also given to commands as `PRISM_SANDBOX`.
    fn name(&self) -> &'static str;
    /// The command line that runs `argv` (program first) inside the sandbox.
    fn wrap(&self, policy: &SandboxPolicy, argv: Vec<OsString>) -> Vec<OsString>;
}

/// This system's sandbox, if Prism has one for it.
pub fn backend() -> Option<&'static dyn Backend> {
    #[cfg(target_os = "macos")]
    {
        if Path::new(seatbelt::SANDBOX_EXEC).is_file() {
            return Some(&seatbelt::Seatbelt);
        }
    }
    None
}

/// For Settings: whether commands can be sandboxed here, and how.
pub fn status() -> Value {
    json!({
        "available": backend().is_some(),
        "backend": backend().map(|b| b.name()),
        "platform": std::env::consts::OS,
    })
}

/// The sandbox for commands in `workspace`, or `None` when they run without
/// one (sandbox off, or none on this system).
pub fn policy_for(workspace: &Path, cfg: &SandboxConfig) -> Option<SandboxPolicy> {
    if cfg.mode == SandboxMode::Off {
        return None;
    }
    backend()?;
    Some(SandboxPolicy::workspace_write(workspace, cfg, Places::current()))
}

/// Where things are on this machine. Taken from the process once
/// ([`Places::current`]); tests make their own.
#[derive(Debug, Clone, Default)]
pub struct Places {
    pub home: Option<PathBuf>,
    /// `$PRISM_HOME` (`~/.prism`).
    pub prism_home: Option<PathBuf>,
    /// Temp folders.
    pub temp: Vec<PathBuf>,
    /// Caches of build tools and package managers.
    pub caches: Vec<PathBuf>,
}

impl Places {
    pub fn current() -> &'static Places {
        static PLACES: OnceLock<Places> = OnceLock::new();
        PLACES.get_or_init(|| {
            let home = dirs::home_dir();
            let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
            Places {
                caches: home.as_deref().map(|h| tool_caches(h, env)).unwrap_or_default(),
                home,
                prism_home: Some(prism_config::prism_home()),
                temp: temp_dirs(),
            }
        })
    }
}

#[cfg(target_os = "macos")]
fn temp_dirs() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = vec!["/private/tmp".into(), "/private/var/tmp".into()];
    v.extend(std::env::var_os("TMPDIR").filter(|t| !t.is_empty()).map(PathBuf::from));
    // The per-user temp and cache folders under /var/folders (clang module
    // cache, xcrun and others use the cache one).
    v.extend([libc::_CS_DARWIN_USER_TEMP_DIR, libc::_CS_DARWIN_USER_CACHE_DIR].into_iter().filter_map(confstr));
    v
}

#[cfg(not(target_os = "macos"))]
fn temp_dirs() -> Vec<PathBuf> {
    vec![std::env::temp_dir()]
}

#[cfg(target_os = "macos")]
fn confstr(name: libc::c_int) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut buf = vec![0u8; 1024];
    // SAFETY: the buffer is valid for its length; confstr writes at most that
    // many bytes, NUL included, and returns the length it needed.
    let n = unsafe { libc::confstr(name, buf.as_mut_ptr().cast(), buf.len()) };
    if n == 0 || n > buf.len() {
        return None;
    }
    buf.truncate(n - 1);
    Some(PathBuf::from(OsString::from_vec(buf)))
}

/// Caches that builds and package installs write to, so `cargo build`,
/// `npm install`, `pip install` and the like work inside the sandbox. Tool
/// binaries (`~/.cargo/bin`, `~/.rustup`) are not among them: installing those
/// asks to run without the sandbox.
pub fn tool_caches(home: &Path, env: impl Fn(&str) -> Option<PathBuf>) -> Vec<PathBuf> {
    let cargo = env("CARGO_HOME").unwrap_or_else(|| home.join(".cargo"));
    let mut v = vec![cargo.join("registry"), cargo.join("git")];
    // Cargo's locks and its download tracker (SQLite, with its side files).
    for f in [".package-cache", ".package-cache-mutate", ".global-cache", ".global-cache-journal", ".global-cache-wal", ".global-cache-shm"] {
        v.push(cargo.join(f));
    }
    v.push(env("npm_config_cache").unwrap_or_else(|| home.join(".npm")));
    v.push(env("XDG_CACHE_HOME").unwrap_or_else(|| home.join(".cache")));
    if cfg!(target_os = "macos") {
        // pip, Go's build cache, Yarn, node-gyp, Deno, Playwright ...
        v.push(home.join("Library/Caches"));
        v.push(home.join("Library/pnpm"));
    }
    let gopath = env("GOPATH")
        .and_then(|p| std::env::split_paths(&p).next())
        .unwrap_or_else(|| home.join("go"));
    v.push(env("GOMODCACHE").unwrap_or_else(|| gopath.join("pkg/mod")));
    for d in [".m2/repository", ".gradle/caches", ".gradle/wrapper", ".yarn/berry", ".bun/install/cache", ".pnpm-store"] {
        v.push(home.join(d));
    }
    v
}

impl SandboxPolicy {
    /// Commands may write in `workspace` (and the places above).
    pub fn workspace_write(workspace: &Path, cfg: &SandboxConfig, places: &Places) -> SandboxPolicy {
        let ws = real_path(workspace);
        let mut roots: Vec<PathBuf> = Vec::new();
        let mut read_only: Vec<PathBuf> = Vec::new();
        push_root(&mut roots, ws.clone());
        // The repository the folder is in, so `git commit` works also in a
        // worktree or a subfolder; hooks and config would run code outside
        // the sandbox later, so they stay read-only.
        if let Some((git_dir, common)) = git_dirs(&ws, places.home.as_deref()) {
            for d in [&common, &git_dir] {
                push_root(&mut roots, d.clone());
                for name in ["hooks", "config", "config.worktree"] {
                    push_unique(&mut read_only, d.join(name));
                }
            }
        }
        for p in places.temp.iter().chain(&places.caches) {
            push_root(&mut roots, real_path(p));
        }
        for r in &cfg.writable_roots {
            if let Some(p) = expand_home(r, places.home.as_deref()) {
                push_root(&mut roots, real_path(&p));
            }
        }
        // Prism's folder: settings (this sandbox's included), keys,
        // conversations and checkpoints. Not when it is the work folder itself.
        if let Some(ph) = places.prism_home.as_deref().map(real_path) {
            if ph != ws {
                push_unique(&mut read_only, ph);
            }
        }
        SandboxPolicy { workspace: ws, writable_roots: roots, read_only, network: cfg.network }
    }
}

fn push_unique(v: &mut Vec<PathBuf>, p: PathBuf) {
    if !v.contains(&p) {
        v.push(p);
    }
}

/// Add a writable root unless one already covers it.
fn push_root(roots: &mut Vec<PathBuf>, p: PathBuf) {
    if p.is_absolute() && !roots.iter().any(|r| p.starts_with(r)) {
        roots.push(p);
    }
}

/// `~/x` → `<home>/x`; other relative paths are ignored.
fn expand_home(s: &str, home: Option<&Path>) -> Option<PathBuf> {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix("~/") {
        return home.map(|h| h.join(rest));
    }
    if s == "~" {
        return home.map(Path::to_path_buf);
    }
    Path::new(s).is_absolute().then(|| PathBuf::from(s))
}

/// The real path of `p`; for a path that doesn't exist yet, the real path of
/// its nearest existing parent plus the rest (`/tmp/new` → `/private/tmp/new`).
pub fn real_path(p: &Path) -> PathBuf {
    if let Ok(r) = p.canonicalize() {
        return r;
    }
    let mut rest = Vec::new();
    let mut cur = p;
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            rest.push(name.to_os_string());
        }
        if let Ok(r) = parent.canonicalize() {
            let mut out = r;
            for n in rest.iter().rev() {
                out.push(n);
            }
            return out;
        }
        cur = parent;
    }
    p.to_path_buf()
}

/// The git directory of the repository `ws` is in, and its common directory
/// (they differ in a worktree). Looks up from `ws`, but not into the home
/// folder itself (a dotfiles repository there is not the project's).
fn git_dirs(ws: &Path, home: Option<&Path>) -> Option<(PathBuf, PathBuf)> {
    for dir in ws.ancestors() {
        if Some(dir) == home && dir != ws {
            break;
        }
        let dot = dir.join(".git");
        if dot.is_dir() {
            let g = real_path(&dot);
            return Some((g.clone(), g));
        }
        if dot.is_file() {
            // A worktree or submodule: `gitdir: <path>`.
            let text = std::fs::read_to_string(&dot).ok()?;
            let target = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
            let git_dir = real_path(&dir.join(target));
            let common = std::fs::read_to_string(git_dir.join("commondir"))
                .ok()
                .map(|c| real_path(&git_dir.join(c.trim())))
                .unwrap_or_else(|| git_dir.clone());
            return Some((git_dir, common));
        }
    }
    None
}

/// Lines of a failed command's output that show the sandbox stopped it, or
/// `None` when it doesn't look that way. Like Codex this is a heuristic:
/// writes it refuses fail with EPERM ("Operation not permitted"), and with
/// the network off, lookups and connections fail.
pub fn denial(output: &str, exit_code: Option<i32>, network: bool) -> Option<String> {
    // 126/127: not executable / not found; 0: it worked.
    if matches!(exit_code, Some(0 | 126 | 127)) {
        return None;
    }
    static WRITE: OnceLock<regex::Regex> = OnceLock::new();
    static NET: OnceLock<regex::Regex> = OnceLock::new();
    let write = WRITE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)operation not permitted|\beperm\b|os error 1\)|errno 1\]|read-only file system|sandbox-exec|sandbox_apply|deny\(\d+\)",
        )
        .unwrap()
    });
    let net = NET.get_or_init(|| {
        regex::Regex::new(
            r"(?i)could not resolve host|couldn't resolve host|couldn't connect to server|nodename nor servname|\benotfound\b|\beai_again\b|name or service not known|temporary failure in name resolution|failed to lookup address|dns error|getaddrinfo",
        )
        .unwrap()
    });
    let lines: Vec<String> = output
        .lines()
        // zsh says this about its own `&` jobs in the sandbox; it's harmless.
        .filter(|l| !l.contains("nice(5) failed"))
        .filter(|l| write.is_match(l) || (!network && net.is_match(l)))
        .map(|l| {
            let l = l.trim();
            match l.char_indices().nth(240) {
                Some((i, _)) => format!("{}…", &l[..i]),
                None => l.to_string(),
            }
        })
        .fold(Vec::new(), |mut v, l| {
            if !v.contains(&l) {
                v.push(l);
            }
            v
        });
    if lines.is_empty() {
        return None;
    }
    Some(lines.into_iter().take(4).collect::<Vec<_>>().join("\n"))
}

/// What the model is told when the sandbox stopped a command and the user
/// did not let it run without it.
pub fn blocked_note(policy: &SandboxPolicy) -> String {
    let net = if policy.network { "" } else { ", and the network is off (only localhost can be reached)" };
    format!(
        "[Prism's sandbox blocked this command: commands can write only in the work folder ({}), temp folders and build-tool caches{net}. \
         The user chose not to run it without the sandbox. Don't retry it unchanged: do the work inside the work folder, or tell the user what you need.]",
        policy.workspace.display()
    )
}

/// Put in front of the result of a command the user let run without the sandbox.
pub const RERUN_NOTE: &str = "[The sandbox blocked the first run; the user let the command run again without the sandbox.]\n";

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn places(home: &Path) -> Places {
        Places {
            home: Some(home.to_path_buf()),
            prism_home: Some(home.join(".prism")),
            temp: vec![PathBuf::from("/var/tmp")],
            caches: tool_caches(home, |_| None),
        }
    }

    #[test]
    fn workspace_temp_and_caches_are_writable() {
        let home = tempfile::tempdir().unwrap();
        let home = real_path(home.path());
        let ws = home.join("proj");
        std::fs::create_dir_all(&ws).unwrap();
        let p = SandboxPolicy::workspace_write(&ws, &SandboxConfig::default(), &places(&home));
        assert_eq!(p.workspace, ws);
        assert_eq!(p.writable_roots[0], ws);
        assert!(p.network);
        // /var is a symlink on macOS: the real path is what counts.
        assert!(p.writable_roots.contains(&real_path(Path::new("/var/tmp"))));
        assert!(p.writable_roots.contains(&home.join(".cargo/registry")));
        assert!(p.writable_roots.contains(&home.join(".npm")));
        assert!(!p.writable_roots.iter().any(|r| r.ends_with(".cargo/bin")));
        assert_eq!(p.read_only, vec![home.join(".prism")]);
    }

    #[test]
    fn git_hooks_and_config_stay_read_only() {
        let home = tempfile::tempdir().unwrap();
        let home = real_path(home.path());
        let repo = home.join("repo");
        std::fs::create_dir_all(repo.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        // A subfolder of the repository: its .git is found further up.
        let p = SandboxPolicy::workspace_write(&repo.join("sub"), &SandboxConfig::default(), &places(&home));
        assert!(p.writable_roots.contains(&repo.join(".git")));
        assert!(p.read_only.contains(&repo.join(".git/hooks")));
        assert!(p.read_only.contains(&repo.join(".git/config")));
    }

    #[test]
    fn a_worktree_can_write_its_git_dirs() {
        let home = tempfile::tempdir().unwrap();
        let home = real_path(home.path());
        let main_git = home.join("main/.git");
        let wt_git = main_git.join("worktrees/wt");
        std::fs::create_dir_all(&wt_git).unwrap();
        std::fs::write(wt_git.join("commondir"), "../..\n").unwrap();
        let wt = home.join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_git.display())).unwrap();
        let p = SandboxPolicy::workspace_write(&wt, &SandboxConfig::default(), &places(&home));
        // The common dir covers the worktree's own git dir.
        assert!(p.writable_roots.contains(&main_git));
        assert!(p.read_only.contains(&main_git.join("hooks")));
        assert!(p.read_only.contains(&main_git.join("config")));
        assert!(p.read_only.contains(&wt_git.join("config.worktree")));
    }

    #[test]
    fn a_dotfiles_repo_in_home_is_not_the_projects() {
        let home = tempfile::tempdir().unwrap();
        let home = real_path(home.path());
        std::fs::create_dir_all(home.join(".git")).unwrap();
        std::fs::create_dir_all(home.join("proj")).unwrap();
        let p = SandboxPolicy::workspace_write(&home.join("proj"), &SandboxConfig::default(), &places(&home));
        assert!(!p.writable_roots.contains(&home.join(".git")));
        assert!(!p.read_only.iter().any(|r| r.starts_with(home.join(".git"))));
    }

    #[test]
    fn scratch_folder_inside_prism_home_is_writable() {
        let home = tempfile::tempdir().unwrap();
        let home = real_path(home.path());
        let scratch = home.join(".prism/scratch/0b6e");
        std::fs::create_dir_all(&scratch).unwrap();
        let p = SandboxPolicy::workspace_write(&scratch, &SandboxConfig::default(), &places(&home));
        assert_eq!(p.writable_roots[0], scratch);
        // Prism's folder stays read-only; the backend carves the scratch folder out.
        assert!(p.read_only.contains(&home.join(".prism")));
        // Prism's folder as the work folder: not made read-only under itself.
        let p = SandboxPolicy::workspace_write(&home.join(".prism"), &SandboxConfig::default(), &places(&home));
        assert!(!p.read_only.contains(&home.join(".prism")));
    }

    #[test]
    fn extra_roots_and_network_from_config() {
        let home = tempfile::tempdir().unwrap();
        let home = real_path(home.path());
        let cfg = SandboxConfig {
            network: false,
            writable_roots: vec!["~/.rustup".into(), "relative/ignored".into(), "/opt/thing".into()],
            ..Default::default()
        };
        let p = SandboxPolicy::workspace_write(&home, &cfg, &places(&home));
        assert!(!p.network);
        // Under the work folder (home here): already covered.
        assert!(!p.writable_roots.contains(&home.join(".rustup")));
        assert!(p.writable_roots.contains(&real_path(Path::new("/opt/thing"))));
        assert!(!p.writable_roots.iter().any(|r| r.ends_with("relative/ignored")));
    }

    #[test]
    fn caches_follow_env_overrides() {
        let home = Path::new("/home/u");
        let env = |k: &str| match k {
            "CARGO_HOME" => Some(PathBuf::from("/opt/cargo")),
            "GOPATH" => Some(PathBuf::from("/gp")),
            _ => None,
        };
        let c = tool_caches(home, env);
        assert!(c.contains(&PathBuf::from("/opt/cargo/registry")));
        assert!(c.contains(&PathBuf::from("/opt/cargo/.package-cache")));
        assert!(c.contains(&PathBuf::from("/gp/pkg/mod")));
        assert!(c.contains(&PathBuf::from("/home/u/.npm")));
    }

    #[test]
    fn real_path_of_a_missing_file_uses_its_parent() {
        let d = tempfile::tempdir().unwrap();
        let p = real_path(&d.path().join("a/b"));
        assert_eq!(p, d.path().canonicalize().unwrap().join("a/b"));
    }

    #[test]
    fn denials_are_recognised() {
        let d = denial("touch: /Users/x/f: Operation not permitted\n", Some(1), true).unwrap();
        assert_eq!(d, "touch: /Users/x/f: Operation not permitted");
        assert!(denial("npm error code EPERM\nnpm error syscall open", Some(1), true).is_some());
        assert!(denial("error: failed to open `x`\n\nCaused by:\n  Operation not permitted (os error 1)", Some(101), true).is_some());
        assert!(denial("PermissionError: [Errno 1] Operation not permitted", Some(1), true).is_some());
        // Not failures, or not the sandbox.
        assert!(denial("Operation not permitted", Some(0), true).is_none());
        assert!(denial("zsh: command not found: foo", Some(127), true).is_none());
        assert!(denial("error[E0425]: cannot find value `x`", Some(101), true).is_none());
        assert!(denial("cat: f: Permission denied", Some(1), true).is_none());
        assert!(denial("zsh:1: nice(5) failed: operation not permitted\nboom", Some(1), true).is_none());
        // Lookups count only when the network is off.
        let curl = "curl: (6) Could not resolve host: example.com";
        assert!(denial(curl, Some(6), true).is_none());
        assert!(denial(curl, Some(6), false).is_some());
        assert!(denial("npm error getaddrinfo ENOTFOUND registry.npmjs.org", Some(1), false).is_some());
    }

    #[test]
    fn denial_excerpt_is_short() {
        let many: String = (0..10).map(|i| format!("cp: /x/{i}: Operation not permitted\n")).collect();
        assert_eq!(denial(&many, Some(1), true).unwrap().lines().count(), 4);
        let long = format!("{} Operation not permitted", "x".repeat(1000));
        assert!(denial(&long, Some(1), true).unwrap().chars().count() <= 241);
    }
}

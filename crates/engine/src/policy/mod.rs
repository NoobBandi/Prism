//! Approvals, workspace limits, shell allow/deny rules. (owned by tools/policy implementer)
//!
//! Decision table for a non-read-only tool call ([`evaluate`]):
//!
//! | call | FullAuto | DangerousOnly | AlwaysAsk |
//! | --- | --- | --- | --- |
//! | shell matching deny rules / catastrophic `rm` | Reject | Reject | Reject |
//! | shell reaching another host (`ssh`, `scp`, `rsync host:` …) | Ask¹ | Ask¹ | Ask¹ |
//! | compound shell (`;` `&&` `\|\|` `\|` `&` `>` `<` `` ` `` `$(` subshell) | Allow | Ask | Ask |
//! | simple allow-listed shell (`find -exec/-delete` excluded) | Allow | Allow | Allow |
//! | simple shell with session-approved prefix | Allow | Allow | Allow |
//! | other shell | Allow | Ask | Ask |
//! | file change to a sensitive path (`.git/`, `.env*`, `.ssh/`, keys ...) | Allow | Ask | Ask (even if session-approved) |
//! | a note of the documents folder, an MCP tool that writes | Allow | Ask unless tool session-approved | Ask unless tool session-approved |
//! | other file change / other tool | Allow | Allow | Ask unless tool session-approved |
//!
//! ¹ never remembered for the conversation: it would go around the SSH
//! hosts' own rules (see [`remote`]).
//!
//! Calls on SSH hosts have their own, stricter table: [`remote::evaluate_remote`].
//!
//! Workspace limits are enforced by the tools themselves
//! (`tools::util::resolve_in_workspace` → `ToolError::OutsideWorkspace`).
//!
//! The OS sandbox ([`crate::sandbox`]) doesn't change this table: it is a
//! second fence around commands that were allowed. When it stops one, running
//! the command again without it is asked at every level, once for each kind of
//! command: "allow for this chat" then lets commands with that prefix skip the
//! sandbox, and "always allow" does so everywhere (`[sandbox] outside`).

use std::collections::HashSet;

use prism_config::ShellRules;
use prism_protocol::{ApprovalKind, ApprovalPolicy};

pub mod remote;
pub mod shell;

pub use remote::{evaluate_remote, is_sensitive_remote_path, reaches_host, RemoteRules};
pub use shell::{analyze, ShellAnalysis};

/// Outcome of evaluating a (non-read-only) tool call against the policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Run without asking.
    Allow,
    /// Emit `Event::ApprovalRequest` and wait for the user.
    Ask,
    /// Refuse; the reason is returned to the model as an error tool result.
    Reject(String),
}

/// Approvals granted with `ApprovalDecision::ApproveForSession`.
#[derive(Debug, Clone, Default)]
pub struct SessionApprovals {
    /// Tool names approved for the session (non-shell tools).
    pub tools: HashSet<String>,
    /// Shell command prefixes approved for the session (first word(s) of command).
    pub command_prefixes: HashSet<String>,
    /// Prefixes the user let run without the sandbox for the session.
    pub unsandboxed_prefixes: HashSet<String>,
    /// (host id, command prefix) approved for the session: a prefix
    /// approved on one host doesn't hold on another.
    pub remote_prefixes: HashSet<(String, String)>,
    /// (host id, tool) approved for the session (remote file writes).
    pub remote_tools: HashSet<(String, String)>,
}

impl SessionApprovals {
    /// Remember an "approve for session" answer for this call.
    pub fn record(&mut self, tool: &str, kind: &ApprovalKind) {
        match kind {
            // Commands that reach another host are asked every time.
            ApprovalKind::Command { command, .. } if reaches_host(command) => {}
            ApprovalKind::Command { command, sandbox_denied, .. } => {
                if sandbox_denied.is_some() {
                    self.unsandboxed_prefixes.extend(kinds_of(command).unwrap_or_default());
                }
                if let Some(p) = command_prefix(command) {
                    self.command_prefixes.insert(p);
                }
            }
            ApprovalKind::RemoteCommand { host, command, session_ok, .. } => {
                if *session_ok && !reaches_host(command) && remote::sudo_use(command) == remote::Sudo::No {
                    if let Some(p) = command_prefix(command) {
                        self.remote_prefixes.insert((host.clone(), p));
                    }
                }
            }
            ApprovalKind::RemoteFileChange { host, session_ok, .. } => {
                if *session_ok {
                    self.remote_tools.insert((host.clone(), tool.to_string()));
                }
            }
            // A sensitive read is asked each time.
            ApprovalKind::RemoteFileRead { .. } => {}
            _ => {
                self.tools.insert(tool.to_string());
            }
        }
    }

    /// Whether a simple command (its words) starts with a prefix approved
    /// for this host in this conversation.
    pub fn allows_remote_command(&self, host: &str, words: &[String]) -> bool {
        self.remote_prefixes.iter().any(|(h, p)| h == host && starts_with_words(words, p))
    }

    /// Whether a simple (non-compound) command starts with an approved prefix.
    pub fn allows_command(&self, analysis: &ShellAnalysis) -> bool {
        let Some(words) = analysis.simple() else {
            return false;
        };
        self.command_prefixes
            .iter()
            .any(|p| starts_with_words(words, p))
    }

    /// Whether a command may skip the sandbox: the user let such commands run
    /// without it, for the session or for good (`outside`). In a chain every
    /// part must be one of them, or only look at things.
    pub fn allows_unsandboxed(&self, command: &str, outside: &[String]) -> bool {
        let a = analyze(command);
        let allowed = |words: &[String]| self.unsandboxed_prefixes.iter().chain(outside).any(|p| starts_with_words(words, p));
        !a.risky && !reaches_host(command) && a.segments.iter().any(|w| allowed(w)) && a.segments.iter().all(|w| allowed(w) || only_looks(w))
    }
}

/// Programs that change nothing whatever their arguments are (output into a
/// file makes the line `risky`): what stands around the real command in a chain.
const ONLY_LOOK: &[&str] = &["cd", "pwd", "echo", "printf", "true", "set", "test", "[", "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "cut", "tr", "jq", "which", "sleep"];

fn only_looks(words: &[String]) -> bool {
    words.first().is_some_and(|w| ONLY_LOOK.contains(&w.as_str()))
}

/// The kinds of command a line runs, without the parts that only look at
/// things. `None`: the line can't be told apart (substitution, output into a file …).
fn kinds_of(command: &str) -> Option<Vec<String>> {
    let a = analyze(command);
    if a.risky {
        return None;
    }
    let mut kinds: Vec<String> = Vec::new();
    for words in a.segments.iter().filter(|w| !only_looks(w)) {
        let k = prefix_of(words)?;
        if !kinds.contains(&k) {
            kinds.push(k);
        }
    }
    Some(kinds)
}

/// Programs that run whatever they are given, or change files anywhere: to
/// let one of them out for good would be to have no sandbox.
const NEVER_FOR_GOOD: &[&str] = &[
    "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "eval", "source", ".", "exec", "command", "builtin", "env", "sudo", "doas", "su", "xargs", "nohup", "time", "nice", "timeout", "busybox",
    "python", "python2", "python3", "node", "ruby", "perl", "php", "lua", "tclsh", "expect", "osascript", "open", "launchctl", "crontab", "at", "defaults", "security", "make", "just",
    "rm", "rmdir", "mv", "cp", "ln", "touch", "mkdir", "tee", "dd", "chmod", "chown", "chflags", "xattr", "install", "ditto", "truncate", "find", "sed", "awk", "gawk", "sort", "tar", "unzip", "rsync", "curl", "wget",
    "vi", "vim", "nvim", "ed", "emacs", "export", "alias", "function", "trap", "kill", "killall", "pkill",
];

/// Subcommands that run whatever they are given (`npm run`, `docker exec`).
const RUNS_ANYTHING: &[&str] = &["run", "exec", "x", "dlx", "eval", "config"];

/// Programs whose first word is another program.
const STARTS_TOOLS: &[&str] = &["xcrun", "npx", "bunx"];

/// Whether commands of this kind may be let out of the sandbox for good.
pub fn can_be_outside(prefix: &str) -> bool {
    let words: Vec<&str> = prefix.split_whitespace().collect();
    let plain = |w: &str| w.starts_with(|c: char| c.is_ascii_alphanumeric()) && w.chars().all(|c| c.is_ascii_alphanumeric() || "-_.+@:".contains(c));
    match words[..] {
        // (`xcrun` alone, with options first, could be any tool.)
        [p] => plain(p) && !NEVER_FOR_GOOD.contains(&p) && !MULTI_WORD_PROGRAMS.contains(&p),
        // Flutter's `run` starts the app being made; the others' any program.
        [p, sub] => plain(p) && plain(sub) && MULTI_WORD_PROGRAMS.contains(&p) && !NEVER_FOR_GOOD.contains(&p) && !(STARTS_TOOLS.contains(&p) && NEVER_FOR_GOOD.contains(&sub)) && (p == "flutter" || !RUNS_ANYTHING.contains(&sub)),
        _ => false,
    }
}

/// What "always allow" would let out of the sandbox for this command; empty
/// when it can't be offered. `outside`: the kinds that already may.
pub fn always_outside(command: &str, outside: &[String]) -> Vec<String> {
    if reaches_host(command) {
        return Vec::new();
    }
    let mut kinds = kinds_of(command).unwrap_or_default();
    if !kinds.iter().all(|k| can_be_outside(k)) {
        return Vec::new();
    }
    kinds.retain(|k| !outside.contains(k));
    kinds
}

/// Programs whose first argument is a subcommand; session approval remembers
/// two words for them (`git push`, `cargo test`, ...).
const MULTI_WORD_PROGRAMS: &[&str] = &[
    "git",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "npx",
    "bunx",
    "deno",
    "cargo",
    "rustup",
    "go",
    "docker",
    "podman",
    "kubectl",
    "helm",
    "pip",
    "pip3",
    "uv",
    "poetry",
    "conda",
    "brew",
    "apt",
    "apt-get",
    "gh",
    "make",
    "just",
    "dotnet",
    "mvn",
    "gradle",
    "swift",
    "composer",
    "terraform",
    "systemctl",
    "flutter",
    "xcrun",
    "dart",
];

/// Session-approval key for a shell command: first word, or first two words
/// for subcommand-style programs. `None` for an empty command.
pub fn command_prefix(command: &str) -> Option<String> {
    prefix_of(analyze(command).segments.first()?)
}

fn prefix_of(words: &[String]) -> Option<String> {
    let first = words.first()?;
    if MULTI_WORD_PROGRAMS.contains(&first.as_str()) {
        if let Some(second) = words.get(1).filter(|w| !w.starts_with('-')) {
            return Some(format!("{first} {second}"));
        }
    }
    Some(first.clone())
}

pub(crate) fn starts_with_words(words: &[String], prefix: &str) -> bool {
    let p: Vec<&str> = prefix.split_whitespace().collect();
    !p.is_empty() && words.len() >= p.len() && words.iter().zip(&p).all(|(w, p)| w == p)
}

/// `find` options that execute commands, delete or write files.
pub(crate) const FIND_UNSAFE: &[&str] = &[
    "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls",
];

/// Whether `command` is a single simple command matching an allow-list entry
/// (whole-word prefix match, no chaining/redirection/substitution).
pub fn is_allow_listed(command: &str, rules: &ShellRules) -> bool {
    let a = analyze(command);
    let Some(words) = a.simple() else {
        return false;
    };
    if words.first().map(String::as_str) == Some("find")
        && words.iter().any(|w| FIND_UNSAFE.contains(&w.as_str()))
    {
        return false;
    }
    rules.allow.iter().any(|p| starts_with_words(words, p))
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-'
}

/// Boundary-aware substring match of a deny pattern.
///
/// - A pattern starting with a word character must not be preceded by one.
/// - A single-word pattern ending with a word character must not be followed
///   by one (`mkfs` matches `mkfs.ext4` but `reboot` does not match `rebooting`).
///   Multi-word patterns like `> /dev/sd` act as prefixes.
/// - A pattern ending with `/`, `~` or `*` must be followed by the end, a
///   space or a shell operator (`rm -rf /` does not match `rm -rf /tmp/x`).
/// - Other patterns (e.g. `dd if=`) are plain substrings.
fn deny_match(hay: &str, pat: &str) -> bool {
    if pat.is_empty() {
        return false;
    }
    let first = pat.chars().next().unwrap();
    let last = pat.chars().next_back().unwrap();
    let single_word = !pat.contains(char::is_whitespace);
    let mut from = 0;
    while let Some(off) = hay[from..].find(pat) {
        let start = from + off;
        let end = start + pat.len();
        let before = hay[..start].chars().next_back();
        let after = hay[end..].chars().next();
        let ok_before = !is_word_char(first) || !matches!(before, Some(c) if is_word_char(c));
        let ok_after = if is_word_char(last) && single_word {
            !matches!(after, Some(c) if is_word_char(c))
        } else if matches!(last, '/' | '~' | '*') {
            !matches!(after, Some(c) if !(c.is_whitespace() || ";&|)'\"`".contains(c)))
        } else {
            true
        };
        if ok_before && ok_after {
            return true;
        }
        from = start + first.len_utf8();
    }
    false
}

/// System locations whose recursive removal is always refused.
const PROTECTED_RM_TARGETS: &[&str] = &[
    "/",
    "/*",
    "~",
    "~/*",
    "$HOME",
    "${HOME}",
    "$HOME/*",
    "${HOME}/*",
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/opt",
    "/proc",
    "/root",
    "/sbin",
    "/sys",
    "/usr",
    "/var",
    "/System",
    "/Library",
    "/Applications",
    "/Users",
    "/Volumes",
    "/private",
    "C:\\",
    "C:/",
];

fn normalize_rm_target(t: &str) -> String {
    let mut s = String::with_capacity(t.len());
    for c in t.chars() {
        if c == '/' && s.ends_with('/') {
            continue;
        }
        s.push(c);
    }
    while s.len() > 1 && (s.ends_with('/') || s.ends_with("/.")) {
        if s.ends_with("/.") {
            s.truncate(s.len() - 2);
            if s.is_empty() {
                s.push('/');
            }
        } else {
            s.pop();
        }
    }
    s
}

fn catastrophic_rm(words: &[String]) -> Option<String> {
    // Find `rm` anywhere in the simple command (robust against unknown
    // wrapper options such as `sudo -S rm ...`; `echo rm -rf /` is refused too).
    let pos = words
        .iter()
        .position(|w| w.rsplit('/').next() == Some("rm"))?;
    let w = &words[pos..];
    let mut recursive = false;
    let mut targets = Vec::new();
    let mut opts_done = false;
    for a in &w[1..] {
        if !opts_done && a == "--" {
            opts_done = true;
        } else if !opts_done && a.starts_with("--") {
            recursive |= a == "--recursive";
        } else if !opts_done && a.starts_with('-') && a.len() > 1 {
            recursive |= a.contains('r') || a.contains('R');
        } else {
            targets.push(normalize_rm_target(a));
        }
    }
    if !recursive {
        return None;
    }
    targets
        .iter()
        .find(|t| PROTECTED_RM_TARGETS.contains(&t.as_str()))
        .map(|t| format!("recursive removal of protected location `{t}`"))
}

/// If `command` matches the deny list (or a built-in catastrophic pattern such
/// as `rm -rf /` written any way), the reason it is refused.
///
/// A one-word pattern that names a program (`shutdown`, `reboot`, `mkfs`)
/// refuses running that program — also after `sudo`, inside `sh -c`, `$(…)`
/// or `if …; then` — but not every mention of the word: `grep -n shutdown`,
/// `engine.shutdown()` in a heredoc that edits code, or a comment saying
/// "shutdown" run. Other patterns (`rm -rf /`, `dd if=`) match as text.
pub fn denied_reason(command: &str, rules: &ShellRules) -> Option<String> {
    let collapsed = collapse_ws(command);
    let analysis = analyze(command);
    // Also check each simple command with quotes removed, so `rm -rf "/"` and
    // `rm  -rf   /` are caught the same way as `rm -rf /`.
    let mut forms = vec![collapsed];
    forms.extend(analysis.segments.iter().map(|s| s.join(" ")));
    let mut segments: Option<Vec<Vec<String>>> = None;
    for pat in &rules.deny {
        let p = collapse_ws(pat);
        let hit = if remote::program_word(&p) {
            remote::runs_program(segments.get_or_insert_with(|| remote::all_segments(command)), &p)
        } else {
            forms.iter().any(|f| deny_match(f, &p))
        };
        if hit {
            return Some(format!("matches deny rule `{p}`"));
        }
    }
    analysis.segments.iter().find_map(|s| catastrophic_rm(s))
}

/// What the model is told when the deny list refuses a command.
pub fn refusal_message(reason: &str) -> String {
    format!(
        "the command was refused: it {reason} (the deny list, `[shell] deny` in config.toml). Nothing ran. \
         Don't try to get around the rule; if this step is really needed, ask the user to run it."
    )
}

/// File names / directories that are sensitive to modify.
const SENSITIVE_DIRS: &[&str] = &[
    ".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".prism",
];
const SENSITIVE_FILES: &[&str] = &[
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".bashrc",
    ".zshrc",
    ".profile",
    ".bash_profile",
    ".zprofile",
];

/// Whether a (workspace-relative) path is sensitive to modify.
pub fn is_sensitive_path(path: &str) -> bool {
    let p = path.trim().replace('\\', "/");
    if p.is_empty() {
        return false;
    }
    if p.starts_with('/') || p.starts_with('~') {
        return true;
    }
    let comps: Vec<&str> = p
        .split('/')
        .filter(|c| !c.is_empty() && *c != ".")
        .collect();
    if comps
        .iter()
        .any(|c| *c == ".." || SENSITIVE_DIRS.contains(c))
    {
        return true;
    }
    let Some(name) = comps.last() else {
        return false;
    };
    name.starts_with(".env")
        || SENSITIVE_FILES.contains(name)
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("id_ecdsa")
        || name.ends_with(".pem")
        || name.ends_with(".key")
}

/// Split the `FileChange.path` field (may be a comma-joined list).
fn file_change_paths(path: &str) -> impl Iterator<Item = &str> {
    path.split(',').map(str::trim).filter(|p| !p.is_empty())
}

/// Evaluate a non-read-only tool call.
/// Rules: deny-list match => Reject (all levels); FullAuto => Allow;
/// DangerousOnly => Allow unless dangerous (non-allow-listed shell, compound
/// shell, writes to sensitive paths); AlwaysAsk => Ask unless session-approved
/// or allow-listed shell command. See the module docs for the full table.
pub fn evaluate(
    tool: &str,
    kind: &ApprovalKind,
    policy: ApprovalPolicy,
    session: &SessionApprovals,
    rules: &ShellRules,
) -> Decision {
    match kind {
        ApprovalKind::Command { command, .. } => {
            if let Some(reason) = denied_reason(command, rules) {
                return Decision::Reject(refusal_message(&reason));
            }
            // A local ssh / scp / rsync to a host would go around the hosts'
            // own rules: always asked, even in Full auto.
            if reaches_host(command) {
                return Decision::Ask;
            }
            if policy == ApprovalPolicy::FullAuto {
                return Decision::Allow;
            }
            let analysis = analyze(command);
            if analysis.simple().is_none() {
                return Decision::Ask;
            }
            if is_allow_listed(command, rules) || session.allows_command(&analysis) {
                Decision::Allow
            } else {
                Decision::Ask
            }
        }
        ApprovalKind::FileChange { path, .. } => match policy {
            ApprovalPolicy::FullAuto => Decision::Allow,
            _ if file_change_paths(path).any(is_sensitive_path) => Decision::Ask,
            ApprovalPolicy::DangerousOnly => Decision::Allow,
            ApprovalPolicy::AlwaysAsk => {
                if session.tools.contains(tool) {
                    Decision::Allow
                } else {
                    Decision::Ask
                }
            }
        },
        // MCP tools that are not read-only act on outside systems (open an
        // issue, write a row), and notes are the person's own words, with no
        // git behind them: asked even in "dangerous only" mode.
        ApprovalKind::McpTool { .. } | ApprovalKind::NoteChange { .. } => match policy {
            ApprovalPolicy::FullAuto => Decision::Allow,
            _ => {
                if session.tools.contains(tool) {
                    Decision::Allow
                } else {
                    Decision::Ask
                }
            }
        },
        // Calls on SSH hosts go through `evaluate_remote` with the host's rules.
        ApprovalKind::RemoteCommand { .. } | ApprovalKind::RemoteFileChange { .. } | ApprovalKind::RemoteFileRead { .. } => {
            Decision::Reject("a call on an SSH host needs the host's rules".into())
        }
        ApprovalKind::Other { .. } => match policy {
            ApprovalPolicy::FullAuto | ApprovalPolicy::DangerousOnly => Decision::Allow,
            ApprovalPolicy::AlwaysAsk => {
                if session.tools.contains(tool) {
                    Decision::Allow
                } else {
                    Decision::Ask
                }
            }
        },
    }
}

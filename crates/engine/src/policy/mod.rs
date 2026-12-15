//! Approvals, workspace limits, shell allow/deny rules. (owned by tools/policy implementer)
//!
//! Decision table for a non-read-only tool call ([`evaluate`]):
//!
//! | call | FullAuto | DangerousOnly | AlwaysAsk |
//! | --- | --- | --- | --- |
//! | shell matching deny rules / catastrophic `rm` | Reject | Reject | Reject |
//! | compound shell (`;` `&&` `\|\|` `\|` `&` `>` `<` `` ` `` `$(` subshell) | Allow | Ask | Ask |
//! | simple allow-listed shell (`find -exec/-delete` excluded) | Allow | Allow | Allow |
//! | simple shell with session-approved prefix | Allow | Allow | Allow |
//! | other shell | Allow | Ask | Ask |
//! | file change to a sensitive path (`.git/`, `.env*`, `.ssh/`, keys ...) | Allow | Ask | Ask (even if session-approved) |
//! | other file change / other tool | Allow | Allow | Ask unless tool session-approved |
//!
//! Workspace limits are enforced by the tools themselves
//! (`tools::util::resolve_in_workspace` → `ToolError::OutsideWorkspace`).
//!
//! The OS sandbox ([`crate::sandbox`]) doesn't change this table: it is a
//! second fence around commands that were allowed. When it stops one, running
//! the command again without it is always asked, at every level ("allow for
//! this chat" then lets commands with that prefix skip the sandbox).

use std::collections::HashSet;

use prism_config::ShellRules;
use prism_protocol::{ApprovalKind, ApprovalPolicy};

pub mod shell;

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
}

impl SessionApprovals {
    /// Remember an "approve for session" answer for this call.
    pub fn record(&mut self, tool: &str, kind: &ApprovalKind) {
        match kind {
            ApprovalKind::Command { command, sandbox_denied, .. } => {
                if let Some(p) = command_prefix(command) {
                    if sandbox_denied.is_some() {
                        self.unsandboxed_prefixes.insert(p.clone());
                    }
                    self.command_prefixes.insert(p);
                }
            }
            _ => {
                self.tools.insert(tool.to_string());
            }
        }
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

    /// Whether a simple command may skip the sandbox: the user let one with
    /// the same prefix run without it for the session.
    pub fn allows_unsandboxed(&self, command: &str) -> bool {
        let analysis = analyze(command);
        let Some(words) = analysis.simple() else {
            return false;
        };
        self.unsandboxed_prefixes.iter().any(|p| starts_with_words(words, p))
    }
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
    "dart",
];

/// Session-approval key for a shell command: first word, or first two words
/// for subcommand-style programs. `None` for an empty command.
pub fn command_prefix(command: &str) -> Option<String> {
    let a = analyze(command);
    let words = a.segments.first()?;
    let first = words.first()?;
    if MULTI_WORD_PROGRAMS.contains(&first.as_str()) {
        if let Some(second) = words.get(1).filter(|w| !w.starts_with('-')) {
            return Some(format!("{first} {second}"));
        }
    }
    Some(first.clone())
}

fn starts_with_words(words: &[String], prefix: &str) -> bool {
    let p: Vec<&str> = prefix.split_whitespace().collect();
    !p.is_empty() && words.len() >= p.len() && words.iter().zip(&p).all(|(w, p)| w == p)
}

/// `find` options that execute commands, delete or write files.
const FIND_UNSAFE: &[&str] = &[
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
pub fn denied_reason(command: &str, rules: &ShellRules) -> Option<String> {
    let collapsed = collapse_ws(command);
    let analysis = analyze(command);
    // Also check each simple command with quotes removed, so `rm -rf "/"` and
    // `rm  -rf   /` are caught the same way as `rm -rf /`.
    let mut forms = vec![collapsed];
    forms.extend(analysis.segments.iter().map(|s| s.join(" ")));
    for pat in &rules.deny {
        let p = collapse_ws(pat);
        if forms.iter().any(|f| deny_match(f, &p)) {
            return Some(format!("matches deny rule `{p}`"));
        }
    }
    analysis.segments.iter().find_map(|s| catastrophic_rm(s))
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
                return Decision::Reject(format!("Command refused by policy: {reason}"));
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
        // issue, write a row): asked even in "dangerous only" mode.
        ApprovalKind::McpTool { .. } => match policy {
            ApprovalPolicy::FullAuto => Decision::Allow,
            _ => {
                if session.tools.contains(tool) {
                    Decision::Allow
                } else {
                    Decision::Ask
                }
            }
        },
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

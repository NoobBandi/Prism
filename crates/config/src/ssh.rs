//! SSH hosts the agent may work on (`[ssh]`, `[ssh_hosts.<id>]`), and the
//! import of `Host` entries from `~/.ssh/config`.
//!
//! ```toml
//! [ssh]
//! idle_close_mins = 15
//!
//! [ssh_hosts.staging]
//! label = "Staging web"
//! alias = "staging"            # a Host from ~/.ssh/config (preferred)
//! access = "ask"               # read_only | ask | trusted
//! default_dir = "/srv/app"
//!
//! [ssh_hosts.db1]
//! hostname = "203.0.113.10"    # without an alias: explicit fields
//! user = "deploy"
//! port = 2222
//! ```
//!
//! Hosts hold no secrets: passwords and passphrases are typed into Prism's
//! dialog when ssh asks, and never stored. Prism runs the system `ssh`, so
//! keys, agents, `ProxyJump` and `known_hosts` work as in a terminal.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// How much the agent may do on a host without asking.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostAccess {
    /// Reading files and the auto-allowed read commands only; everything
    /// else is refused (not asked), so the level is a real guarantee.
    ReadOnly,
    /// Reads run; every other command and every write asks.
    #[default]
    Ask,
    /// Remote calls follow the conversation's approval level, Full auto included.
    Trusted,
}

impl HostAccess {
    pub fn as_str(self) -> &'static str {
        match self {
            HostAccess::ReadOnly => "read_only",
            HostAccess::Ask => "ask",
            HostAccess::Trusted => "trusted",
        }
    }
}

/// `[ssh_hosts.<id>]`: one host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SshHost {
    /// Shown in pickers, chips and approval dialogs (default: the id).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// A `Host` from `~/.ssh/config`: its settings keep applying when edited there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    /// Without an alias: the address to connect to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Path of a private key file (never the key itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    /// Jump host (`ssh -J`), e.g. `bastion` or `user@bastion:22`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    #[serde(default)]
    pub access: HostAccess,
    /// Where commands run and relative paths resolve (empty: the login directory).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_dir: String,
    /// Run commands through `"$SHELL" -l` (nvm, pyenv … on PATH).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub login_shell: bool,
    /// A colour for chips and approvals. Any tint marks the host as
    /// production: every change asks, each time, with no "allow for this chat".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tint: Option<String>,
    /// Extra command prefixes that run without asking on this host.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow: Vec<String>,
    /// Extra refused command patterns on this host.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
    /// Of older versions, changes nothing: sudo always asks.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sudo: bool,
}

impl SshHost {
    /// The label, or `id` when there is none.
    pub fn display_label<'a>(&'a self, id: &'a str) -> &'a str {
        self.label.as_deref().filter(|l| !l.trim().is_empty()).unwrap_or(id)
    }

    /// `true` for a production-marked host (any tint).
    pub fn is_production(&self) -> bool {
        self.tint.as_deref().is_some_and(|t| !t.trim().is_empty())
    }

    /// `user@host:port` as configured (the alias when there is one; ssh
    /// fills in the rest from its config).
    pub fn target(&self) -> String {
        let host = self.alias.as_deref().or(self.hostname.as_deref()).unwrap_or("?");
        let mut s = String::new();
        if let Some(u) = &self.user {
            s.push_str(u);
            s.push('@');
        }
        s.push_str(host);
        if let Some(p) = self.port.filter(|p| *p != 22) {
            s.push_str(&format!(":{p}"));
        }
        s
    }

    /// Trim strings and drop empty ones.
    pub fn normalize(&mut self) {
        for f in [&mut self.label, &mut self.alias, &mut self.hostname, &mut self.user, &mut self.identity_file, &mut self.proxy_jump, &mut self.tint] {
            *f = f.as_ref().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        }
        self.default_dir = self.default_dir.trim().to_string();
        for list in [&mut self.allow, &mut self.deny] {
            *list = std::mem::take(list).into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
        }
    }

    /// Why this host can't be saved: `(field, message)`.
    pub fn check(&self) -> Result<(), (&'static str, String)> {
        match (&self.alias, &self.hostname) {
            (Some(_), Some(_)) => return Err(("alias", "Use either an ssh config alias or a host name, not both.".into())),
            (None, None) => return Err(("hostname", "Enter a host name, or pick a Host from your ssh config.".into())),
            _ => {}
        }
        for (field, v) in [("alias", &self.alias), ("hostname", &self.hostname), ("user", &self.user), ("proxy_jump", &self.proxy_jump)] {
            if let Some(v) = v {
                if !safe_token(v) {
                    return Err((field, format!("'{v}' can't start with '-' or contain spaces or control characters.")));
                }
            }
        }
        if let Some(p) = &self.identity_file {
            if p.starts_with('-') || p.chars().any(char::is_control) {
                return Err(("identity_file", "The key file path can't start with '-' or contain control characters.".into()));
            }
        }
        if self.port == Some(0) {
            return Err(("port", "The port must be between 1 and 65535.".into()));
        }
        let d = &self.default_dir;
        if !(d.is_empty() || d.starts_with('/') || d == "~" || d.starts_with("~/")) || d.chars().any(char::is_control) {
            return Err(("default_dir", "The folder must be an absolute path (/srv/app), ~ or ~/… — or empty for the login folder.".into()));
        }
        Ok(())
    }
}

/// A word that is safe to hand to ssh as one argument: no leading `-`
/// (option injection), no whitespace or control characters.
pub fn safe_token(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('-') && !s.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Host ids: 1–64 chars of `a-z A-Z 0-9 . _ -` (they appear in tool
/// arguments, file names and socket names).
pub fn valid_host_id(id: &str) -> bool {
    crate::valid_provider_id(id)
}

/// Commands that run on a host without asking (`[ssh] read_allow`): single
/// commands that start with one of these words. Forms that write
/// (`find -delete`, `git branch -D`, `date -s` …) are excluded by the engine
/// whatever this list says.
pub const DEFAULT_READ_ALLOW: &[&str] = &[
    "ls", "pwd", "whoami", "id", "hostname", "uname", "uptime", "date", "df", "du", "free", "cat", "head", "tail", "wc",
    "stat", "file", "which", "grep", "rg", "find", "ps", "pgrep", "git status", "git diff", "git log", "git show",
    "git branch", "git remote -v", "systemctl status", "systemctl is-active", "systemctl is-enabled",
    "systemctl list-units", "systemctl list-timers", "systemctl cat", "journalctl", "docker ps", "docker logs",
    "docker inspect", "docker images", "docker stats --no-stream", "podman ps", "podman logs", "podman inspect",
    "podman images", "podman stats --no-stream", "kubectl get", "kubectl describe", "kubectl logs", "kubectl top",
    "ss", "netstat", "ip addr", "ip route", "lsblk", "mount", "nginx -t", "apachectl -t",
    // Hardware, load and who is on.
    "nvidia-smi", "lspci", "lsusb", "lscpu", "lsmem", "nproc", "vmstat", "iostat", "mpstat", "sensors", "top -b", "w",
    "who", "last", "groups", "hostnamectl", "timedatectl", "dmesg",
    // Printing and filtering what another read printed.
    "echo", "sort", "uniq", "cut", "tr", "column", "jq", "tree", "realpath", "readlink", "basename", "dirname",
    "sha256sum", "md5sum", "lsof", "getent", "dig", "nslookup",
    // Containers and services, read-only forms.
    "docker compose ps", "docker compose logs", "docker version", "docker info", "docker network ls",
    "docker volume ls", "docker system df", "docker service ls", "docker service ps", "docker service logs",
    "docker stack ls", "docker stack ps", "docker node ls", "systemctl --failed", "systemctl list-unit-files",
];

/// Commands always refused on a host (`[ssh] deny`), in addition to the
/// global `[shell] deny` and the host's own `deny`. A pattern that starts
/// with a letter matches the program and its arguments (`passwd` refuses
/// `passwd root`, not `cat /etc/passwd`); others match anywhere.
pub const DEFAULT_REMOTE_DENY: &[&str] = &[
    "shutdown", "reboot", "poweroff", "halt", "init 0", "init 6", "telinit 0", "telinit 6", "mkfs", "dd of=/dev/",
    "wipefs", "fdisk", "sfdisk", "parted", "iptables -F", "iptables --flush", "nft flush", "ufw disable", "userdel",
    "passwd", "chpasswd", "crontab -r", "chmod -R 777 /", ":(){",
];

fn yes() -> bool {
    true
}

fn default_idle_close() -> u64 {
    15
}

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

fn default_read_allow() -> Vec<String> {
    strings(DEFAULT_READ_ALLOW)
}

fn default_remote_deny() -> Vec<String> {
    strings(DEFAULT_REMOTE_DENY)
}

fn is_default_read_allow(v: &[String]) -> bool {
    v.iter().map(String::as_str).eq(DEFAULT_READ_ALLOW.iter().copied())
}

fn is_default_remote_deny(v: &[String]) -> bool {
    v.iter().map(String::as_str).eq(DEFAULT_REMOTE_DENY.iter().copied())
}

/// `[ssh]`: settings for every host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshConfig {
    /// The `ssh` program (default: `ssh` on the login-shell PATH).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_path: Option<String>,
    /// Close a connection nothing used for this many minutes.
    #[serde(default = "default_idle_close")]
    pub idle_close_mins: u64,
    /// Write `$PRISM_HOME/ssh/audit.jsonl` (one line per remote action).
    #[serde(default = "yes")]
    pub audit: bool,
    /// Commands that run on every host without asking (written only once changed).
    #[serde(default = "default_read_allow", skip_serializing_if = "is_default_read_allow")]
    pub read_allow: Vec<String>,
    /// Commands refused on every host (written only once changed).
    #[serde(default = "default_remote_deny", skip_serializing_if = "is_default_remote_deny")]
    pub deny: Vec<String>,
}

impl Default for SshConfig {
    fn default() -> Self {
        Self { ssh_path: None, idle_close_mins: default_idle_close(), audit: true, read_allow: default_read_allow(), deny: default_remote_deny() }
    }
}

impl SshConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    pub fn normalize(&mut self) {
        self.ssh_path = self.ssh_path.as_ref().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        for list in [&mut self.read_allow, &mut self.deny] {
            *list = std::mem::take(list).into_iter().map(|s| s.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|s| !s.is_empty()).collect();
        }
    }
}

/// Validate and normalise `[ssh]` and every `[ssh_hosts.*]`: `(host id, field, message)`.
pub fn validate(ssh: &mut SshConfig, hosts: &mut BTreeMap<String, SshHost>) -> Result<(), (String, &'static str, String)> {
    ssh.normalize();
    for (id, h) in hosts.iter_mut() {
        if !valid_host_id(id) {
            return Err((id.clone(), "id", format!("Invalid host id '{id}' (use letters, digits, '.', '_' or '-', at most 64 characters).")));
        }
        h.normalize();
        h.check().map_err(|(f, m)| (id.clone(), f, m))?;
    }
    Ok(())
}

// ── ~/.ssh/config import ────────────────────────────────────────────────────

/// A `Host` entry of an ssh config that can become a Prism host. Values are
/// what the config file says (first value wins, as in ssh); the engine asks
/// `ssh -G` for the effective ones.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportCandidate {
    pub alias: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    /// The file the `Host` line is in.
    #[serde(default)]
    pub file: String,
}

/// `~/.ssh/config`, or `$PRISM_SSH_CONFIG` (tests and the dev server point
/// it at a scratch file).
pub fn user_ssh_config_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("PRISM_SSH_CONFIG") {
        if !p.is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    dirs::home_dir().map(|h| h.join(".ssh").join("config"))
}

/// One `Host` (or `Match`) block: its patterns and its `key value` lines.
#[derive(Debug, Clone)]
struct Block {
    /// `None` for `Match` blocks (conditional: never imported, never applied here).
    patterns: Option<Vec<String>>,
    file: PathBuf,
    options: Vec<(String, String)>,
}

/// `key value`, `key=value` or `key "quoted value"` (keys lower-cased).
fn split_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_whitespace() || c == '=').unwrap_or(line.len());
    let key = line[..end].to_ascii_lowercase();
    let mut rest = line[end..].trim_start();
    if let Some(r) = rest.strip_prefix('=') {
        rest = r.trim_start();
    }
    let value = rest.trim();
    let value = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(value);
    Some((key, value.to_string()))
}

/// Words of a value, honouring double quotes.
fn words(v: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in v.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// ssh's pattern matching: `*` and `?` wildcards.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    fn go(p: &[char], t: &[char]) -> bool {
        match p.first() {
            None => t.is_empty(),
            Some('*') => (0..=t.len()).any(|i| go(&p[1..], &t[i..])),
            Some('?') => !t.is_empty() && go(&p[1..], &t[1..]),
            Some(c) => t.first() == Some(c) && go(&p[1..], &t[1..]),
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    go(&p, &t)
}

/// Whether a `Host` pattern list applies to `name` (negated patterns win).
fn patterns_match(patterns: &[String], name: &str) -> bool {
    let mut hit = false;
    for p in patterns {
        if let Some(neg) = p.strip_prefix('!') {
            if glob_match(neg, name) {
                return false;
            }
        } else if glob_match(p, name) {
            hit = true;
        }
    }
    hit
}

fn has_wildcard(p: &str) -> bool {
    p.contains(['*', '?', '!'])
}

/// Paths an `Include` names: `~` expanded, relative to `base` (the user's
/// `~/.ssh`), `*`/`?` in the file name expanded (sorted, as ssh does).
fn include_paths(arg: &str, base: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for w in words(arg) {
        let p = if let (Some(rest), Some(h)) = (w.strip_prefix("~/"), home) {
            h.join(rest)
        } else if Path::new(&w).is_absolute() {
            PathBuf::from(&w)
        } else {
            base.join(&w)
        };
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if has_wildcard(&name) {
            let dir = p.parent().map(Path::to_path_buf).unwrap_or_default();
            let mut found: Vec<PathBuf> = std::fs::read_dir(&dir)
                .map(|rd| {
                    rd.flatten()
                        .filter(|e| glob_match(&name, &e.file_name().to_string_lossy()))
                        .map(|e| e.path())
                        .filter(|p| p.is_file())
                        .collect()
                })
                .unwrap_or_default();
            found.sort();
            out.extend(found);
        } else {
            out.push(p);
        }
    }
    out
}

fn read_blocks(file: &Path, base: &Path, home: Option<&Path>, depth: usize, blocks: &mut Vec<Block>) {
    // ssh allows 16 levels of Include; a loop stops there too.
    if depth > 16 {
        return;
    }
    let Ok(text) = std::fs::read_to_string(file) else { return };
    // Lines before the first Host apply to every host.
    blocks.push(Block { patterns: Some(vec!["*".into()]), file: file.to_path_buf(), options: Vec::new() });
    for line in text.lines() {
        let Some((key, value)) = split_line(line) else { continue };
        match key.as_str() {
            "host" => blocks.push(Block { patterns: Some(words(&value)), file: file.to_path_buf(), options: Vec::new() }),
            "match" => blocks.push(Block { patterns: None, file: file.to_path_buf(), options: Vec::new() }),
            "include" => {
                // An Include inside a Host block applies only to that block's
                // hosts; ssh reads it in place. Hosts it defines still count.
                for p in include_paths(&value, base, home) {
                    read_blocks(&p, base, home, depth + 1, blocks);
                }
                // Lines after it belong to the block it was in again.
                let cur = blocks.iter().rev().find(|b| b.file == file).map(|b| b.patterns.clone()).unwrap_or(Some(vec!["*".into()]));
                blocks.push(Block { patterns: cur, file: file.to_path_buf(), options: Vec::new() });
            }
            _ => {
                if let Some(b) = blocks.last_mut() {
                    b.options.push((key, value));
                }
            }
        }
    }
}

/// The importable `Host` entries of the ssh config at `path`, following
/// `Include` (relative to the folder of `path`). Wildcard patterns
/// (`Host *`, `Host *.corp`), negations and `Match` blocks are skipped as
/// entries, but their settings apply to the hosts they match.
pub fn import_candidates(path: &Path) -> Vec<ImportCandidate> {
    let base = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let home = dirs::home_dir();
    let mut blocks = Vec::new();
    read_blocks(path, &base, home.as_deref(), 0, &mut blocks);
    let mut out: Vec<ImportCandidate> = Vec::new();
    for b in &blocks {
        let Some(pats) = &b.patterns else { continue };
        for alias in pats.iter().filter(|p| !has_wildcard(p)) {
            if out.iter().any(|c| &c.alias == alias) || !safe_token(alias) {
                continue;
            }
            let mut c = ImportCandidate { alias: alias.clone(), file: b.file.to_string_lossy().into_owned(), ..Default::default() };
            // First value wins, over every block that matches, in file order.
            for m in blocks.iter().filter(|m| m.patterns.as_deref().is_some_and(|p| patterns_match(p, alias))) {
                for (k, v) in &m.options {
                    match k.as_str() {
                        "hostname" if c.hostname.is_none() => c.hostname = Some(v.replace("%h", alias)),
                        "user" if c.user.is_none() => c.user = Some(v.clone()),
                        "port" if c.port.is_none() => c.port = v.parse().ok(),
                        "proxyjump" if c.proxy_jump.is_none() && v != "none" => c.proxy_jump = Some(v.clone()),
                        _ => {}
                    }
                }
            }
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Config;

    #[test]
    fn hosts_round_trip_and_stay_tidy() {
        let text = r#"
[ssh]
idle_close_mins = 5

[ssh_hosts.staging]
label = "Staging web"
alias = "staging"
default_dir = "/srv/app"

[ssh_hosts.db1]
hostname = "203.0.113.10"
user = "deploy"
port = 2222
access = "read_only"
tint = "red"
sudo = true
"#;
        let cfg: Config = toml::from_str(text).unwrap();
        assert_eq!(cfg.ssh.idle_close_mins, 5);
        assert!(cfg.ssh.audit, "audit is on by default");
        assert_eq!(cfg.ssh.read_allow, default_read_allow());
        let st = &cfg.ssh_hosts["staging"];
        assert_eq!(st.access, HostAccess::Ask, "new hosts ask");
        assert_eq!(st.display_label("staging"), "Staging web");
        assert_eq!(st.target(), "staging");
        assert!(!st.is_production() && !st.sudo && !st.login_shell);
        let db = &cfg.ssh_hosts["db1"];
        assert_eq!(db.access, HostAccess::ReadOnly);
        assert_eq!(db.target(), "deploy@203.0.113.10:2222");
        assert!(db.is_production());

        let out = toml::to_string_pretty(&cfg).unwrap();
        assert!(!out.contains("read_allow"), "defaults are not written: {out}");
        assert!(!out.contains("login_shell"), "{out}");
        let again: Config = toml::from_str(&out).unwrap();
        assert_eq!(again, cfg);

        let empty = toml::to_string_pretty(&Config::default()).unwrap();
        assert!(!empty.contains("ssh"), "{empty}");
    }

    fn host(f: impl FnOnce(&mut SshHost)) -> SshHost {
        let mut h = SshHost { hostname: Some("example.com".into()), ..Default::default() };
        f(&mut h);
        h
    }

    #[test]
    fn validation_rejects_injection_and_bad_fields() {
        assert!(host(|_| {}).check().is_ok());
        assert_eq!(host(|h| h.alias = Some("x".into())).check().unwrap_err().0, "alias");
        assert_eq!(host(|h| h.hostname = None).check().unwrap_err().0, "hostname");
        for bad in ["-oProxyCommand=touch /tmp/x", "two words", "tab\there", "nl\nx", ""] {
            let h = SshHost { hostname: Some(bad.into()), ..Default::default() };
            // Empty strings are dropped by normalize; check the rest.
            if !bad.is_empty() {
                assert_eq!(h.check().unwrap_err().0, "hostname", "{bad:?}");
            }
        }
        assert_eq!(host(|h| h.user = Some("-l".into())).check().unwrap_err().0, "user");
        assert_eq!(host(|h| h.proxy_jump = Some("-J x".into())).check().unwrap_err().0, "proxy_jump");
        assert_eq!(host(|h| h.identity_file = Some("-i".into())).check().unwrap_err().0, "identity_file");
        assert_eq!(host(|h| h.port = Some(0)).check().unwrap_err().0, "port");
        for ok in ["", "/srv/app", "~", "~/www"] {
            assert!(host(|h| h.default_dir = ok.into()).check().is_ok(), "{ok}");
        }
        for bad in ["srv/app", "~root/x", "./x"] {
            assert_eq!(host(|h| h.default_dir = bad.into()).check().unwrap_err().0, "default_dir", "{bad}");
        }

        let mut cfg = Config::default();
        cfg.ssh_hosts.insert("bad id".into(), host(|_| {}));
        assert!(cfg.validate().unwrap_err().to_string().contains("bad id"));
        let mut cfg = Config::default();
        cfg.ssh_hosts.insert("web".into(), host(|h| {
            h.label = Some("  Web  ".into());
            h.user = Some(" ".into());
            h.allow = vec![" systemctl status ".into(), "".into()];
        }));
        cfg.validate().unwrap();
        let h = &cfg.ssh_hosts["web"];
        assert_eq!(h.label.as_deref(), Some("Web"));
        assert_eq!(h.user, None);
        assert_eq!(h.allow, vec!["systemctl status"]);
    }

    #[test]
    fn glob_and_patterns() {
        assert!(glob_match("*.corp", "web.corp"));
        assert!(!glob_match("*.corp", "web.corp.x"));
        assert!(glob_match("db?", "db1"));
        assert!(glob_match("*", "anything"));
        let p = vec!["*.corp".to_string(), "!secret.corp".to_string()];
        assert!(patterns_match(&p, "web.corp"));
        assert!(!patterns_match(&p, "secret.corp"));
    }

    #[test]
    fn import_follows_include_and_skips_wildcards() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path();
        std::fs::create_dir_all(ssh.join("config.d")).unwrap();
        std::fs::write(
            ssh.join("config"),
            "# top\nInclude config.d/*.conf\n\nHost staging\n  HostName 203.0.113.10\n  User deploy\n\nHost web web-alt\n    Hostname=web.example.com\n    Port 2222\n    ProxyJump bastion\n\nHost *.corp !secret.corp\n  User corpuser\n\nHost secret.corp api.corp\n  Port 2200\n\nMatch host x\n  User nobody\n\nHost *\n  User fallback\n  ServerAliveInterval 30\n",
        )
        .unwrap();
        std::fs::write(ssh.join("config.d/10-lab.conf"), "Host lab\n  HostName %h.lan\n  User \"pi\"\n").unwrap();
        std::fs::write(ssh.join("config.d/notes.txt"), "Host ignored\n").unwrap();

        let c = import_candidates(&ssh.join("config"));
        let names: Vec<&str> = c.iter().map(|x| x.alias.as_str()).collect();
        assert_eq!(names, ["lab", "staging", "web", "web-alt", "secret.corp", "api.corp"]);
        let get = |a: &str| c.iter().find(|x| x.alias == a).unwrap().clone();
        let lab = get("lab");
        assert_eq!((lab.hostname.as_deref(), lab.user.as_deref()), (Some("lab.lan"), Some("pi")));
        assert!(lab.file.ends_with("10-lab.conf"));
        let st = get("staging");
        assert_eq!((st.hostname.as_deref(), st.user.as_deref(), st.port), (Some("203.0.113.10"), Some("deploy"), None));
        let web = get("web-alt");
        assert_eq!((web.hostname.as_deref(), web.port, web.proxy_jump.as_deref()), (Some("web.example.com"), Some(2222), Some("bastion")));
        assert_eq!(web.user.as_deref(), Some("fallback"), "Host * applies last");
        assert_eq!(get("api.corp").user.as_deref(), Some("corpuser"));
        assert_eq!(get("secret.corp").user.as_deref(), Some("fallback"), "negated pattern skipped");
        assert_eq!(get("secret.corp").port, Some(2200));

        // A missing file or an Include loop is harmless.
        assert!(import_candidates(&ssh.join("nope")).is_empty());
        std::fs::write(ssh.join("loop"), "Include loop\nHost a\n").unwrap();
        assert_eq!(import_candidates(&ssh.join("loop")).first().map(|c| c.alias.as_str()), Some("a"));
    }
}

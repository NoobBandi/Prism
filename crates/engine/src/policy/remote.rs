//! Approval policy for calls on SSH hosts (`ssh_exec`, `ssh_read_file`,
//! `ssh_write_file`, `ssh_apply_patch`), and the rule that keeps local
//! `ssh` / `scp` / `rsync` from going around it.
//!
//! There is no sandbox and no checkpoint on a remote host, so the policy is
//! stricter than the local one and scoped per host. The host's access level
//! and the conversation's approval level combine; the stricter one wins:
//!
//! | call | read_only | ask | trusted + Always ask | trusted + Risky only | trusted + Full auto |
//! | --- | --- | --- | --- | --- | --- |
//! | deny rule (global, `[ssh] deny`, host) or catastrophic `rm` | Reject | Reject | Reject | Reject | Reject |
//! | `su`, `pkexec`, `doas` without `-n`, sudo reading its password itself (`-S`, `-A`) | Reject | Reject | Reject | Reject | Reject |
//! | `sudo …` | Reject | Ask¹ | Ask¹ | Ask¹ | Ask¹ |
//! | reaches another host (`ssh`, `scp`, `rsync host:` …) | Reject | Ask¹ | Ask¹ | Ask¹ | Ask¹ |
//! | compound command (`;` `&&` `\|` `>` `$(` …) | Reject | Ask | Ask | Ask | Allow |
//! | simple command on the read list or host `allow` | Allow | Allow | Allow | Allow | Allow |
//! | … that names a sensitive file | Ask | Ask | Ask | Ask | Allow |
//! | simple command with a prefix approved for this host in this chat | Reject | Allow | Allow | Allow | Allow |
//! | other simple command | Reject | Ask | Ask | Ask | Allow |
//! | `ssh_read_file`, normal path | Allow | Allow | Allow | Allow | Allow |
//! | `ssh_read_file`, sensitive path | Ask | Ask | Ask | Ask | Allow |
//! | `ssh_write_file` / `ssh_apply_patch` | Reject | Ask² | Ask² | Allow, sensitive paths Ask | Allow |
//!
//! ¹ never remembered for the conversation. ² unless allowed for this host
//! in this chat. A **production** host (any `tint`) never takes "allow for
//! this chat", and every command or write that isn't a read asks each
//! time, Full auto included.

use prism_config::{HostAccess, ShellRules, SshConfig, SshHost};
use prism_protocol::{ApprovalKind, ApprovalPolicy};

use super::shell::analyze;
use super::{denied_reason, starts_with_words, Decision, SessionApprovals, FIND_UNSAFE};

/// Programs that open a connection to another computer.
const HOST_PROGRAMS: &[&str] = &[
    "ssh", "slogin", "sftp", "scp", "mosh", "mosh-client", "sshpass", "autossh", "ssh-copy-id", "ansible",
    "ansible-playbook", "pssh", "parallel-ssh", "pdsh",
];

/// Shells whose `-c` script is looked into.
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"];

/// Shell words a command can start after (`then reboot`, `! grep`).
const SHELL_KEYWORDS: &[&str] = &["if", "then", "else", "elif", "do", "while", "until", "!"];

fn basename(w: &str) -> &str {
    w.rsplit('/').next().unwrap_or(w)
}

fn is_assignment(w: &str) -> bool {
    w.find('=').is_some_and(|i| i > 0 && w[..i].chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

/// The words of a simple command from its real program on: leading
/// `VAR=value`, and wrappers (`sudo -n -u root`, `env`, `nice -n 5`,
/// `timeout 10`, `xargs -I{}` …) with their own options removed. Unlike
/// the local `strip_wrappers`, each wrapper's options that take a value
/// are known, so `sudo -n reboot` is `reboot`.
pub fn strip_to_program(words: &[String]) -> &[String] {
    let mut i = 0;
    loop {
        while i < words.len() && is_assignment(&words[i]) {
            i += 1;
        }
        let Some(w) = words.get(i) else { break };
        let b = basename(w);
        // `if x; then reboot; fi`: the program after a keyword.
        if SHELL_KEYWORDS.contains(&w.as_str()) {
            i += 1;
            continue;
        }
        let takes: &[&str] = match b {
            "sudo" => &["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R"],
            "doas" => &["-u", "-C"],
            "nice" | "ionice" => &["-n", "-c"],
            "env" => &["-u", "-C", "-S"],
            "timeout" => &["-s", "-k"],
            "xargs" => &["-I", "-n", "-P", "-L", "-d", "-s", "-E", "-a"],
            "watch" => &["-n"],
            "stdbuf" | "nohup" | "time" | "command" | "builtin" | "exec" | "busybox" | "chroot" => &[],
            _ => break,
        };
        i += 1;
        while i < words.len() && words[i].starts_with('-') && words[i] != "--" {
            i += if takes.contains(&words[i].as_str()) { 2 } else { 1 };
        }
        if words.get(i).map(String::as_str) == Some("--") {
            i += 1;
        }
        if b == "timeout" && i < words.len() {
            i += 1; // the duration
        }
        if b == "env" {
            while i < words.len() && is_assignment(&words[i]) {
                i += 1;
            }
        }
    }
    &words[i.min(words.len())..]
}

/// The script of `bash -c '<script>'` / `eval …`, to look into it as well.
fn inner_script(words: &[String]) -> Option<String> {
    let w = strip_to_program(words);
    let prog = basename(w.first()?);
    if prog == "eval" {
        return Some(w[1..].join(" "));
    }
    if SHELLS.contains(&prog) {
        let i = w.iter().position(|a| a == "-c" || (a.starts_with('-') && !a.starts_with("--") && a.ends_with('c')))?;
        return w.get(i + 1).cloned();
    }
    None
}

/// The bodies of the command substitutions in `command`: `$(…)` and
/// `` `…` `` (also inside double quotes; not inside single quotes).
fn substitutions(command: &str) -> Vec<String> {
    let chars: Vec<char> = command.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let (mut single, mut double) = (false, false);
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && !single {
            i += 2;
            continue;
        }
        if c == '\'' && !double {
            single = !single;
        } else if c == '"' && !single {
            double = !double;
        } else if !single && c == '$' && chars.get(i + 1) == Some(&'(') {
            let start = i + 2;
            let mut depth = 1;
            let mut j = start;
            while j < chars.len() && depth > 0 {
                match chars[j] {
                    '(' => depth += 1,
                    ')' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            let end = if depth == 0 { j - 1 } else { j };
            out.push(chars[start..end].iter().collect());
            i = j;
            continue;
        } else if !single && c == '`' {
            let start = i + 1;
            let end = chars[start..].iter().position(|&c| c == '`').map_or(chars.len(), |p| start + p);
            out.push(chars[start..end].iter().collect());
            i = end + 1;
            continue;
        }
        i += 1;
    }
    out
}

/// Every simple command of `command`, with the scripts of `sh -c` / `eval`
/// and command substitutions (`$(…)`, backticks) looked into (a few levels
/// deep).
pub(crate) fn all_segments(command: &str) -> Vec<Vec<String>> {
    fn go(command: &str, depth: usize, out: &mut Vec<Vec<String>>) {
        if depth < 3 {
            for inner in substitutions(command) {
                go(&inner, depth + 1, out);
            }
        }
        for seg in analyze(command).segments {
            if depth < 3 {
                if let Some(inner) = inner_script(&seg) {
                    go(&inner, depth + 1, out);
                }
            }
            out.push(seg);
        }
    }
    let mut out = Vec::new();
    go(command, 0, &mut out);
    out
}

/// Whether a command opens a connection to another computer: `ssh`, `scp`,
/// `sftp`, `mosh`, `rsync` with a `host:` argument, anything with an
/// `ssh://` address (`docker -H ssh://…`), also inside `sh -c` / `eval`.
///
/// Run locally through `shell`, such a command would go around every host's
/// own rules, so it always asks (even in Full auto) and is never remembered.
pub fn reaches_host(command: &str) -> bool {
    all_segments(command).iter().any(|seg| {
        if seg.iter().any(|w| w.contains("ssh://")) {
            return true;
        }
        let w = strip_to_program(seg);
        let Some(prog) = w.first().map(|p| basename(p)) else { return false };
        if HOST_PROGRAMS.contains(&prog) {
            return true;
        }
        prog == "rsync"
            && w[1..].iter().any(|a| {
                (!a.starts_with('-') && a.contains(':')) || a == "-e" || a.starts_with("--rsh") || (a.starts_with("-e") && a.len() > 2 && !a.starts_with("--"))
            })
    })
}

/// How a command uses `sudo` (or `doas`, `su`, `pkexec`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sudo {
    No,
    /// `sudo …` (or `doas -n`): there is no terminal, so it fails instead of
    /// waiting; Prism asks the user for the password when it wants one.
    Plain,
    /// Another way to become root, which would want a password in a way Prism
    /// can't answer, or one written into the command (`sudo -S`, `-A`).
    Other,
}

const ELEVATE: &[&str] = &["sudo", "doas", "su", "pkexec", "run0"];
/// Wrappers that may come before `sudo` (not `sudo` itself).
const PRE_WRAPPERS: &[&str] = &["env", "command", "builtin", "exec", "nohup", "time", "nice", "xargs", "timeout", "stdbuf"];

fn sudo_in(seg: &[String]) -> Sudo {
    let mut i = 0;
    while i < seg.len() {
        let w = seg[i].as_str();
        let assign = w.contains('=') && !w.starts_with('-') && w[..w.find('=').unwrap_or(0)].chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if assign {
            i += 1;
            continue;
        }
        if PRE_WRAPPERS.contains(&basename(w)) {
            i += 1;
            while i < seg.len() && (seg[i].starts_with('-') || (basename(w) == "timeout" && seg[i].chars().all(|c| c.is_ascii_digit() || c == '.' || c == 's' || c == 'm'))) {
                i += 1;
            }
            continue;
        }
        break;
    }
    let Some(prog) = seg.get(i).map(|p| basename(p)) else { return Sudo::No };
    if !ELEVATE.contains(&prog) {
        return Sudo::No;
    }
    if prog == "doas" {
        return if seg[i + 1..].iter().take_while(|a| a.starts_with('-')).any(|a| a == "-n") { Sudo::Plain } else { Sudo::Other };
    }
    if prog != "sudo" {
        return Sudo::Other;
    }
    // Options up to the command; some take the next word.
    let mut j = i + 1;
    while let Some(a) = seg.get(j).filter(|a| a.starts_with('-') && *a != "--") {
        let flags = !a.starts_with("--") && a[1..].chars().all(|c| "nEHPSbiklsAKv".contains(c));
        if a == "--stdin" || a == "--askpass" || (flags && a.contains(['S', 'A'])) {
            return Sudo::Other;
        }
        j += if a.len() == 2 && "ughpCDrtUTR".contains(&a[1..]) { 2 } else { 1 };
    }
    Sudo::Plain
}

/// The strongest `sudo` use in a command (also inside `sh -c`).
pub fn sudo_use(command: &str) -> Sudo {
    let mut out = Sudo::No;
    for seg in all_segments(command) {
        match sudo_in(&seg) {
            Sudo::Other => return Sudo::Other,
            Sudo::Plain => out = Sudo::Plain,
            Sudo::No => {}
        }
    }
    out
}

/// Whether one remote deny pattern matches. A pattern that starts with a
/// letter or digit is a program and arguments: `passwd` refuses `passwd
/// root` but not `cat /etc/passwd`, `mkfs` also `mkfs.ext4`, `dd of=/dev/`
/// any `dd` with an argument starting `of=/dev/`. Others (`:(){`) match
/// anywhere in the command.
fn remote_pattern_match(command: &str, segments: &[Vec<String>], pattern: &str) -> bool {
    let pw: Vec<&str> = pattern.split_whitespace().collect();
    let Some(first) = pw.first() else { return false };
    if !first.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) {
        let collapsed: String = command.split_whitespace().collect::<Vec<_>>().join(" ");
        return collapsed.contains(&pw.join(" ")) || collapsed.replace(' ', "").contains(&pw.join(""));
    }
    segments.iter().any(|seg| {
        let w = strip_to_program(seg);
        let Some(prog) = w.first().map(|p| basename(p)) else { return false };
        let prog_ok = prog == *first || prog.strip_prefix(*first).is_some_and(|r| r.starts_with('.'));
        prog_ok
            && pw[1..].iter().all(|p| {
                w[1..].iter().any(|a| {
                    a == p
                        || (p.len() > 1 && (p.ends_with('=') || p.ends_with('/')) && a.starts_with(p))
                        || (*p == "/" && matches!(a.as_str(), "/" | "/*" | "//" | "/."))
                })
            })
    })
}

/// Whether some simple command of `segments` runs the program `name`
/// (`mkfs` also `mkfs.ext4`): as its program, after a host program
/// (`ssh web reboot`), or after `find -exec`. Mentions of the word as an
/// argument (`grep shutdown log`, `obj.shutdown()` in a heredoc) don't count.
pub(crate) fn runs_program(segments: &[Vec<String>], name: &str) -> bool {
    let is = |w: &str| {
        let b = basename(w);
        b == name || b.strip_prefix(name).is_some_and(|r| r.starts_with('.'))
    };
    let names_it = |w: &str| all_segments(w).iter().any(|s| strip_to_program(s).first().is_some_and(|p| is(p)));
    segments.iter().any(|seg| {
        let w = strip_to_program(seg);
        let Some(prog) = w.first() else { return false };
        if is(prog) {
            return true;
        }
        let b = basename(prog);
        if HOST_PROGRAMS.contains(&b) {
            return w[1..].iter().any(|a| names_it(a));
        }
        b == "find"
            && w.windows(2).any(|p| matches!(p[0].as_str(), "-exec" | "-execdir" | "-ok" | "-okdir") && names_it(&p[1]))
    })
}

/// A one-word pattern naming a program (`reboot`, `mkfs`).
pub(crate) fn program_word(p: &str) -> bool {
    !p.trim().contains(char::is_whitespace) && p.trim().chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
}

/// Why a command is refused on a host: the global `[shell] deny` (and the
/// catastrophic `rm` rules), `[ssh] deny` and the host's `deny`. One-word
/// global patterns (`reboot`) refuse the program, not every mention of the
/// word, so `grep reboot /var/log/syslog` still works on a server.
pub fn remote_denied_reason(command: &str, global: &ShellRules, ssh: &SshConfig, host: &SshHost) -> Option<String> {
    let segments = all_segments(command);
    let (words, rest): (Vec<String>, Vec<String>) = global.deny.iter().cloned().partition(|p| program_word(p));
    let substring_rules = ShellRules { deny: rest, ..global.clone() };
    for seg in &segments {
        if let Some(r) = denied_reason(&seg.join(" "), &substring_rules) {
            return Some(r);
        }
    }
    if let Some(r) = denied_reason(command, &substring_rules) {
        return Some(r);
    }
    if let Some(p) = words.iter().find(|p| remote_pattern_match(command, &segments, p)) {
        return Some(format!("matches deny rule `{p}`"));
    }
    ssh.deny
        .iter()
        .chain(host.deny.iter())
        .find(|p| remote_pattern_match(command, &segments, p))
        .map(|p| format!("matches the remote deny rule `{p}`"))
}

/// Forms of read-list commands that write, run programs or change the
/// system: never auto-allowed, whatever the read list says.
fn writes_anyway(words: &[String]) -> bool {
    let Some(prog) = words.first().map(|w| basename(w)) else { return true };
    let has = |set: &[&str]| words[1..].iter().any(|w| set.contains(&w.as_str()));
    let any_prefix = |p: &str| words[1..].iter().any(|w| w.starts_with(p));
    let positional = || words[1..].iter().any(|w| !w.starts_with('-'));
    match prog {
        "find" => has(FIND_UNSAFE),
        "journalctl" => any_prefix("--vacuum") || has(&["--rotate", "--flush", "--relinquish-var", "--smart-relinquish-var", "--sync", "--setup-keys", "--update-catalog"]),
        "git" => match words.get(1).map(String::as_str) {
            Some("branch") => {
                let listing = has(&["--list", "-l", "-a", "--all", "-r", "--remotes", "--contains", "--merged", "--no-merged", "--points-at", "--show-current"]);
                has(&["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description", "-f", "--force"])
                    || any_prefix("--set-upstream-to=")
                    || (words[2..].iter().any(|w| !w.starts_with('-')) && !listing)
            }
            Some("diff" | "log" | "show") => any_prefix("--output") || any_prefix("--ext-diff"),
            Some("remote") => words.len() > 3,
            _ => false,
        },
        "date" => has(&["-s", "--set"]) || any_prefix("--set="),
        "hostname" => positional() || has(&["-F", "--file", "-b", "--boot"]),
        "ip" => {
            let obj_ok = matches!(words.get(1).map(String::as_str), Some("addr" | "address" | "a" | "route" | "r" | "link" | "l"));
            let verb_ok = words.len() == 2 || matches!(words.get(2).map(String::as_str), Some("show" | "list" | "ls" | "s"));
            !(obj_ok && verb_ok)
        }
        "mount" => words.len() > 1 && !(words.len() == 2 && words[1] == "-l"),
        "ss" => has(&["-K", "--kill"]),
        "rg" => any_prefix("--pre"),
        "nginx" => has(&["-s"]),
        "apachectl" | "apache2ctl" => has(&["-k"]),
        "file" => has(&["-C", "--compile"]),
        "docker" | "podman" => has(&["--rm", "-d", "--detach"]) && words.get(1).map(String::as_str) != Some("ps"),
        "timedatectl" | "hostnamectl" => !(words.len() == 1 || matches!(words[1].as_str(), "status" | "show" | "list-timezones" | "timesync-status" | "show-timesync")),
        "dmesg" => has(&["-C", "--clear", "-c", "--read-clear", "-n", "--console-level", "-D", "--console-off", "-E", "--console-on"]),
        "sort" | "tree" => words[1..].iter().any(|w| w.starts_with("-o") || w.starts_with("--output")),
        // `uniq IN OUT` writes OUT.
        "uniq" => words[1..].iter().filter(|w| !w.starts_with('-')).count() > 1,
        "sensors" => has(&["-s", "--set"]),
        "nvidia-smi" => {
            matches!(words.get(1).map(String::as_str), Some("mig" | "drain" | "conf-compute" | "vgpu"))
                || has(&[
                    "-pm", "--persistence-mode", "-pl", "--power-limit", "-r", "--gpu-reset", "-c", "--compute-mode", "-e", "--ecc-config", "-ac",
                    "--applications-clocks", "-rac", "--reset-applications-clocks", "-lgc", "--lock-gpu-clocks", "-rgc", "--reset-gpu-clocks", "-lmc",
                    "--lock-memory-clocks", "-rmc", "--reset-memory-clocks", "-mig", "--multi-instance-gpu", "-am", "--accounting-mode", "-caa",
                    "--clear-accounted-apps", "--auto-boost-default", "--auto-boost-permission", "-dm", "--driver-model", "-fdm", "--force-driver-model",
                ])
                || any_prefix("--persistence-mode=") || any_prefix("--power-limit=") || any_prefix("--compute-mode=")
        }
        _ => false,
    }
}

/// Words that look like paths (for the sensitive-file check of read commands).
fn names_sensitive(words: &[String]) -> bool {
    words[1..].iter().any(|w| {
        let p = w.split_once('=').map(|(_, v)| v).unwrap_or(w);
        (p.contains('/') || p.starts_with('.') || p.starts_with('~') || p.starts_with("id_") || p.ends_with(".pem") || p.ends_with(".key"))
            && is_sensitive_remote_path(p)
    })
}

/// Whether a command runs on a host without asking: every command of the
/// line (one, or several joined by `|`, `;`, `&&`, `||`) starts with an
/// entry of `[ssh] read_allow` or the host's `allow`, in no form that writes
/// (`find -delete`, `git branch -D`, `date -s` …), and nothing but
/// `/dev/null` is redirected to (no files, no substitution, no subshell).
pub fn read_allowed(command: &str, ssh: &SshConfig, host: &SshHost) -> bool {
    let a = analyze(command);
    !a.risky
        && !a.segments.is_empty()
        && a.segments.iter().all(|words| !writes_anyway(words) && ssh.read_allow.iter().chain(host.allow.iter()).any(|p| starts_with_words(words, p)))
}

/// Files that are sensitive to read or change on a host: ssh keys and
/// config, `/etc/shadow`, sudoers, root's home, `.env*`, keys and
/// certificates, cloud and cluster credentials, `/proc/*/environ`.
pub fn is_sensitive_remote_path(path: &str) -> bool {
    let p = path.trim();
    if p.is_empty() {
        return false;
    }
    if p == "/root" || p.starts_with("/root/") || p.starts_with("/etc/sudoers") || p.starts_with("/etc/ssh/") {
        return true;
    }
    if p.starts_with("/proc/") && p.ends_with("/environ") {
        return true;
    }
    let comps: Vec<&str> = p.split('/').filter(|c| !c.is_empty() && *c != ".").collect();
    if comps.iter().any(|c| matches!(*c, ".ssh" | ".aws" | ".kube" | ".gnupg" | ".azure" | ".config/gcloud")) {
        return true;
    }
    if p.contains(".docker/config.json") || p.contains(".config/gcloud") {
        return true;
    }
    let Some(name) = comps.last() else { return false };
    matches!(*name, "shadow" | "gshadow" | "shadow-" | "gshadow-" | ".netrc" | ".git-credentials" | ".pgpass" | ".npmrc" | ".pypirc" | "credentials")
        || name.starts_with(".env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("id_ecdsa")
        || name.starts_with("id_dsa")
        || name.ends_with(".pem")
        || name.ends_with(".key")
        || name.ends_with(".p12")
        || name.ends_with(".pfx")
}

/// A host and the rules that apply to it, for [`evaluate_remote`].
pub struct RemoteRules<'a> {
    /// `[shell]`: its deny list applies on hosts too.
    pub global: &'a ShellRules,
    pub ssh: &'a SshConfig,
    pub host_id: &'a str,
    pub host: &'a SshHost,
}

/// Whether "allow for this chat" may be offered and remembered for a
/// command on this host.
pub fn command_session_ok(command: &str, host: &SshHost) -> bool {
    !host.is_production() && sudo_use(command) == Sudo::No && !reaches_host(command)
}

/// Evaluate a call on an SSH host (see the module table). Kinds that aren't
/// remote are refused: they never come here.
pub fn evaluate_remote(tool: &str, kind: &ApprovalKind, policy: ApprovalPolicy, session: &SessionApprovals, rules: &RemoteRules) -> Decision {
    let level = rules.host.access;
    let prod = rules.host.is_production();
    let full_auto = level == HostAccess::Trusted && policy == ApprovalPolicy::FullAuto;
    // Auto-run something that isn't a read: Full auto on a trusted host,
    // never on a production one.
    let auto = full_auto && !prod;
    match kind {
        ApprovalKind::RemoteCommand { command, .. } => {
            if command.trim().is_empty() {
                return Decision::Reject("empty command".into());
            }
            if let Some(reason) = remote_denied_reason(command, rules.global, rules.ssh, rules.host) {
                return Decision::Reject(format!("Command refused by the policy for {}: {reason}", rules.host_id));
            }
            match sudo_use(command) {
                Sudo::No => {}
                Sudo::Other => {
                    return Decision::Reject(
                        "Run it as `sudo <command>`: Prism asks the user for the password when the host wants one. su, pkexec and `sudo -S` / `-A` can't be used, and a password never belongs in a command.".into(),
                    )
                }
                // The user says yes each time, Full auto included.
                Sudo::Plain => {
                    return match level {
                        HostAccess::ReadOnly => Decision::Reject(read_only_reason(rules.host_id)),
                        _ => Decision::Ask,
                    }
                }
            }
            if reaches_host(command) {
                return match level {
                    HostAccess::ReadOnly => Decision::Reject(read_only_reason(rules.host_id)),
                    _ => Decision::Ask,
                };
            }
            let analysis = analyze(command);
            if read_allowed(command, rules.ssh, rules.host) {
                let sensitive = analysis.segments.iter().any(|w| names_sensitive(w));
                return if sensitive && !full_auto { Decision::Ask } else { Decision::Allow };
            }
            let Some(words) = analysis.simple() else {
                return match level {
                    HostAccess::ReadOnly => Decision::Reject(read_only_reason(rules.host_id)),
                    _ if auto => Decision::Allow,
                    _ => Decision::Ask,
                };
            };
            if level == HostAccess::ReadOnly {
                return Decision::Reject(read_only_reason(rules.host_id));
            }
            if !prod && session.allows_remote_command(rules.host_id, words) {
                return Decision::Allow;
            }
            if auto {
                Decision::Allow
            } else {
                Decision::Ask
            }
        }
        ApprovalKind::RemoteFileRead { path, .. } => {
            if is_sensitive_remote_path(path) && !full_auto {
                Decision::Ask
            } else {
                Decision::Allow
            }
        }
        ApprovalKind::RemoteFileChange { path, .. } => {
            let sensitive = path.split(',').map(str::trim).any(is_sensitive_remote_path);
            match level {
                HostAccess::ReadOnly => Decision::Reject(read_only_reason(rules.host_id)),
                _ if auto => Decision::Allow,
                HostAccess::Trusted if policy == ApprovalPolicy::DangerousOnly && !sensitive && !prod => Decision::Allow,
                _ if !prod && session.remote_tools.contains(&(rules.host_id.to_string(), tool.to_string())) => Decision::Allow,
                _ => Decision::Ask,
            }
        }
        _ => Decision::Reject("not a call on an SSH host".into()),
    }
}

fn read_only_reason(host: &str) -> String {
    format!(
        "{host} is read only: the agent may read files and run read commands (ls, cat, grep, git status, systemctl status …) there, nothing else. Ask the user to change its access in Settings › SSH Hosts if more is needed."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn local_ssh_family_is_recognised() {
        for c in [
            "ssh prod 'rm -rf /srv'",
            "scp a.txt prod:/tmp/",
            "sftp prod",
            "rsync -av ./dist/ prod:/srv/app/",
            "rsync -e ssh a b",
            "mosh prod",
            "sshpass -p x ssh prod",
            "autossh -M 0 prod",
            "sudo ssh prod",
            "env FOO=1 ssh prod",
            "bash -c 'ssh prod uptime'",
            "sh -lc \"scp x y:z\"",
            "eval ssh prod",
            "docker -H ssh://deploy@prod ps",
            "DOCKER_HOST=ssh://prod docker ps",
            "git status && ssh prod",
            "xargs ssh",
            "ansible all -m ping",
        ] {
            assert!(reaches_host(c), "{c}");
        }
        for c in ["ls", "rsync -av ./a/ ./b/", "git push", "echo ssh", "grep ssh notes.txt", "cat ~/.ssh/config", "ssh-keygen -lf key.pub", "ssh-add -l"] {
            assert!(!reaches_host(c), "{c}");
        }
    }

    #[test]
    fn wrappers_are_stripped_with_their_options() {
        assert_eq!(strip_to_program(&w("sudo -n reboot")), &w("reboot")[..]);
        assert_eq!(strip_to_program(&w("sudo -n -u root systemctl stop x")), &w("systemctl stop x")[..]);
        assert_eq!(strip_to_program(&w("FOO=1 env BAR=2 nice -n 5 timeout 10 ssh prod")), &w("ssh prod")[..]);
        assert_eq!(strip_to_program(&w("xargs -I {} rm {}")), &w("rm {}")[..]);
        assert!(strip_to_program(&w("sudo")).is_empty());
        assert!(reaches_host("sudo -n ssh prod"));
    }

    #[test]
    fn sudo_forms() {
        for c in ["systemctl status nginx", "grep sudo /var/log/auth.log"] {
            assert_eq!(sudo_use(c), Sudo::No, "{c}");
        }
        for c in [
            "sudo -n systemctl restart nginx",
            "sudo systemctl restart nginx",
            "sudo --non-interactive true",
            "sudo -nE env",
            "sudo -u n whoami",
            "FOO=1 nohup sudo x",
            "echo x | sudo tee /etc/f",
            "bash -c 'sudo id'",
            "timeout 5 sudo -n id",
            "sudo -u root grep -S x /etc/f",
        ] {
            assert_eq!(sudo_use(c), Sudo::Plain, "{c}");
        }
        for c in ["su -c id", "pkexec id", "doas id", "echo pw | sudo -S id", "sudo -u root -S id", "sudo -kS id", "sudo -A id", "sudo id && su -"] {
            assert_eq!(sudo_use(c), Sudo::Other, "{c}");
        }
    }

    fn rules() -> (ShellRules, SshConfig) {
        (ShellRules::default(), SshConfig::default())
    }

    #[test]
    fn remote_denies() {
        let (g, s) = rules();
        let h = SshHost { deny: vec!["systemctl stop".into()], ..Default::default() };
        for c in [
            "reboot",
            "sudo -n reboot",
            "shutdown -h now",
            "poweroff",
            "init 0",
            "mkfs.ext4 /dev/sdb1",
            "dd if=/dev/zero of=/dev/sda bs=1M",
            "wipefs -a /dev/sdb",
            "iptables -F",
            "nft flush ruleset",
            "ufw disable",
            "userdel bob",
            "passwd root",
            "crontab -r",
            "chmod -R 777 /",
            "rm -rf /",
            "rm -rf /etc",
            "sudo -n rm -rf --no-preserve-root /",
            ":(){ :|:& };:",
            "systemctl stop nginx",
            "bash -c 'reboot'",
            "ls && reboot",
        ] {
            assert!(remote_denied_reason(c, &g, &s, &h).is_some(), "{c}");
        }
        for c in [
            "cat /etc/passwd",
            "grep reboot /var/log/syslog",
            "systemctl status nginx",
            "systemctl restart nginx",
            "chmod 644 /srv/app/index.html",
            "chmod -R 755 /srv/app",
            "rm -rf /srv/app/tmp",
            "journalctl -u nginx",
        ] {
            assert!(remote_denied_reason(c, &g, &s, &h).is_none(), "{c}: {:?}", remote_denied_reason(c, &g, &s, &h));
        }
    }

    #[test]
    fn remote_read_list() {
        let (_, s) = rules();
        let h = SshHost { allow: vec!["systemctl restart nginx".into()], ..Default::default() };
        for c in [
            "ls -la /srv/app",
            "cat /etc/nginx/nginx.conf",
            "tail -n 200 /var/log/nginx/error.log",
            "grep -rn TODO src",
            "find . -name '*.log'",
            "git status",
            "git log --oneline -5",
            "git branch",
            "git branch -a",
            "git branch --list 'feat/*'",
            "git remote -v",
            "systemctl status nginx",
            "journalctl -u nginx --since today",
            "docker ps -a",
            "docker logs web",
            "docker stats --no-stream",
            "kubectl get pods",
            "ss -tlnp",
            "ip addr",
            "ip route show",
            "df -h",
            "mount",
            "date",
            "hostname -f",
            "nginx -t",
            "systemctl restart nginx",
        ] {
            assert!(read_allowed(c, &s, &h), "{c}");
        }
        for c in [
            "find . -delete",
            "find / -name x -exec rm {} ;",
            "journalctl --vacuum-time=2d",
            "git branch -D main",
            "git branch new-feature",
            "git diff --output=/tmp/x",
            "git remote -v add x y",
            "date -s 2020-01-01",
            "hostname newname",
            "ip route add default via 10.0.0.1",
            "ip addr add 10.0.0.2/24 dev eth0",
            "ip link set eth0 down",
            "mount /dev/sdb1 /mnt",
            "ss -K dst 10.0.0.1",
            "rg --pre ./evil x",
            "nginx -t -s stop",
            "docker stats",
            "docker run --rm alpine",
            "systemctl restart apache2",
            "ls | sh",
            "cat x > y",
            "sudo cat /etc/shadow",
            "env",
            "printenv",
            // Chains are reads only when every command is one, with nothing written.
            "ps aux | sh",
            "cat x | tee y",
            "ls > out.txt",
            "ls 2>err.log",
            "ls >> /dev/null",
            "echo $(rm -rf /)",
            "echo `id`",
            "ls &",
            "ls &> /tmp/x",
            "df -h; rm -rf /tmp/x",
            "nvidia-smi -pm 1",
            "nvidia-smi mig -cgi 9",
            "timedatectl set-time 10:00",
            "hostnamectl set-hostname x",
            "sort -o out in",
            "tree -o listing.txt",
            "uniq in out",
            "dmesg -C",
            "sensors -s",
        ] {
            assert!(!read_allowed(c, &s, &h), "{c}");
        }
        for c in [
            "lspci | grep -i -E 'vga|3d'",
            "nvidia-smi 2>/dev/null || echo no-gpu",
            "ps aux | grep python | head -5",
            "df -h && free -h; uptime",
            "echo $HOME",
            "docker ps 2>&1 | grep web",
            "ls -l /var/log/syslog; id",
            "nvidia-smi --query-gpu=name,memory.used --format=csv",
            "timedatectl",
            "docker service ls",
            "journalctl -u nginx -n 50 --no-pager | tail -20",
            "cat /proc/meminfo > /dev/null",
        ] {
            assert!(read_allowed(c, &s, &h), "{c}");
        }
    }

    #[test]
    fn sensitive_remote_paths() {
        for p in [
            "~/.ssh/id_ed25519",
            "/home/deploy/.ssh/authorized_keys",
            "/etc/shadow",
            "/etc/sudoers",
            "/etc/sudoers.d/90-deploy",
            "/root/.bash_history",
            "/root",
            "/srv/app/.env",
            "/srv/app/.env.production",
            "/etc/ssl/private/site.key",
            "cert.pem",
            "~/.aws/credentials",
            "~/.kube/config",
            "~/.docker/config.json",
            "~/.netrc",
            "~/.git-credentials",
            "~/.pgpass",
            "/proc/1234/environ",
            "/etc/ssh/sshd_config",
        ] {
            assert!(is_sensitive_remote_path(p), "{p}");
        }
        for p in ["/etc/nginx/nginx.conf", "/srv/app/index.html", "~/notes.txt", "/var/log/syslog", "/etc/passwd", "README.md"] {
            assert!(!is_sensitive_remote_path(p), "{p}");
        }
        assert!(names_sensitive(&w("cat /srv/app/.env")));
        assert!(names_sensitive(&w("grep -r pass ~/.ssh")));
        assert!(!names_sensitive(&w("cat /etc/hosts")));
    }
}

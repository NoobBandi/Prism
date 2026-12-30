//! ssh command lines (pure, so every option is tested).
//!
//! - Safety options are always forced on the command line, which overrides
//!   `~/.ssh/config`: no agent, X11 or port forwarding, no local or remote
//!   commands from the config, no TTY, quiet logs.
//! - The host token always comes after `--`; user, port, key and jump host
//!   go as `-l` / `-p` / `-i` / `-J`. Host fields are validated on save
//!   (no leading `-`, no spaces): nothing can become an option.
//! - Comfort options (`ConnectTimeout`, `ServerAlive*`) only fill gaps the
//!   user's config leaves, as `ssh -G` reports them.
//! - Prism never sets `StrictHostKeyChecking=accept-new` or `no`: the master
//!   asks (through askpass), execs run in `BatchMode` and can't accept anything.

use std::collections::BTreeMap;
use std::path::Path;

/// A host as ssh should reach it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHost {
    pub id: String,
    pub label: String,
    /// The alias or host name given to ssh (after `--`).
    pub target: String,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
    /// `user@host:port` for dialogs and logs.
    pub display: String,
    pub default_dir: String,
    pub login_shell: bool,
}

impl ResolvedHost {
    pub fn from_config(id: &str, h: &prism_config::SshHost) -> Self {
        ResolvedHost {
            id: id.to_string(),
            label: h.display_label(id).to_string(),
            target: h.alias.clone().or_else(|| h.hostname.clone()).unwrap_or_default(),
            user: h.user.clone(),
            port: h.port,
            identity_file: h.identity_file.clone(),
            proxy_jump: h.proxy_jump.clone(),
            display: h.target(),
            default_dir: h.default_dir.clone(),
            login_shell: h.login_shell,
        }
    }
}

/// Options that are always forced.
pub const FORCED: &[&str] = &[
    "ForwardAgent=no",
    "ForwardX11=no",
    "ClearAllForwardings=yes",
    "PermitLocalCommand=no",
    "RemoteCommand=none",
    "LogLevel=ERROR",
];

/// Comfort options to add because the user's config leaves them unset.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Comfort {
    pub connect_timeout: bool,
    pub server_alive: bool,
}

impl Comfort {
    /// From `ssh -G` output: fill only what is at ssh's default.
    pub fn from_effective(eff: &BTreeMap<String, String>) -> Self {
        let unset = |k: &str, default: &str| eff.get(k).map(|v| v == default).unwrap_or(true);
        Comfort { connect_timeout: unset("connecttimeout", "none"), server_alive: unset("serveraliveinterval", "0") }
    }

    fn args(self, out: &mut Vec<String>) {
        if self.connect_timeout {
            opt(out, "ConnectTimeout=10");
        }
        if self.server_alive {
            opt(out, "ServerAliveInterval=15");
            opt(out, "ServerAliveCountMax=3");
        }
    }
}

fn opt(out: &mut Vec<String>, o: &str) {
    out.push("-o".into());
    out.push(o.into());
}

fn forced(out: &mut Vec<String>) {
    for o in FORCED {
        opt(out, o);
    }
}

/// No terminal, whatever the config says; or one (`sudo`), without `~` escapes.
fn terminal(out: &mut Vec<String>, tty: bool) {
    opt(out, if tty { "RequestTTY=force" } else { "RequestTTY=no" });
    if tty {
        opt(out, "EscapeChar=none");
    }
}

fn control(out: &mut Vec<String>, cm: &Path) {
    opt(out, &format!("ControlPath={}", cm.display()));
}

/// `-l user -p port -i key -J jump -- target`.
fn host_args(h: &ResolvedHost, out: &mut Vec<String>) {
    if let Some(u) = &h.user {
        out.extend(["-l".into(), u.clone()]);
    }
    if let Some(p) = h.port {
        out.extend(["-p".into(), p.to_string()]);
    }
    if let Some(i) = &h.identity_file {
        out.extend(["-i".into(), i.clone()]);
    }
    if let Some(j) = &h.proxy_jump {
        out.extend(["-J".into(), j.clone()]);
    }
    out.push("--".into());
    out.push(h.target.clone());
}

/// The ControlMaster process Prism keeps per host (Unix).
pub fn master(h: &ResolvedHost, cm: &Path, comfort: Comfort) -> Vec<String> {
    let mut a = vec!["-N".into(), "-T".into()];
    opt(&mut a, "ControlMaster=yes");
    opt(&mut a, "ControlPersist=no");
    control(&mut a, cm);
    forced(&mut a);
    terminal(&mut a, false);
    opt(&mut a, "StrictHostKeyChecking=ask");
    comfort.args(&mut a);
    host_args(h, &mut a);
    a
}

/// One command over the master (`cm`), or — without multiplexing
/// (Windows) — over its own connection, which may then ask through askpass.
/// `tty`: on a terminal of its own.
pub fn exec(h: &ResolvedHost, cm: Option<&Path>, comfort: Comfort, tty: bool, remote_command: &str) -> Vec<String> {
    let mut a = vec![if tty { "-tt" } else { "-T" }.into()];
    if let Some(cm) = cm {
        opt(&mut a, "ControlMaster=no");
        control(&mut a, cm);
        opt(&mut a, "BatchMode=yes");
    }
    forced(&mut a);
    terminal(&mut a, tty);
    if cm.is_none() {
        opt(&mut a, "StrictHostKeyChecking=ask");
    }
    comfort.args(&mut a);
    host_args(h, &mut a);
    a.push(remote_command.into());
    a
}

/// `ssh -O check|exit` on the master.
pub fn control_cmd(h: &ResolvedHost, cm: &Path, cmd: &str) -> Vec<String> {
    let mut a = vec!["-O".into(), cmd.into()];
    control(&mut a, cm);
    host_args(h, &mut a);
    a
}

/// `ssh -G`: the effective settings (no connection is made).
pub fn effective(h: &ResolvedHost) -> Vec<String> {
    let mut a = vec!["-G".into()];
    host_args(h, &mut a);
    a
}

/// `ssh -G` output: lower-case keys, first value wins.
pub fn parse_effective(out: &str) -> BTreeMap<String, String> {
    let mut m = BTreeMap::new();
    for line in out.lines() {
        if let Some((k, v)) = line.trim().split_once(' ') {
            m.entry(k.to_ascii_lowercase()).or_insert_with(|| v.trim().to_string());
        }
    }
    m
}

/// A control socket path that fits: `<dir>/<16 hex of the host id>`, in
/// `$PRISM_HOME/ssh/cm` when that is short and plain enough (sockets are
/// limited to 104 bytes on macOS and 108 on Linux, ssh adds a temporary
/// suffix while it creates one, and `%` or spaces would be misread),
/// otherwise in `$TMPDIR/prism-<uid>` or `/tmp/prism-<uid>`.
pub fn socket_dir(home_dir: &Path, tmp: &Path, uid: u32) -> std::path::PathBuf {
    let fits = |d: &Path| {
        let s = d.to_string_lossy();
        s.len() + 1 + 16 + 20 < 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-".contains(c))
    };
    let preferred = home_dir.join("ssh").join("cm");
    if fits(&preferred) {
        return preferred;
    }
    let t = tmp.join(format!("prism-{uid}"));
    if fits(&t) {
        return t;
    }
    std::path::PathBuf::from(format!("/tmp/prism-{uid}"))
}

/// The socket name for a host id (short, fixed length, file-name safe).
/// `scope` (the Prism home) keeps two Prisms — the app and a dev server —
/// from sharing a socket in the common temp folder.
pub fn socket_name(scope: &str, host_id: &str) -> String {
    format!("{:016x}", crate::mcp::fnv1a64(format!("{scope}\0{host_id}").as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h() -> ResolvedHost {
        ResolvedHost {
            id: "web".into(),
            label: "Web".into(),
            target: "web.example.com".into(),
            user: Some("deploy".into()),
            port: Some(2222),
            identity_file: Some("~/.ssh/id_deploy".into()),
            proxy_jump: Some("bastion".into()),
            display: "deploy@web.example.com:2222".into(),
            default_dir: String::new(),
            login_shell: false,
        }
    }

    fn has_opt(a: &[String], o: &str) -> bool {
        a.windows(2).any(|w| w[0] == "-o" && w[1] == o)
    }

    #[test]
    fn master_forces_safety_and_asks_for_new_keys() {
        let cm = Path::new("/tmp/prism-501/0123456789abcdef");
        let a = master(&h(), cm, Comfort { connect_timeout: true, server_alive: false });
        assert_eq!(&a[..2], ["-N", "-T"]);
        for o in FORCED.iter().chain(["ControlMaster=yes", "ControlPersist=no", "StrictHostKeyChecking=ask", "ConnectTimeout=10"].iter()) {
            assert!(has_opt(&a, o), "{o}: {a:?}");
        }
        assert!(has_opt(&a, "ControlPath=/tmp/prism-501/0123456789abcdef"));
        assert!(!has_opt(&a, "ServerAliveInterval=15"));
        assert!(!a.iter().any(|x| x.contains("accept-new") || x.contains("StrictHostKeyChecking=no")));
        // Host fields as their own options, the host after `--`, last.
        let n = a.len();
        assert_eq!(&a[n - 10..], ["-l", "deploy", "-p", "2222", "-i", "~/.ssh/id_deploy", "-J", "bastion", "--", "web.example.com"]);
    }

    #[test]
    fn exec_uses_the_master_in_batch_mode() {
        let cm = Path::new("/tmp/x/s");
        let a = exec(&h(), Some(cm), Comfort::default(), false, "/bin/sh -c 'true'");
        assert!(has_opt(&a, "BatchMode=yes") && has_opt(&a, "ControlMaster=no") && has_opt(&a, "ControlPath=/tmp/x/s"));
        assert!(!has_opt(&a, "StrictHostKeyChecking=ask"), "an exec never accepts a key");
        assert_eq!(a.last().unwrap(), "/bin/sh -c 'true'");
        assert_eq!(a[a.len() - 2], "web.example.com");
        assert_eq!(a[a.len() - 3], "--");
        // Windows: its own connection, which may ask.
        let w = exec(&h(), None, Comfort { connect_timeout: true, server_alive: true }, false, "x");
        assert!(!w.iter().any(|x| x.starts_with("Control") || x == "BatchMode=yes"));
        assert!(has_opt(&w, "StrictHostKeyChecking=ask") && has_opt(&w, "ServerAliveInterval=15") && has_opt(&w, "ServerAliveCountMax=3"));
        for o in FORCED {
            assert!(has_opt(&w, o));
        }
        assert!(has_opt(&a, "RequestTTY=no") && has_opt(&w, "RequestTTY=no"));
        // sudo: a terminal, and a password that starts with `~` is only a password.
        let t = exec(&h(), Some(cm), Comfort::default(), true, "x");
        assert!(t[0] == "-tt" && has_opt(&t, "RequestTTY=force") && has_opt(&t, "EscapeChar=none") && has_opt(&t, "ForwardAgent=no"));
    }

    #[test]
    fn an_alias_that_looks_like_an_option_stays_a_host_name() {
        // Validation refuses it on save; even so it would come after `--`.
        let mut x = h();
        x.target = "-oProxyCommand=touch /tmp/pwned".into();
        x.user = None;
        x.port = None;
        x.identity_file = None;
        x.proxy_jump = None;
        let a = exec(&x, Some(Path::new("/s")), Comfort::default(), false, "true");
        let dd = a.iter().position(|s| s == "--").unwrap();
        assert_eq!(a[dd + 1], "-oProxyCommand=touch /tmp/pwned");
        assert!(!a[..dd].iter().any(|s| s.contains("ProxyCommand")));
        assert!(prism_config::SshHost { hostname: Some(x.target.clone()), ..Default::default() }.check().is_err());
    }

    #[test]
    fn control_and_effective() {
        let a = control_cmd(&h(), Path::new("/s"), "check");
        assert_eq!(&a[..2], ["-O", "check"]);
        let g = effective(&h());
        assert_eq!(g[0], "-G");
        assert_eq!(g.last().unwrap(), "web.example.com");
        let eff = parse_effective("hostname web.example.com\nuser deploy\nport 22\nconnecttimeout none\nserveraliveinterval 30\nidentityfile ~/.ssh/a\nidentityfile ~/.ssh/b\n");
        assert_eq!(eff["identityfile"], "~/.ssh/a");
        assert_eq!(Comfort::from_effective(&eff), Comfort { connect_timeout: true, server_alive: false });
        assert_eq!(Comfort::from_effective(&BTreeMap::new()), Comfort { connect_timeout: true, server_alive: true });
    }

    #[test]
    fn sockets_fit_the_path_limit() {
        let short = socket_dir(Path::new("/Users/me/.prism"), Path::new("/var/folders/ab/T"), 501);
        assert_eq!(short, Path::new("/Users/me/.prism/ssh/cm"));
        let long = Path::new("/private/tmp/claude-501/s/904652043416/scratchpad/ssh-home-with-a-long-name");
        let d = socket_dir(long, Path::new("/var/folders/xy/T"), 501);
        assert_eq!(d, Path::new("/var/folders/xy/T/prism-501"));
        let spaced = socket_dir(Path::new("/Users/me/Library/Application Support/Prism"), Path::new("/tmp"), 7);
        assert_eq!(spaced, Path::new("/tmp/prism-7"));
        let n = socket_name("/Users/me/.prism", "staging");
        assert_eq!(n.len(), 16);
        assert_ne!(n, socket_name("/Users/me/.prism", "prod"));
        assert_ne!(n, socket_name("/tmp/dev-home", "staging"), "another Prism home, another socket");
        assert!(d.join(&n).to_string_lossy().len() + 20 < 104);
    }
}

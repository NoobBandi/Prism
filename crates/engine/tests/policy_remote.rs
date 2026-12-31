//! The approval decision table for calls on SSH hosts (policy::remote), row
//! by row and level by level, plus session approvals keyed by host,
//! production hosts and the local ssh / scp / rsync rule.

use prism_config::{HostAccess, ShellRules, SshConfig, SshHost};
use prism_engine::policy::{evaluate, evaluate_remote, Decision, RemoteRules, SessionApprovals};
use prism_protocol::{ApprovalKind, ApprovalPolicy};

use ApprovalPolicy::{AlwaysAsk, DangerousOnly, FullAuto};
use HostAccess::{Ask, ReadOnly, Trusted};

fn host(access: HostAccess) -> SshHost {
    SshHost { alias: Some("staging".into()), access, ..Default::default() }
}

fn rc(command: &str, session_ok: bool) -> ApprovalKind {
    ApprovalKind::RemoteCommand {
        host: "staging".into(),
        host_label: "Staging".into(),
        target: "staging".into(),
        command: command.into(),
        cwd: "/srv/app".into(),
        session_ok,
        asks_password: false,
    }
}

fn write(path: &str) -> ApprovalKind {
    ApprovalKind::RemoteFileChange { host: "staging".into(), host_label: "Staging".into(), target: "staging".into(), path: path.into(), diff: String::new(), session_ok: true }
}

fn read(path: &str) -> ApprovalKind {
    ApprovalKind::RemoteFileRead { host: "staging".into(), host_label: "Staging".into(), target: "staging".into(), path: path.into() }
}

fn tool_of(k: &ApprovalKind) -> &'static str {
    match k {
        ApprovalKind::RemoteCommand { .. } => "ssh_exec",
        ApprovalKind::RemoteFileRead { .. } => "ssh_read_file",
        _ => "ssh_write_file",
    }
}

fn eval_with(kind: &ApprovalKind, h: &SshHost, policy: ApprovalPolicy, session: &SessionApprovals) -> Decision {
    let global = ShellRules::default();
    let ssh = SshConfig::default();
    evaluate_remote(tool_of(kind), kind, policy, session, &RemoteRules { global: &global, ssh: &ssh, host_id: "staging", host: h })
}

fn eval(kind: &ApprovalKind, h: &SshHost, policy: ApprovalPolicy) -> Decision {
    eval_with(kind, h, policy, &SessionApprovals::default())
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum D {
    Allow,
    Ask,
    Reject,
}

fn d(x: Decision) -> D {
    match x {
        Decision::Allow => D::Allow,
        Decision::Ask => D::Ask,
        Decision::Reject(_) => D::Reject,
    }
}

/// The five columns of the table: read_only, ask, trusted + always ask,
/// trusted + risky only, trusted + full auto. read_only and ask don't
/// depend on the conversation's level: every level is checked against
/// their column.
fn row(kind: &ApprovalKind, h: SshHost, want: [D; 5]) {
    let name = format!("{kind:?}");
    for p in [AlwaysAsk, DangerousOnly, FullAuto] {
        let mut ro = h.clone();
        ro.access = ReadOnly;
        assert_eq!(d(eval(kind, &ro, p)), want[0], "read_only/{p:?}: {name}");
        let mut ask = h.clone();
        ask.access = Ask;
        assert_eq!(d(eval(kind, &ask, p)), want[1], "ask/{p:?}: {name}");
    }
    let mut tr = h.clone();
    tr.access = Trusted;
    assert_eq!(d(eval(kind, &tr, AlwaysAsk)), want[2], "trusted/always ask: {name}");
    assert_eq!(d(eval(kind, &tr, DangerousOnly)), want[3], "trusted/risky only: {name}");
    assert_eq!(d(eval(kind, &tr, FullAuto)), want[4], "trusted/full auto: {name}");
}

use D::{Allow as A, Ask as Q, Reject as R};

#[test]
fn deny_rules_reject_everywhere() {
    let mut h = host(Ask);
    h.deny = vec!["systemctl stop".into()];
    for c in ["reboot", "rm -rf /", "mkfs.ext4 /dev/sdb", "systemctl stop nginx", "passwd root", "sudo -n reboot"] {
        row(&rc(c, true), h.clone(), [R, R, R, R, R]);
    }
}

#[test]
fn sudo_rows() {
    // No setting for it: sudo asks every time, Full auto included
    // (read only refuses it). The old per-host switch changes nothing.
    let h = host(Ask);
    row(&rc("sudo -n systemctl restart nginx", false), h.clone(), [R, Q, Q, Q, Q]);
    let mut on = host(Ask);
    on.sudo = true;
    row(&rc("sudo -n systemctl restart nginx", false), on, [R, Q, Q, Q, Q]);
    row(&rc("sudo -n tail /var/log/syslog | grep x", false), h.clone(), [R, Q, Q, Q, Q]);
    // The same without -n: Prism asks the user for the password.
    row(&rc("sudo systemctl restart nginx", false), h.clone(), [R, Q, Q, Q, Q]);
    // A password in the command, or another way to become root: refused.
    row(&rc("echo pw | sudo -S systemctl restart nginx", false), h.clone(), [R, R, R, R, R]);
    let Decision::Reject(why) = eval(&rc("su -c reboot-later", false), &h, AlwaysAsk) else { panic!() };
    assert!(why.contains("sudo <command>"), "{why}");
    // Never remembered.
    let mut s = SessionApprovals::default();
    s.record("ssh_exec", &rc("sudo -n systemctl restart nginx", true));
    assert!(s.remote_prefixes.is_empty());
}

#[test]
fn compound_simple_and_read_rows() {
    // Reads joined with |, && or ; are reads; one command that isn't makes it ask.
    row(&rc("cat /etc/hosts | grep web", true), host(Ask), [A, A, A, A, A]);
    row(&rc("df -h && free -h 2>/dev/null", true), host(Ask), [A, A, A, A, A]);
    row(&rc("cat /etc/hosts | sh", true), host(Ask), [R, Q, Q, Q, A]);
    row(&rc("cat /etc/hosts > /tmp/h", true), host(Ask), [R, Q, Q, Q, A]);
    row(&rc("cat /srv/app/.env | grep KEY", true), host(Ask), [Q, Q, Q, Q, A]);
    row(&rc("cd /srv && git pull", true), host(Ask), [R, Q, Q, Q, A]);
    row(&rc("tail -n 100 /var/log/nginx/error.log", true), host(Ask), [A, A, A, A, A]);
    row(&rc("systemctl status nginx", true), host(Ask), [A, A, A, A, A]);
    row(&rc("git status", true), host(Ask), [A, A, A, A, A]);
    // A read command on a sensitive file asks (Full auto on a trusted host allows).
    row(&rc("cat /srv/app/.env", true), host(Ask), [Q, Q, Q, Q, A]);
    row(&rc("systemctl restart nginx", true), host(Ask), [R, Q, Q, Q, A]);
    row(&rc("find . -delete", true), host(Ask), [R, Q, Q, Q, A]);
    // The host's own allow list.
    let mut h = host(Ask);
    h.allow = vec!["systemctl restart nginx".into()];
    row(&rc("systemctl restart nginx", true), h, [A, A, A, A, A]);
}

#[test]
fn reaching_another_host_always_asks() {
    for c in ["ssh prod uptime", "scp x prod:/tmp", "rsync -a . prod:/srv"] {
        row(&rc(c, false), host(Ask), [R, Q, Q, Q, Q]);
    }
}

#[test]
fn file_rows() {
    row(&read("/etc/nginx/nginx.conf"), host(Ask), [A, A, A, A, A]);
    row(&read("~/.ssh/id_ed25519"), host(Ask), [Q, Q, Q, Q, A]);
    row(&read("/srv/app/.env"), host(Ask), [Q, Q, Q, Q, A]);
    row(&write("/srv/app/index.html"), host(Ask), [R, Q, Q, A, A]);
    row(&write("/srv/app/index.html, /srv/app/.env"), host(Ask), [R, Q, Q, Q, A]);
}

#[test]
fn session_approvals_are_keyed_by_host() {
    let mut s = SessionApprovals::default();
    s.record("ssh_exec", &rc("systemctl restart nginx", true));
    let h = host(Ask);
    assert_eq!(d(eval_with(&rc("systemctl restart php-fpm", true), &h, AlwaysAsk, &s)), A, "same prefix, same host");
    assert_eq!(d(eval_with(&rc("systemctl stop-all x", true), &h, AlwaysAsk, &s)), Q);
    // The same command on another host still asks.
    let other = ApprovalKind::RemoteCommand { host: "prod".into(), host_label: "Prod".into(), target: "prod".into(), command: "systemctl restart nginx".into(), cwd: "/".into(), session_ok: true, asks_password: false };
    let global = ShellRules::default();
    let ssh = SshConfig::default();
    let r = evaluate_remote("ssh_exec", &other, AlwaysAsk, &s, &RemoteRules { global: &global, ssh: &ssh, host_id: "prod", host: &h });
    assert_eq!(d(r), Q);
    // A remembered prefix doesn't open up a read-only host.
    assert_eq!(d(eval_with(&rc("systemctl restart nginx", true), &host(ReadOnly), AlwaysAsk, &s)), R);
    // Compound commands are never covered by a remembered prefix.
    assert_eq!(d(eval_with(&rc("systemctl restart nginx && rm -rf /srv/x", true), &h, AlwaysAsk, &s)), Q);
    // Writes: remembered per host and tool.
    s.record("ssh_write_file", &write("/srv/app/a"));
    assert_eq!(d(eval_with(&write("/srv/app/b"), &h, AlwaysAsk, &s)), A);
    assert_eq!(d(eval_with(&write("/srv/app/b"), &host(ReadOnly), AlwaysAsk, &s)), R);
    // session_ok = false (as the tool sends it for production hosts) is not remembered.
    let mut s2 = SessionApprovals::default();
    s2.record("ssh_exec", &rc("systemctl restart nginx", false));
    assert!(s2.remote_prefixes.is_empty());
    // Sensitive reads are asked each time.
    s2.record("ssh_read_file", &read("/srv/app/.env"));
    assert_eq!(d(eval_with(&read("/srv/app/.env"), &h, AlwaysAsk, &s2)), Q);
}

#[test]
fn production_hosts_ask_every_change_even_in_full_auto() {
    let mut h = host(Trusted);
    h.tint = Some("red".into());
    let mut s = SessionApprovals::default();
    s.remote_prefixes.insert(("staging".into(), "systemctl restart".into()));
    s.remote_tools.insert(("staging".into(), "ssh_write_file".into()));
    assert_eq!(d(eval_with(&rc("systemctl restart nginx", true), &h, FullAuto, &s)), Q);
    assert_eq!(d(eval_with(&rc("ls -la", true), &h, FullAuto, &s)), A, "reads still run");
    assert_eq!(d(eval_with(&write("/srv/x"), &h, FullAuto, &s)), Q);
    assert_eq!(d(eval_with(&write("/srv/x"), &h, DangerousOnly, &s)), Q);
    assert_eq!(d(eval_with(&rc("a && b", true), &h, FullAuto, &s)), Q);
}

fn local(c: &str) -> ApprovalKind {
    ApprovalKind::Command { command: c.into(), cwd: "/ws".into(), sandbox_denied: None, always: vec![], ssh: true }
}

#[test]
fn local_ssh_through_shell_always_asks_and_is_never_remembered() {
    let rules = ShellRules::default();
    for p in [AlwaysAsk, DangerousOnly, FullAuto] {
        for c in ["ssh prod 'rm -rf /srv'", "scp a prod:/tmp", "rsync -av . prod:/srv", "bash -c 'ssh prod'", "sudo -n ssh prod"] {
            assert_eq!(d(evaluate("shell", &local(c), p, &SessionApprovals::default(), &rules)), Q, "{c} {p:?}");
        }
    }
    let mut s = SessionApprovals::default();
    s.record("shell", &local("ssh prod uptime"));
    assert!(s.command_prefixes.is_empty());
    assert_eq!(d(evaluate("shell", &local("ssh prod uptime"), AlwaysAsk, &s, &rules)), Q);
    // Even with `ssh` on the allow list.
    let mut allow = ShellRules::default();
    allow.allow.push("ssh".into());
    assert_eq!(d(evaluate("shell", &local("ssh prod"), FullAuto, &SessionApprovals::default(), &allow)), Q);
    // A remote kind never passes the local table.
    assert_eq!(d(evaluate("ssh_exec", &rc("ls", true), FullAuto, &SessionApprovals::default(), &rules)), R);
}

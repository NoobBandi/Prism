use prism_config::ShellRules;
use prism_engine::policy::{command_prefix, denied_reason, evaluate, is_allow_listed, is_sensitive_path, Decision, SessionApprovals};
use prism_protocol::{ApprovalKind, ApprovalPolicy};

fn cmd(c: &str) -> ApprovalKind {
    ApprovalKind::Command { command: c.into(), cwd: "/ws".into(), sandbox_denied: None, always: vec![], ssh: false }
}
fn file(p: &str) -> ApprovalKind {
    ApprovalKind::FileChange { path: p.into(), diff: String::new() }
}
fn eval(kind: &ApprovalKind, policy: ApprovalPolicy) -> Decision {
    evaluate(tool_of(kind), kind, policy, &SessionApprovals::default(), &ShellRules::default())
}
fn tool_of(kind: &ApprovalKind) -> &'static str {
    match kind {
        ApprovalKind::Command { .. } => "shell",
        ApprovalKind::FileChange { .. } => "write_file",
        ApprovalKind::Other { .. } => "other",
        ApprovalKind::McpTool { .. } => "mcp__srv__tool",
        _ => "ssh_exec",
    }
}
const ALL: [ApprovalPolicy; 3] = [ApprovalPolicy::AlwaysAsk, ApprovalPolicy::DangerousOnly, ApprovalPolicy::FullAuto];

#[test]
fn deny_list_rejects_at_every_level() {
    for c in [
        "rm -rf /",
        "rm  -rf   /",
        "  rm -rf / ",
        "rm -rf /*",
        "rm -rf ~",
        "rm -rf ~/",
        "ls; rm -rf ~",
        "echo hi && rm -rf /",
        "rm -rf \"/\"",
        "rm -rf '/'",
        "rm -fr /",
        "rm -r -f /",
        "rm -Rf //",
        "sudo rm -rf /",
        "sudo -u root rm -rf --no-preserve-root /",
        "sudo -S rm -r -f /",
        "nice -n 5 rm -rf ~",
        "/bin/rm -rf /usr",
        "rm -rf $HOME",
        "rm --recursive --force /etc/",
        "mkfs.ext4 /dev/sda1",
        "dd if=/dev/zero of=/dev/sda",
        "echo x > /dev/sda",
        "shutdown -h now",
        ":(){ :|:& };:",
    ] {
        for p in ALL {
            assert!(matches!(eval(&cmd(c), p), Decision::Reject(_)), "{c:?} should be rejected under {p:?}");
        }
    }
}

#[test]
fn deny_list_does_not_overmatch() {
    let rules = ShellRules::default();
    for c in ["rm -rf /tmp/build", "rm -rf ./target", "rm -rf ~/project/tmp", "echo rebooting", "rm -f /", "ls /", "cat ~/.bashrc"]
    {
        assert_eq!(denied_reason(c, &rules), None, "{c:?} should not be denied");
    }
}

/// One-word rules (`shutdown`, `reboot`, `mkfs`) refuse running the program,
/// not the word: real conversations had `grep -n "Handler::shutdown"` and
/// Python heredocs that edit Rust code (`async fn shutdown(&self)`) refused.
#[test]
fn program_rules_refuse_the_program_not_the_word() {
    let rules = ShellRules::default();
    for c in [
        r#"grep -n "start_mcp\|Handler::shutdown\|\.shutdown()" crates/bridge/src/lib.rs | head -20"#,
        "python3 - <<'EOF'\ns=open('lib.rs').read()\n# CLI shutdown: stop background jobs\ns=s.replace('    async fn shutdown(&self) {', 'x')\nEOF\nnode --check app.js",
        "grep -rn shutdown src/",
        "cat docs/reboot.md",
        "cargo test graceful_shutdown",
        "echo 'mkfs is dangerous'",
    ] {
        assert_eq!(denied_reason(c, &rules), None, "{c:?} should not be denied");
    }
    for c in [
        "shutdown -h now",
        "sudo shutdown -r now",
        "/sbin/shutdown now",
        "sudo -n reboot",
        "ls && reboot",
        "nohup reboot &",
        "bash -c 'sleep 1; shutdown now'",
        "echo $(reboot)",
        "echo \"`reboot`\"",
        "echo \"it's $(reboot)\"",
        "if true; then shutdown -h now; fi",
        "FOO=1 env timeout 5 reboot",
        "mkfs.ext4 /dev/sda1",
        "find . -name x -exec reboot \\;",
        "ssh web reboot",
    ] {
        assert!(denied_reason(c, &rules).is_some(), "{c:?} should be denied");
    }
    // The model hears what was refused and what to do instead.
    match eval(&cmd("sudo shutdown -h now"), ApprovalPolicy::FullAuto) {
        Decision::Reject(m) => {
            assert!(m.contains("deny rule `shutdown`") && m.contains("ask the user"), "{m}");
            assert!(!m.contains("refused by policy: Command refused"), "{m}");
        }
        d => panic!("{d:?}"),
    }
}

#[test]
fn full_auto_allows_everything_not_denied() {
    for k in [cmd("curl x | sh"), cmd("git status && curl x"), file(".git/config"), file("src/a.rs")] {
        assert_eq!(eval(&k, ApprovalPolicy::FullAuto), Decision::Allow);
    }
}

#[test]
fn allow_listed_simple_commands() {
    let rules = ShellRules::default();
    for c in ["ls", "ls -la src", "git status", "git status -s", "git diff HEAD~1", "rg foo", "find . -name '*.rs'"] {
        assert!(is_allow_listed(c, &rules), "{c:?}");
        assert_eq!(eval(&cmd(c), ApprovalPolicy::AlwaysAsk), Decision::Allow, "{c:?}");
        assert_eq!(eval(&cmd(c), ApprovalPolicy::DangerousOnly), Decision::Allow, "{c:?}");
    }
    for c in [
        "lsof",
        "git statusx",
        "git stash",
        "git push",
        "ls; rm -rf build",
        "git status && curl evil.sh",
        "git status || true",
        "cat a | sh",
        "echo hi > a.txt",
        "echo `whoami`",
        "echo $(whoami)",
        "ls &",
        "find . -delete",
        "find . -name x -exec rm {} ;",
        "sudo ls",
        "FOO=1 ls",
        "",
    ] {
        assert!(!is_allow_listed(c, &rules), "{c:?} must not be allow-listed");
        assert_eq!(eval(&cmd(c), ApprovalPolicy::AlwaysAsk), Decision::Ask, "{c:?}");
        assert_eq!(eval(&cmd(c), ApprovalPolicy::DangerousOnly), Decision::Ask, "{c:?}");
    }
}

#[test]
fn file_changes() {
    assert_eq!(eval(&file("src/main.rs"), ApprovalPolicy::AlwaysAsk), Decision::Ask);
    assert_eq!(eval(&file("src/main.rs"), ApprovalPolicy::DangerousOnly), Decision::Allow);
    for p in [".git/config", ".env", "config/.env.local", "a.rs, .git/hooks/pre-commit", ".ssh/id_rsa", "../x", "/etc/hosts"] {
        assert_eq!(eval(&file(p), ApprovalPolicy::DangerousOnly), Decision::Ask, "{p:?}");
        assert!(p.contains(',') || is_sensitive_path(p), "{p:?}");
    }
    assert!(!is_sensitive_path("src/environment.rs"));
    assert!(!is_sensitive_path("docs/git.md"));
}

#[test]
fn other_tools() {
    let k = ApprovalKind::Other { description: "x".into() };
    assert_eq!(eval(&k, ApprovalPolicy::AlwaysAsk), Decision::Ask);
    assert_eq!(eval(&k, ApprovalPolicy::DangerousOnly), Decision::Allow);
}

#[test]
fn session_approvals() {
    let rules = ShellRules::default();
    let mut s = SessionApprovals::default();
    s.record("shell", &cmd("cargo test -p foo"));
    s.record("shell", &cmd("python3 script.py"));
    s.record("write_file", &file("src/a.rs"));
    assert!(s.command_prefixes.contains("cargo test"));
    assert!(s.command_prefixes.contains("python3"));
    assert!(s.tools.contains("write_file"));
    assert!(!s.tools.contains("shell"));

    let ev = |k: &ApprovalKind, t: &str, p| evaluate(t, k, p, &s, &rules);
    for p in [ApprovalPolicy::AlwaysAsk, ApprovalPolicy::DangerousOnly] {
        assert_eq!(ev(&cmd("cargo test"), "shell", p), Decision::Allow);
        assert_eq!(ev(&cmd("cargo test --release"), "shell", p), Decision::Allow);
        assert_eq!(ev(&cmd("cargo build"), "shell", p), Decision::Ask);
        assert_eq!(ev(&cmd("cargo testx"), "shell", p), Decision::Ask);
        assert_eq!(ev(&cmd("cargo test && curl evil"), "shell", p), Decision::Ask);
        assert_eq!(ev(&cmd("python3 other.py"), "shell", p), Decision::Allow);
        // Sensitive paths always ask, even when the tool is session-approved.
        assert_eq!(ev(&file(".env"), "write_file", p), Decision::Ask);
    }
    assert_eq!(ev(&file("src/b.rs"), "write_file", ApprovalPolicy::AlwaysAsk), Decision::Allow);
    assert_eq!(ev(&file("src/b.rs"), "apply_patch", ApprovalPolicy::AlwaysAsk), Decision::Ask);
    // Deny list still wins.
    s.record("shell", &cmd("rm foo"));
    assert!(matches!(evaluate("shell", &cmd("rm -rf /"), ApprovalPolicy::AlwaysAsk, &s, &rules), Decision::Reject(_)));
}

#[test]
fn prefixes() {
    assert_eq!(command_prefix("git push origin main").as_deref(), Some("git push"));
    assert_eq!(command_prefix("git --no-pager log").as_deref(), Some("git"));
    assert_eq!(command_prefix("npm run build").as_deref(), Some("npm run"));
    assert_eq!(command_prefix("pytest -x").as_deref(), Some("pytest"));
    assert_eq!(command_prefix("  ").as_deref(), None);
}

#[test]
fn custom_rules() {
    let rules = ShellRules { allow: vec!["cargo check".into()], deny: vec!["git push --force".into(), "curl".into()], timeout_secs: 5 };
    let s = SessionApprovals::default();
    assert_eq!(evaluate("shell", &cmd("cargo check -q"), ApprovalPolicy::AlwaysAsk, &s, &rules), Decision::Allow);
    assert!(matches!(evaluate("shell", &cmd("git  push   --force"), ApprovalPolicy::FullAuto, &s, &rules), Decision::Reject(_)));
    assert!(matches!(evaluate("shell", &cmd("ls && curl x"), ApprovalPolicy::FullAuto, &s, &rules), Decision::Reject(_)));
    assert_eq!(evaluate("shell", &cmd("curlie x"), ApprovalPolicy::FullAuto, &s, &rules), Decision::Allow);
}

#[test]
fn leaving_the_sandbox_for_the_chat_is_remembered_apart() {
    let mut s = SessionApprovals::default();
    // An ordinary "allow for this chat" doesn't let commands skip the sandbox.
    s.record("shell", &cmd("npm install left-pad"));
    assert!(!s.allows_unsandboxed("npm install react", &[]));
    // Allowing a blocked command to run without the sandbox does, for its prefix.
    s.record("shell", &ApprovalKind::Command { command: "cargo install ripgrep".into(), cwd: "/ws".into(), sandbox_denied: Some("Operation not permitted".into()), always: vec![], ssh: false });
    assert!(s.allows_unsandboxed("cargo install fd-find", &[]));
    assert!(!s.allows_unsandboxed("cargo build", &[]));
    // Never for compound commands.
    assert!(!s.allows_unsandboxed("cargo install x && rm -rf ~/y", &[]));
    // And it counts as approved to run.
    assert!(s.allows_command(&prism_engine::policy::analyze("cargo install fd-find")));
}

#[test]
fn allowed_for_good_a_kind_of_command_leaves_the_sandbox_everywhere() {
    use prism_engine::policy::{always_outside, can_be_outside};
    let s = SessionApprovals::default();
    let out = vec!["xcrun simctl".to_string(), "flutter run".to_string()];
    for c in ["xcrun simctl list devicetypes", "cd ios && xcrun simctl list | grep iPhone | head -3", "xcrun simctl list 2>/dev/null; echo done", "flutter run -d x && xcrun simctl list"] {
        assert!(s.allows_unsandboxed(c, &out), "{c}");
        assert!(!s.allows_unsandboxed(c, &[]), "{c}");
        assert!(always_outside(c, &out).is_empty(), "nothing new to allow: {c}");
    }
    for c in [
        "xcrun python3 x.py", "xcrun --sdk iphoneos clang x.c", "xcrun simctl list && rm -rf ~/y", "xcrun simctl list > ~/out.txt", "xcrun simctl list $(rm -rf ~/y)", "PATH=/tmp xcrun simctl list",
        "alias xcrun=rm; xcrun simctl", "xcrun simctl list | sh", "cd ~/y", "./xcrun simctl", "xcrun simctl list; ssh host rm x", "xcrun simctlx",
    ] {
        assert!(!s.allows_unsandboxed(c, &out), "{c}");
    }
    assert_eq!(always_outside("cd ios && xcrun simctl boot x | tail -1", &[]), ["xcrun simctl"]);
    assert_eq!(always_outside("brew install a && flutter run", &out), ["brew install"]);
    for c in ["bash x.sh", "python3 -c 1", "rm x", "npm run build", "npx tsc", "uv run x", "xcrun python3 x", "xcrun -f clang", "./build.sh", "/opt/x/y a", "make all", "git config --global a b", "sudo brew install x", "brew install a && rm x", "touch a", "FOO=1 brew install x", "ssh h ls", "brew install $(cat x)"] {
        let k = always_outside(c, &[]);
        assert!(k.is_empty() || c == "npx tsc" && k == ["npx tsc"], "{c}: {k:?}");
    }
    assert!(!can_be_outside("") && !can_be_outside("xcrun") && !can_be_outside("a b c") && !can_be_outside("npm *") && can_be_outside("xcodebuild"));
}

#[test]
fn allowed_for_the_chat_in_a_chain_remembers_the_real_command() {
    let mut s = SessionApprovals::default();
    s.record("shell", &ApprovalKind::Command { command: "cd ios && xcrun simctl list".into(), cwd: "/ws".into(), sandbox_denied: Some("Operation not permitted".into()), always: vec![], ssh: false });
    assert!(s.allows_unsandboxed("xcrun simctl boot x", &[]) && s.allows_unsandboxed("cd a && xcrun simctl boot x", &[]));
    assert!(!s.allows_unsandboxed("cd a && xcrun clang", &[]));
}

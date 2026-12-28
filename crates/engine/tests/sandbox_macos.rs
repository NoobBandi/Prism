//! The macOS sandbox for real: commands run through `sandbox-exec` can write
//! in the work folder and the temp folders but not elsewhere, keep git hooks
//! read-only, respect the network switch, and a blocked command can be run
//! again without the sandbox once the user agrees.
#![cfg(target_os = "macos")]

#[path = "agent_support/mod.rs"]
mod support;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use prism_engine::config::{Config, SandboxConfig};
use prism_engine::protocol::*;
use prism_engine::sandbox::{self, Places, SandboxPolicy};
use prism_engine::tools::{Background, BackgroundScope, ToolContext, ToolOutput, ToolRegistry};
use serde_json::json;
use support::*;
use tokio_util::sync::CancellationToken;

fn rand() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..10].to_string()
}

/// A folder outside every writable root (the temp folders are writable
/// anyway): under the target directory, with a name that needs care.
fn outside_temp(prefix: &str) -> PathBuf {
    let d = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{prefix} 'q' \"工作\" {}", rand()));
    std::fs::create_dir_all(&d).unwrap();
    sandbox::real_path(&d)
}

/// Removes a path when dropped (also when an assertion fails).
struct Cleanup(PathBuf);
impl Drop for Cleanup {
    fn drop(&mut self) {
        if self.0.is_dir() {
            let _ = std::fs::remove_dir_all(&self.0);
        } else {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn policy(ws: &Path, cfg: &SandboxConfig) -> Arc<SandboxPolicy> {
    Arc::new(sandbox::policy_for(ws, cfg).expect("macOS has a sandbox"))
}

fn ctx(ws: &Path, sandbox: Option<Arc<SandboxPolicy>>) -> ToolContext {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    ToolContext { cwd: ws.to_path_buf(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox }
}

async fn sh(ctx: &ToolContext, command: &str) -> ToolOutput {
    let t = ToolRegistry::builtin().get("shell").unwrap();
    t.run(json!({ "command": command }), ctx).await.unwrap()
}

fn quote(p: &Path) -> String {
    format!("'{}'", p.display().to_string().replace('\'', r"'\''"))
}

#[test]
fn macos_has_the_seatbelt_backend() {
    assert_eq!(sandbox::backend().map(|b| b.name()), Some("seatbelt"));
    assert_eq!(sandbox::status()["available"], true);
    let off = SandboxConfig { mode: prism_engine::config::SandboxMode::Off, ..Default::default() };
    assert!(sandbox::policy_for(Path::new("/tmp"), &off).is_none());
}

#[tokio::test]
async fn writes_in_the_work_folder_and_tmp_but_not_in_home() {
    let ws = outside_temp("ws");
    let _c = Cleanup(ws.clone());
    let c = ctx(&ws, Some(policy(&ws, &SandboxConfig::default())));

    let tmp = format!("/tmp/prism-sandbox-test-{}", rand());
    let _t = Cleanup(PathBuf::from(&tmp));
    let o = sh(&c, &format!("echo hi > inside.txt && mkdir -p sub/deeper && echo t > {tmp} && cat {tmp} && echo $PRISM_SANDBOX")).await;
    assert!(!o.is_error, "{}", o.content);
    assert!(o.content.contains("seatbelt"), "{}", o.content);
    assert_eq!(std::fs::read_to_string(ws.join("inside.txt")).unwrap(), "hi\n");
    assert!(o.sandbox_denied.is_none());

    let home = dirs::home_dir().unwrap();
    let target = home.join(format!("prism-sandbox-test-{}", rand()));
    let _h = Cleanup(target.clone());
    let o = sh(&c, &format!("touch {}", quote(&target))).await;
    assert!(o.is_error, "{}", o.content);
    assert!(o.content.contains("Operation not permitted"), "{}", o.content);
    assert!(!target.exists(), "the sandbox let a command write in the home folder");
    let denied = o.sandbox_denied.expect("recognised as a sandbox denial");
    assert!(denied.contains("Operation not permitted"));

    // The work folder itself can't be removed from inside.
    let o = sh(&c, &format!("rmdir {} 2>&1; rm -rf {} 2>&1; true", quote(&ws.join("sub/deeper")), quote(&ws))).await;
    assert!(ws.is_dir(), "{}", o.content);

    // Without the sandbox the same command works (the escape hatch).
    let o = sh(&ctx(&ws, None), &format!("touch {}", quote(&target))).await;
    assert!(!o.is_error, "{}", o.content);
    assert!(target.exists());
}

#[tokio::test]
async fn git_commits_work_but_hooks_and_config_stay_read_only() {
    let ws = outside_temp("repo");
    let _c = Cleanup(ws.clone());
    let git = |args: &[&str]| std::process::Command::new("git").args(args).current_dir(&ws).output().unwrap();
    assert!(git(&["init", "-q"]).status.success());
    let c = ctx(&ws, Some(policy(&ws, &SandboxConfig::default())));

    let o = sh(&c, "echo x > a.txt && git add a.txt && git -c user.email=t@example.com -c user.name=t commit -q -m first && git log --oneline").await;
    assert!(!o.is_error, "{}", o.content);
    assert!(o.content.contains("first"), "{}", o.content);

    let o = sh(&c, "echo 'echo pwned' > .git/hooks/pre-commit").await;
    assert!(o.is_error && o.sandbox_denied.is_some(), "{}", o.content);
    assert!(!ws.join(".git/hooks/pre-commit").exists());
    let before = std::fs::read_to_string(ws.join(".git/config")).unwrap();
    let o = sh(&c, "git config core.hooksPath /tmp/evil").await;
    assert!(o.is_error, "{}", o.content);
    assert_eq!(std::fs::read_to_string(ws.join(".git/config")).unwrap(), before);
    // Nor moved out of the way.
    let o = sh(&c, "mv .git .git-old").await;
    assert!(o.is_error, "{}", o.content);
    assert!(ws.join(".git/hooks").is_dir());
}

#[tokio::test]
async fn a_scratch_folder_inside_prism_home_is_writable_the_rest_is_not() {
    // A pretend home with a pretend Prism folder (never the real ~/.prism),
    // all of it made writable so the carve-out is what protects Prism's folder.
    let home = outside_temp("home");
    let _c = Cleanup(home.clone());
    let prism = home.join(".prism");
    let scratch = prism.join("scratch").join(rand());
    std::fs::create_dir_all(&scratch).unwrap();
    std::fs::write(prism.join("config.toml"), "# settings\n").unwrap();
    let base = Places::current();
    let places = Places { home: Some(home.clone()), prism_home: Some(prism.clone()), temp: base.temp.clone(), caches: vec![] };
    let cfg = SandboxConfig { writable_roots: vec![home.display().to_string()], ..Default::default() };
    let p = Arc::new(SandboxPolicy::workspace_write(&scratch, &cfg, &places));
    let c = ctx(&scratch, Some(p));

    let o = sh(&c, "echo made > here.txt && echo ok > ../../../elsewhere.txt").await;
    assert!(!o.is_error, "{}", o.content);
    assert!(scratch.join("here.txt").exists() && home.join("elsewhere.txt").exists());
    let o = sh(&c, "echo 'approval_policy = \"full_auto\"' >> ../../config.toml").await;
    assert!(o.is_error && o.sandbox_denied.is_some(), "{}", o.content);
    assert_eq!(std::fs::read_to_string(prism.join("config.toml")).unwrap(), "# settings\n");
    let o = sh(&c, "mkdir ../../checkpoints").await;
    assert!(o.is_error, "{}", o.content);
}

#[tokio::test]
async fn network_off_leaves_only_localhost() {
    let ws = outside_temp("net");
    let _c = Cleanup(ws.clone());
    let off = ctx(&ws, Some(policy(&ws, &SandboxConfig { network: false, ..Default::default() })));
    // The connection is refused before any packet leaves: no internet needed.
    let o = sh(&off, "/usr/bin/nc -vz -w 3 1.1.1.1 80").await;
    assert!(o.is_error, "{}", o.content);
    assert!(o.content.contains("Operation not permitted"), "{}", o.content);
    assert!(o.sandbox_denied.is_some());

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let o = sh(&off, &format!("/usr/bin/nc -z -w 3 127.0.0.1 {port}")).await;
    assert!(!o.is_error, "localhost must stay reachable: {}", o.content);

    // Network on: not refused by the sandbox (it may still fail offline).
    let on = ctx(&ws, Some(policy(&ws, &SandboxConfig::default())));
    let o = sh(&on, "/usr/bin/nc -vz -w 3 1.1.1.1 80").await;
    assert!(!o.content.contains("Operation not permitted"), "{}", o.content);
}

#[tokio::test]
async fn background_processes_are_sandboxed_too() {
    let ws = outside_temp("bg");
    let _c = Cleanup(ws.clone());
    let target = dirs::home_dir().unwrap().join(format!("prism-sandbox-test-bg-{}", rand()));
    let _h = Cleanup(target.clone());
    let mut c = ctx(&ws, Some(policy(&ws, &SandboxConfig::default())));
    c.background = Some(BackgroundScope { jobs: Background::new(), conversation: "c1".into(), owner: "t1".into(), call_id: None });
    let t = ToolRegistry::builtin().get("shell").unwrap();
    let o = t.run(json!({ "command": format!("touch {}", quote(&target)), "background": true }), &c).await.unwrap();
    assert!(o.is_error, "{}", o.content);
    assert!(o.content.contains("ended right away"), "{}", o.content);
    assert!(o.sandbox_denied.is_some(), "{}", o.content);
    assert!(!target.exists());
}

// ── The agent loop: asking to run again without the sandbox ──

fn shell_harness(steps: Vec<Step>, policy: ApprovalPolicy) -> Harness {
    // `background` also registers the real shell tool.
    start(steps, Opts { policy, background: Some(Background::new()), config: Config::default(), ..Opts::default() })
}

fn tool_end(evs: &[Event], id: &str) -> (String, bool) {
    evs.iter()
        .find_map(|e| match e {
            Event::ToolCallEnd { call_id, output, is_error, .. } if call_id == id => Some((output.clone(), *is_error)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no ToolCallEnd for {id}"))
}

async fn sandbox_ask(h: &mut Harness) -> (String, String) {
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    match evs.last().unwrap() {
        Event::ApprovalRequest { request_id, approval: ApprovalKind::Command { sandbox_denied: Some(d), .. }, .. } => (request_id.clone(), d.clone()),
        e => panic!("expected a request to leave the sandbox, got {e:?}"),
    }
}

#[tokio::test]
async fn even_full_auto_asks_before_running_without_the_sandbox() {
    let out = outside_temp("out");
    let _c = Cleanup(out.clone());
    let file = out.join("made.txt");
    let cmd = json!({ "command": format!("touch {}", quote(&file)) }).to_string();
    let mut h = shell_harness(vec![Step::Events(calls(&[("c1", "shell", &cmd)]))], ApprovalPolicy::FullAuto);
    h.say("make the file");
    let (request_id, denied) = sandbox_ask(&mut h).await;
    assert!(denied.contains("Operation not permitted"), "{denied}");
    assert!(!file.exists());
    h.send(Op::Approval { request_id, decision: ApprovalDecision::Approve });
    let (evs, _) = h.until_turn_complete().await;
    let (output, is_error) = tool_end(&evs, "c1");
    assert!(!is_error, "{output}");
    assert!(output.starts_with(sandbox::RERUN_NOTE), "{output}");
    assert!(file.exists());
}

#[tokio::test]
async fn declining_tells_the_model_what_the_sandbox_allows() {
    let out = outside_temp("out");
    let _c = Cleanup(out.clone());
    let file = out.join("made.txt");
    let cmd = json!({ "command": format!("touch {}", quote(&file)) }).to_string();
    let mut h = shell_harness(vec![Step::Events(calls(&[("c1", "shell", &cmd)]))], ApprovalPolicy::FullAuto);
    h.say("make the file");
    let (request_id, _) = sandbox_ask(&mut h).await;
    h.send(Op::Approval { request_id, decision: ApprovalDecision::Deny });
    let (evs, _) = h.until_turn_complete().await;
    let (output, is_error) = tool_end(&evs, "c1");
    assert!(is_error);
    assert!(output.contains("Operation not permitted"), "{output}");
    assert!(output.contains("Prism's sandbox blocked this command"), "{output}");
    assert!(!file.exists());
}

#[tokio::test]
async fn allowed_for_the_chat_the_next_such_command_skips_the_sandbox() {
    let out = outside_temp("out");
    let _c = Cleanup(out.clone());
    let (a, b) = (out.join("a.txt"), out.join("b.txt"));
    let c1 = json!({ "command": format!("touch {}", quote(&a)) }).to_string();
    let c2 = json!({ "command": format!("touch {}", quote(&b)) }).to_string();
    let mut h = shell_harness(
        vec![Step::Events(calls(&[("c1", "shell", &c1)])), Step::Events(calls(&[("c2", "shell", &c2)]))],
        ApprovalPolicy::FullAuto,
    );
    h.say("make both");
    let (request_id, _) = sandbox_ask(&mut h).await;
    h.send(Op::Approval { request_id, decision: ApprovalDecision::ApproveForSession });
    let (evs, _) = h.until_turn_complete().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "asked twice");
    let (output, is_error) = tool_end(&evs, "c2");
    assert!(!is_error, "{output}");
    assert!(!output.contains(sandbox::RERUN_NOTE.trim()), "the second one ran without the sandbox from the start");
    assert!(a.exists() && b.exists());
}

/// What "Always allow" puts in the settings holds in another conversation from the start, chained too.
#[tokio::test]
async fn kinds_allowed_for_good_run_outside_without_a_question() {
    let out = outside_temp("out");
    let _c = Cleanup(out.clone());
    let file = out.join("made.txt");
    let cmd = json!({ "command": format!("cd /tmp && touch {} | head -1", quote(&file)) }).to_string();
    let mut config = Config::default();
    config.sandbox.outside = vec!["touch".into()];
    let mut h = start(
        vec![Step::Events(calls(&[("c1", "shell", &cmd)]))],
        Opts { policy: ApprovalPolicy::FullAuto, background: Some(Background::new()), config, ..Opts::default() },
    );
    h.say("make the file");
    let (evs, _) = h.until_turn_complete().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "asked");
    let (output, is_error) = tool_end(&evs, "c1");
    assert!(!is_error, "{output}");
    assert!(file.exists());
}

#![cfg(unix)]

use std::path::Path;
use std::time::{Duration, Instant};

use prism_engine::tools::{ToolContext, ToolError, ToolRegistry};
use prism_protocol::ApprovalKind;
use serde_json::json;
use tokio_util::sync::CancellationToken;

fn ctx(dir: &Path) -> ToolContext {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    ToolContext { cwd: dir.to_path_buf(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox: None }
}

#[tokio::test]
async fn runs_in_workspace_with_exit_code() {
    let d = tempfile::tempdir().unwrap();
    std::fs::create_dir(d.path().join("sub")).unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    let c = ctx(d.path());

    let out = t.run(json!({"command": "pwd; echo err 1>&2"}), &c).await.unwrap();
    assert!(!out.is_error, "{}", out.content);
    let canon = d.path().canonicalize().unwrap();
    assert!(out.content.contains(canon.to_str().unwrap()), "{}", out.content);
    assert!(out.content.contains("err"));
    assert!(out.content.contains("[exit code: 0"));

    let out = t.run(json!({"command": "pwd", "workdir": "sub"}), &c).await.unwrap();
    assert!(out.content.contains("sub"), "{}", out.content);

    let out = t.run(json!({"command": "exit 3"}), &c).await.unwrap();
    assert!(out.is_error);
    assert!(out.content.contains("[exit code: 3"), "{}", out.content);

    let r = t.run(json!({"command": "pwd", "workdir": ".."}), &c).await;
    assert!(matches!(r, Err(ToolError::OutsideWorkspace(_))));
}

#[tokio::test]
async fn describe_is_command() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    match t.describe(&json!({"command": "cargo test"}), &ctx(d.path())).await.unwrap() {
        ApprovalKind::Command { command, cwd, sandbox_denied, .. } => {
            assert_eq!(sandbox_denied, None);
            assert_eq!(command, "cargo test");
            assert_eq!(Path::new(&cwd), d.path().canonicalize().unwrap());
        }
        k => panic!("{k:?}"),
    }
}

#[tokio::test]
async fn timeout_kills_process_group() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    let marker = d.path().join("marker");
    let cmd = format!("(sleep 3; touch {}) & sleep 30", marker.display());
    let start = Instant::now();
    let out = t.run(json!({"command": cmd, "timeout_secs": 1}), &ctx(d.path())).await.unwrap();
    assert!(start.elapsed() < Duration::from_secs(10), "took {:?}", start.elapsed());
    assert!(out.is_error && out.content.contains("timed out"), "{}", out.content);
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!marker.exists(), "background child should have been killed with the group");
}

#[tokio::test]
async fn cancel_kills() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    let c = ctx(d.path());
    let cancel = c.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        cancel.cancel();
    });
    let start = Instant::now();
    let r = t.run(json!({"command": "sleep 30"}), &c).await;
    assert!(matches!(r, Err(ToolError::Cancelled)));
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[tokio::test]
async fn output_is_capped() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    // ~2 MB of output
    let out = t.run(json!({"command": "head -c 2000000 /dev/zero | tr '\\0' 'a'"}), &ctx(d.path())).await.unwrap();
    assert!(out.content.len() < 1_100_000, "{}", out.content.len());
    assert!(out.content.contains("output capped"));
}

/// Bash habits models have run whatever the user's login shell is: under a
/// plain zsh `echo ===` ("== not found") and a glob without matches ("no
/// matches found") stopped the whole command line.
#[tokio::test]
async fn bash_habits_run_in_zsh_too() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    let out = t.run(json!({"command": "echo ===; echo after-equals; ls nothing-matches-*.zz; echo after-glob"}), &ctx(d.path())).await.unwrap();
    assert!(out.content.contains("===\n"), "{}", out.content);
    assert!(out.content.contains("after-equals"), "{}", out.content);
    assert!(out.content.contains("after-glob"), "{}", out.content);
    assert!(!out.content.contains("not found") && !out.content.contains("no matches found"), "{}", out.content);
    // The prompt says which shell runs commands.
    assert!(!prism_engine::tools::shell::shell_label().is_empty());
}

#[tokio::test]
async fn deny_list_enforced_in_tool() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("shell").unwrap();
    let out = t.run(json!({"command": "rm  -rf  /"}), &ctx(d.path())).await.unwrap();
    assert!(out.is_error && out.content.contains("refused"));
}

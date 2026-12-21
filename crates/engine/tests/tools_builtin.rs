use std::path::Path;

use prism_engine::tools::{ToolContext, ToolError, ToolRegistry};
use prism_protocol::{AgentMode, ApprovalKind, Event, PlanStatus};
use serde_json::json;
use tokio_util::sync::CancellationToken;

fn ctx(dir: &Path) -> (ToolContext, tokio::sync::mpsc::UnboundedReceiver<Event>) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    (
        ToolContext { cwd: dir.to_path_buf(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox: None },
        rx,
    )
}

fn write(dir: &Path, rel: &str, content: &str) {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, content).unwrap();
}

async fn run(dir: &Path, tool: &str, args: serde_json::Value) -> Result<prism_engine::tools::ToolOutput, ToolError> {
    let reg = ToolRegistry::builtin();
    let (c, _rx) = ctx(dir);
    reg.get(tool).unwrap().run(args, &c).await
}

#[test]
fn registry_specs() {
    let reg = ToolRegistry::builtin();
    let build: Vec<String> = reg.specs(AgentMode::Build).into_iter().map(|s| s.name).collect();
    assert_eq!(build.len(), 11);
    for n in ["read_file", "list_dir", "grep", "repo_map", "write_file", "apply_patch", "shell", "update_plan", "web_fetch", "shell_output", "shell_stop"] {
        assert!(build.contains(&n.to_string()), "{n}");
        let spec = reg.get(n).unwrap().spec();
        assert_eq!(spec.parameters["type"], "object");
        assert!(spec.description.len() > 40);
    }
    let mut plan: Vec<String> = reg.specs(AgentMode::Plan).into_iter().map(|s| s.name).collect();
    plan.sort();
    assert_eq!(plan, vec!["grep", "list_dir", "read_file", "repo_map", "shell_output", "shell_stop", "update_plan", "web_fetch"]);
    // web_fetch reaches the network, so it needs approval; it can't change
    // files, so Plan mode (and read-only subagents) still get it.
    assert!(!reg.is_read_only("web_fetch"));
    assert!(!reg.get("web_fetch").unwrap().changes_files());
}

#[tokio::test]
async fn read_file_ranges_and_errors() {
    let d = tempfile::tempdir().unwrap();
    let content: String = (1..=10).map(|i| format!("line {i}\n")).collect();
    write(d.path(), "a.txt", &content);
    let out = run(d.path(), "read_file", json!({"path": "a.txt"})).await.unwrap();
    assert!(!out.is_error);
    assert!(out.content.contains("   1\tline 1\n"));
    assert!(out.content.contains("  10\tline 10\n"));
    assert!(!out.content.contains("showing"));

    let out = run(d.path(), "read_file", json!({"path": "a.txt", "start_line": 3, "end_line": 4})).await.unwrap();
    assert_eq!(out.content.lines().filter(|l| l.contains("\tline")).count(), 2);
    assert!(out.content.contains("   3\tline 3"));
    assert!(out.content.contains("showing lines 3-4 of 10"));

    let out = run(d.path(), "read_file", json!({"path": "a.txt", "start_line": 50})).await.unwrap();
    assert!(out.is_error);

    std::fs::write(d.path().join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
    let out = run(d.path(), "read_file", json!({"path": "bin.dat"})).await.unwrap();
    assert!(out.is_error && out.content.contains("binary"));

    let out = run(d.path(), "read_file", json!({"path": "missing.txt"})).await.unwrap();
    assert!(out.is_error);

    let r = run(d.path(), "read_file", json!({"path": "../etc/passwd"})).await;
    assert!(matches!(r, Err(ToolError::OutsideWorkspace(_))));
    let r = run(d.path(), "read_file", json!({"path": "/etc/passwd"})).await;
    assert!(matches!(r, Err(ToolError::OutsideWorkspace(_))));
    let r = run(d.path(), "read_file", json!({})).await;
    assert!(matches!(r, Err(ToolError::InvalidArgs(_))));
}

/// What models got wrong in real conversations, read the way they meant it
/// or answered with what to do instead.
#[tokio::test]
async fn read_file_forgives_and_explains() {
    let d = tempfile::tempdir().unwrap();
    let content: String = (1..=10).map(|i| format!("line {i}\n")).collect();
    write(d.path(), "a.txt", &content);
    // A backwards range (`start_line: 8, end_line: 3`) is read as 3–8.
    let out = run(d.path(), "read_file", json!({"path": "a.txt", "start_line": 8, "end_line": 3})).await.unwrap();
    assert!(!out.is_error, "{}", out.content);
    assert!(out.content.contains("   3\tline 3") && out.content.contains("   8\tline 8"), "{}", out.content);
    assert!(!out.content.contains("line 9"), "{}", out.content);
    assert!(out.content.contains("end_line was before start_line"), "{}", out.content);
    // Past the end: how long the file is and what to ask for.
    let out = run(d.path(), "read_file", json!({"path": "a.txt", "start_line": 75, "end_line": 105})).await.unwrap();
    assert!(out.is_error && out.content.contains("10 lines") && out.content.contains("at most 10"), "{}", out.content);
    // An image says it is one.
    std::fs::write(d.path().join("shot.png"), b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR").unwrap();
    let out = run(d.path(), "read_file", json!({"path": "shot.png"})).await.unwrap();
    assert!(out.is_error && out.content.contains("PNG image") && out.content.contains("text files only"), "{}", out.content);
    // Outside the workspace: where the workspace is and what to do.
    let r = run(d.path(), "read_file", json!({"path": "/etc/hosts"})).await;
    match r {
        Err(e @ ToolError::OutsideWorkspace(_)) => {
            let m = e.to_string();
            let root = d.path().canonicalize().unwrap();
            assert!(m.contains("/etc/hosts is outside the workspace") && m.contains(root.to_str().unwrap()), "{m}");
            assert!(m.contains("shell tool") && m.contains("attach"), "{m}");
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn read_file_caps_large_files() {
    let d = tempfile::tempdir().unwrap();
    let content: String = (1..=3000).map(|i| format!("{i}\n")).collect();
    write(d.path(), "big.txt", &content);
    let out = run(d.path(), "read_file", json!({"path": "big.txt"})).await.unwrap();
    assert!(out.content.contains("2000\t2000\n"));
    assert!(!out.content.contains("2001\t2001"));
    assert!(out.content.contains("use start_line=2001"));
}

#[tokio::test]
async fn list_dir_respects_gitignore() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), ".gitignore", "ignored/\n*.log\n");
    write(d.path(), "src/main.rs", "");
    write(d.path(), "src/deep/x/y.rs", "");
    write(d.path(), "ignored/a.txt", "");
    write(d.path(), "debug.log", "");
    write(d.path(), ".git/HEAD", "");
    write(d.path(), "README.md", "");
    let out = run(d.path(), "list_dir", json!({"path": "."})).await.unwrap();
    let c = &out.content;
    assert!(c.contains("src/"), "{c}");
    assert!(c.contains("main.rs"));
    assert!(c.contains("deep/"));
    assert!(!c.contains("x/"), "default depth 2: {c}");
    assert!(c.contains("README.md"));
    assert!(c.contains(".gitignore"));
    assert!(!c.contains("ignored"));
    assert!(!c.contains("debug.log"));
    assert!(!c.contains("HEAD"));
    let out = run(d.path(), "list_dir", json!({"path": "src", "depth": 5})).await.unwrap();
    assert!(out.content.contains("y.rs"));
    let out = run(d.path(), "list_dir", json!({"path": "README.md"})).await.unwrap();
    assert!(out.is_error);
}

#[tokio::test]
async fn grep_basic() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), ".gitignore", "skip/\n");
    write(d.path(), "src/a.rs", "fn main() {\n    println!(\"Hello\");\n}\n");
    write(d.path(), "src/b.py", "print('hello')\n");
    write(d.path(), "skip/c.rs", "Hello\n");
    std::fs::write(d.path().join("bin"), b"Hello\0\x01").unwrap();

    let out = run(d.path(), "grep", json!({"pattern": "Hello"})).await.unwrap();
    assert!(out.content.contains("src/a.rs:2:     println!(\"Hello\");"), "{}", out.content);
    assert!(!out.content.contains("skip/"));
    assert!(!out.content.contains("bin:"));
    assert!(!out.content.contains("b.py"));

    let out = run(d.path(), "grep", json!({"pattern": "hello", "case_insensitive": true})).await.unwrap();
    assert!(out.content.contains("src/a.rs:2:") && out.content.contains("src/b.py:1:"));

    let out = run(d.path(), "grep", json!({"pattern": "hello", "case_insensitive": true, "glob": "*.py"})).await.unwrap();
    assert!(!out.content.contains("a.rs") && out.content.contains("b.py"));

    let out = run(d.path(), "grep", json!({"pattern": "hello", "path": "src/b.py"})).await.unwrap();
    assert!(out.content.contains("src/b.py:1:"));

    let out = run(d.path(), "grep", json!({"pattern": "zzz_nope"})).await.unwrap();
    assert!(out.content.contains("No matches"));

    let r = run(d.path(), "grep", json!({"pattern": "("})).await;
    assert!(matches!(r, Err(ToolError::InvalidArgs(_))));

    let many: String = (0..50).map(|i| format!("match {i}\n")).collect();
    write(d.path(), "many.txt", &many);
    let out = run(d.path(), "grep", json!({"pattern": "match", "max_results": 5})).await.unwrap();
    assert_eq!(out.content.lines().filter(|l| l.starts_with("many.txt:")).count(), 5);
    assert!(out.content.contains("stopped after 5"));
}

#[tokio::test]
async fn write_file_describe_and_run() {
    let d = tempfile::tempdir().unwrap();
    let reg = ToolRegistry::builtin();
    let (c, _rx) = ctx(d.path());
    let t = reg.get("write_file").unwrap();
    assert!(!t.is_read_only());
    let args = json!({"path": "new/dir/f.txt", "content": "hello\nworld\n"});
    match t.describe(&args, &c).await.unwrap() {
        ApprovalKind::FileChange { path, diff } => {
            assert_eq!(path, "new/dir/f.txt");
            assert!(diff.contains("+++ b/new/dir/f.txt") && diff.contains("+hello"), "{diff}");
        }
        other => panic!("{other:?}"),
    }
    let out = t.run(args, &c).await.unwrap();
    assert!(out.content.starts_with("Created"));
    assert_eq!(std::fs::read_to_string(d.path().join("new/dir/f.txt")).unwrap(), "hello\nworld\n");

    let args = json!({"path": "new/dir/f.txt", "content": "hello\nthere\n"});
    let ApprovalKind::FileChange { diff, .. } = t.describe(&args, &c).await.unwrap() else { panic!() };
    assert!(diff.contains("-world") && diff.contains("+there"), "{diff}");
    let out = t.run(args, &c).await.unwrap();
    assert!(out.content.starts_with("Overwrote"));

    let r = t.run(json!({"path": "../escape.txt", "content": "x"}), &c).await;
    assert!(matches!(r, Err(ToolError::OutsideWorkspace(_))));
    assert!(!d.path().parent().unwrap().join("escape.txt").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_refuses_symlink_escape() {
    let d = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), d.path().join("link")).unwrap();
    let r = run(d.path(), "write_file", json!({"path": "link/pwn.txt", "content": "x"})).await;
    assert!(matches!(r, Err(ToolError::OutsideWorkspace(_))));
    assert!(!outside.path().join("pwn.txt").exists());
}

#[tokio::test]
async fn update_plan_emits_event() {
    let d = tempfile::tempdir().unwrap();
    let reg = ToolRegistry::builtin();
    let (c, mut rx) = ctx(d.path());
    let t = reg.get("update_plan").unwrap();
    assert!(t.is_read_only());
    let out = t
        .run(
            json!({"items": [
                {"step": "Read code", "status": "completed"},
                {"step": "Fix bug", "status": "in_progress"},
                {"step": "Test", "status": "pending"}
            ], "explanation": "started"}),
            &c,
        )
        .await
        .unwrap();
    assert!(out.content.contains("[x] Read code") && out.content.contains("[~] Fix bug"));
    match rx.try_recv().unwrap() {
        Event::PlanUpdate { items } => {
            assert_eq!(items.len(), 3);
            assert_eq!(items[1].status, PlanStatus::InProgress);
        }
        e => panic!("{e:?}"),
    }
    let r = t.run(json!({"items": [{"step": "x", "status": "weird"}]}), &c).await;
    assert!(matches!(r, Err(ToolError::InvalidArgs(_))));
}

#[tokio::test]
async fn args_as_json_string_are_accepted() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "x\n");
    let out = run(d.path(), "read_file", json!("{\"path\": \"a.txt\"}")).await.unwrap();
    assert!(out.content.contains("1\tx"));
}

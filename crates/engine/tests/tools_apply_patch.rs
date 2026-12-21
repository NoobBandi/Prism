use std::path::Path;

use prism_engine::tools::apply_patch::{apply_chunks, parse_patch, FileOp};
use prism_engine::tools::{ToolContext, ToolOutput, ToolRegistry};
use prism_protocol::ApprovalKind;
use serde_json::json;
use tokio_util::sync::CancellationToken;

fn ctx(dir: &Path) -> ToolContext {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    ToolContext { cwd: dir.to_path_buf(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox: None }
}
fn write(dir: &Path, rel: &str, content: &str) {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, content).unwrap();
}
fn read(dir: &Path, rel: &str) -> String {
    std::fs::read_to_string(dir.join(rel)).unwrap()
}
async fn apply(dir: &Path, patch: &str) -> ToolOutput {
    ToolRegistry::builtin().get("apply_patch").unwrap().run(json!({ "patch": patch }), &ctx(dir)).await.unwrap()
}

const SRC: &str = "fn a() {\n    one();\n}\n\nfn b() {\n    two();\n}\n\nfn c() {\n    two();\n}\n";

#[tokio::test]
async fn codex_update_add_delete_move() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "src/lib.rs", SRC);
    write(d.path(), "old.txt", "bye\n");
    write(d.path(), "mv.txt", "keep\nme\n");
    let patch = "*** Begin Patch
*** Update File: src/lib.rs
@@ fn c() {
-    two();
+    three();
*** Add File: docs/new.md
+# Title
+
+body
*** Delete File: old.txt
*** Update File: mv.txt
*** Move to: moved/mv.txt
@@
 keep
-me
+you
*** End Patch";
    let out = apply(d.path(), patch).await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "src/lib.rs"), SRC.replace("fn c() {\n    two();", "fn c() {\n    three();"));
    assert_eq!(read(d.path(), "docs/new.md"), "# Title\n\nbody\n");
    assert!(!d.path().join("old.txt").exists());
    assert!(!d.path().join("mv.txt").exists());
    assert_eq!(read(d.path(), "moved/mv.txt"), "keep\nyou\n");
    assert!(out.content.contains("M src/lib.rs") && out.content.contains("A docs/new.md") && out.content.contains("D old.txt"));
    // Line counts for the UI.
    use prism_protocol::FileChangeKind as K;
    let stat = |p: &str| out.changes.iter().find(|c| c.path == p).map(|c| (c.kind, c.added, c.removed));
    assert_eq!(stat("src/lib.rs"), Some((K::Modified, 1, 1)));
    assert_eq!(stat("docs/new.md"), Some((K::Created, 3, 0)));
    assert_eq!(stat("old.txt"), Some((K::Deleted, 0, 1)));
    assert_eq!(stat("moved/mv.txt"), Some((K::Created, 2, 0)));
    assert_eq!(stat("mv.txt"), Some((K::Deleted, 0, 2)));
}

#[tokio::test]
async fn write_file_reports_line_counts() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "one\ntwo\n");
    let tool = ToolRegistry::builtin().get("write_file").unwrap();
    let out = tool.run(json!({ "path": "a.txt", "content": "one\n2\nthree\n" }), &ctx(d.path())).await.unwrap();
    assert_eq!(out.changes.len(), 1);
    assert_eq!((out.changes[0].added, out.changes[0].removed), (2, 1));
    assert_eq!(out.changes[0].kind, prism_protocol::FileChangeKind::Modified);
    let out = tool.run(json!({ "path": "new/b.txt", "content": "x\ny\n" }), &ctx(d.path())).await.unwrap();
    assert_eq!((out.changes[0].kind, out.changes[0].added, out.changes[0].removed), (prism_protocol::FileChangeKind::Created, 2, 0));
}

#[tokio::test]
async fn codex_multiple_hunks_and_context() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "f.rs", SRC);
    let patch = "*** Begin Patch
*** Update File: f.rs
@@
 fn a() {
-    one();
+    uno();
 }
@@
 fn b() {
-    two();
+    dos();
 }
*** End Patch";
    let out = apply(d.path(), patch).await;
    assert!(!out.is_error, "{}", out.content);
    let s = read(d.path(), "f.rs");
    assert!(s.contains("uno();") && s.contains("dos();"));
    assert_eq!(s.matches("two();").count(), 1, "fn c untouched: {s}");
}

#[tokio::test]
async fn tolerant_whitespace_matching() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "f.py", "def f():\n    x = 1   \n    return x\n");
    // Model dropped trailing spaces and indentation of context.
    let patch = "*** Begin Patch\n*** Update File: f.py\n@@\n def f():\n-x = 1\n+    x = 2\n     return x\n*** End Patch\n";
    let out = apply(d.path(), patch).await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "f.py"), "def f():\n    x = 2\n    return x\n");
}

#[tokio::test]
async fn atomic_on_mismatch() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "alpha\n");
    write(d.path(), "b.txt", "beta\n");
    let patch = "*** Begin Patch
*** Update File: a.txt
-alpha
+ALPHA
*** Update File: b.txt
-does not exist
+x
*** Add File: c.txt
+c
*** End Patch";
    let out = apply(d.path(), patch).await;
    assert!(out.is_error);
    assert!(out.content.contains("NOT applied") && out.content.contains("b.txt"), "{}", out.content);
    assert_eq!(read(d.path(), "a.txt"), "alpha\n");
    assert!(!d.path().join("c.txt").exists());
}

#[tokio::test]
async fn crlf_preserved() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "w.txt", "one\r\ntwo\r\nthree\r\n");
    let out = apply(d.path(), "*** Begin Patch\n*** Update File: w.txt\n one\n-two\n+2\n three\n*** End Patch").await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "w.txt"), "one\r\n2\r\nthree\r\n");
}

#[tokio::test]
async fn search_replace_blocks() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "src/app.py", "def greet():\n    print(\"Hi\")\n\ndef bye():\n    print(\"Bye\")\n");
    let patch = "src/app.py
```python
<<<<<<< SEARCH
    print(\"Hi\")
=======
    print(\"Hello\")
>>>>>>> REPLACE
```

src/app.py
<<<<<<< SEARCH
def bye():
    print(\"Bye\")
=======
def bye():
    print(\"Goodbye\")
>>>>>>> REPLACE

new/file.txt
<<<<<<< SEARCH
=======
fresh
>>>>>>> REPLACE
";
    let out = apply(d.path(), patch).await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "src/app.py"), "def greet():\n    print(\"Hello\")\n\ndef bye():\n    print(\"Goodbye\")\n");
    assert_eq!(read(d.path(), "new/file.txt"), "fresh\n");

    let out = apply(d.path(), "src/app.py\n<<<<<<< SEARCH\nnope\n=======\nx\n>>>>>>> REPLACE\n").await;
    assert!(out.is_error && out.content.contains("SEARCH block not found"));
}

#[tokio::test]
async fn unified_diff_input() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "1\n2\n3\n");
    let patch = "--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n";
    let out = apply(d.path(), patch).await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "a.txt"), "1\ntwo\n3\n");
}

#[tokio::test]
async fn describe_lists_all_files() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "a\n");
    let patch = "*** Begin Patch\n*** Update File: a.txt\n-a\n+b\n*** Add File: b.txt\n+new\n*** End Patch";
    let t = ToolRegistry::builtin().get("apply_patch").unwrap();
    match t.describe(&json!({ "patch": patch }), &ctx(d.path())).await.unwrap() {
        ApprovalKind::FileChange { path, diff } => {
            assert_eq!(path, "a.txt, b.txt");
            assert!(diff.contains("--- a/a.txt") && diff.contains("-a\n") && diff.contains("+b\n"), "{diff}");
            assert!(diff.contains("--- /dev/null") && diff.contains("+++ b/b.txt") && diff.contains("+new"), "{diff}");
        }
        k => panic!("{k:?}"),
    }
    // describe must not write
    assert_eq!(read(d.path(), "a.txt"), "a\n");
    assert!(!d.path().join("b.txt").exists());
}

#[tokio::test]
async fn outside_workspace_rejected() {
    let d = tempfile::tempdir().unwrap();
    let t = ToolRegistry::builtin().get("apply_patch").unwrap();
    let r = t.run(json!({"patch": "*** Begin Patch\n*** Add File: ../x.txt\n+x\n*** End Patch"}), &ctx(d.path())).await;
    assert!(matches!(r, Err(prism_engine::tools::ToolError::OutsideWorkspace(_))));
}

#[test]
fn parser_details() {
    let ops = parse_patch("```\n*** Begin Patch\n*** Update File: x\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n*** End of File\n*** End Patch\n```").unwrap();
    match &ops[0] {
        FileOp::Update { chunks, .. } => {
            assert_eq!(chunks.len(), 1);
            assert_eq!(chunks[0].context, None);
            assert!(chunks[0].eof);
            assert_eq!(chunks[0].old, vec!["a", "b"]);
            assert_eq!(chunks[0].new, vec!["a", "c"]);
        }
        o => panic!("{o:?}"),
    }
    assert!(parse_patch("hello").is_err());
    assert!(parse_patch("*** Begin Patch\n*** End Patch").is_err());
}

#[test]
fn pure_insertions() {
    use prism_engine::tools::apply_patch::Chunk;
    let c = Chunk { context: None, old: vec![], new: vec!["z".into()], eof: false };
    assert_eq!(apply_chunks("a\nb\n", &[c], "f").unwrap(), "a\nb\nz\n");
    let c = Chunk { context: Some("a".into()), old: vec![], new: vec!["after a".into()], eof: false };
    assert_eq!(apply_chunks("a\nb\n", &[c], "f").unwrap(), "a\nafter a\nb\n");
    // EOF-anchored hunk prefers the last occurrence.
    let c = Chunk { context: None, old: vec!["x".into()], new: vec!["y".into()], eof: true };
    assert_eq!(apply_chunks("x\nm\nx\n", &[c], "f").unwrap(), "x\nm\ny\n");
}

#[tokio::test]
async fn describe_mismatch_is_actionable() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "a\n");
    let t = ToolRegistry::builtin().get("apply_patch").unwrap();
    let r = t.describe(&json!({"patch": "*** Begin Patch\n*** Update File: a.txt\n-zzz\n+b\n*** End Patch"}), &ctx(d.path())).await;
    match r {
        Err(prism_engine::tools::ToolError::Failed(m)) => assert!(m.contains("NOT applied") && m.contains("zzz"), "{m}"),
        other => panic!("{other:?}"),
    }
}

/// A Go import block where the hunk left out the blank line between the
/// groups (as in a real conversation): applied in its one place, the
/// file's blank line kept.
#[tokio::test]
async fn blank_lines_added_or_missing_still_match() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "main.go", "package main\n\nimport (\n\t\"log\"\n\n\t\"bpu/internal/bpu\"\n\t\"bpu/internal/store\"\n)\n\nfunc main() {}\n");
    let patch = "*** Begin Patch\n*** Update File: main.go\n@@\n import (\n \t\"log\"\n+\t\"os\"\n \t\"bpu/internal/bpu\"\n \t\"bpu/internal/store\"\n )\n*** End Patch";
    let out = apply(d.path(), patch).await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "main.go"), "package main\n\nimport (\n\t\"log\"\n\t\"os\"\n\n\t\"bpu/internal/bpu\"\n\t\"bpu/internal/store\"\n)\n\nfunc main() {}\n");
    // A blank line the hunk has but the file doesn't, and a deletion.
    write(d.path(), "b.txt", "one\ntwo\nthree\n");
    let out = apply(d.path(), "*** Begin Patch\n*** Update File: b.txt\n one\n \n-two\n three\n*** End Patch").await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "b.txt"), "one\nthree\n");
    // Two places it could go: not guessed.
    write(d.path(), "c.txt", "a\n\nb\nx\na\nb\n");
    let out = apply(d.path(), "*** Begin Patch\n*** Update File: c.txt\n a\n-b\n+B\n*** End Patch").await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "c.txt"), "a\n\nb\nx\na\nB\n", "the exact match wins");
    write(d.path(), "e.txt", "a\n\nb\nx\na\n\n\nb\n");
    let out = apply(d.path(), "*** Begin Patch\n*** Update File: e.txt\n a\n-b\n+B\n*** End Patch").await;
    assert!(out.is_error, "{}", out.content);
}

/// A hunk with a line the file doesn't have: the error shows the closest
/// lines of the file with numbers and the first difference.
#[tokio::test]
async fn mismatch_shows_the_real_lines() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "models.js", "import * as THREE from 'three';\n\nconst tempObject = new THREE.Object3D();\nconst tempColor = new THREE.Color();\n");
    let patch = "*** Begin Patch\n*** Update File: models.js\n@@\n import * as THREE from 'three';\n import { RailRoute } from './track.js';\n+import { loadSurface } from './materials.js';\n*** End Patch";
    let out = apply(d.path(), patch).await;
    assert!(out.is_error, "{}", out.content);
    let m = &out.content;
    assert!(m.contains("NOT applied") && m.contains("closest part of the file is lines 1-4"), "{m}");
    assert!(m.contains("   1\timport * as THREE from 'three';") && m.contains("   3\tconst tempObject"), "{m}");
    assert!(m.contains("First difference: hunk line 2 is `import { RailRoute } from './track.js';` but line 2 of the file is ``"), "{m}");
    // Nothing alike at all.
    let out = apply(d.path(), "*** Begin Patch\n*** Update File: models.js\n-nothing like this\n+x\n*** End Patch").await;
    assert!(out.is_error && out.content.contains("None of these lines are in the file (4 lines)"), "{}", out.content);
}

/// The `*** Begin Patch` envelope left out (seen in a real conversation),
/// and an unknown format answered with an example of the right one.
#[tokio::test]
async fn missing_envelope_and_unknown_format() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", "keep\nold\n");
    let out = apply(d.path(), "*** Update File: a.txt\n@@\n keep\n-old\n+new\n").await;
    assert!(!out.is_error, "{}", out.content);
    assert_eq!(read(d.path(), "a.txt"), "keep\nnew\n");
    let out = apply(d.path(), "please change old to new in a.txt").await;
    assert!(out.is_error, "{}", out.content);
    assert!(out.content.contains("unrecognized patch format") && out.content.contains("*** Begin Patch\n*** Update File: path/to/file"), "{}", out.content);
}

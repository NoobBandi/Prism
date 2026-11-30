use std::path::Path;
use std::process::Command;

use prism_engine::store::checkpoint::CheckpointStore;

fn write(dir: &Path, rel: &str, content: &str) {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, content).unwrap();
}
fn read(dir: &Path, rel: &str) -> Option<String> {
    std::fs::read_to_string(dir.join(rel)).ok()
}

#[test]
fn snapshot_restore_roundtrip() {
    let ws = tempfile::tempdir().unwrap();
    let shadow = tempfile::tempdir().unwrap();
    let w = ws.path();
    write(w, ".gitignore", "*.log\nbuild/\n");
    write(w, "src/a.rs", "a1\n");
    write(w, "src/b.rs", "b1\n");
    write(w, "keep.log", "log1\n");
    write(w, "target/out", "t1\n");
    write(w, "node_modules/x/index.js", "n1\n");

    let store = CheckpointStore::open_at(w, shadow.path()).unwrap();
    assert!(store.list().unwrap().is_empty());
    let cp1 = store.snapshot("before write_file src/a.rs", 1).unwrap();
    assert_eq!(cp1.turn, 1);
    assert_eq!(cp1.label, "before write_file src/a.rs");
    assert!(!cp1.id.is_empty());

    // Mutate: modify, delete, create (tracked + ignored + nested dir), touch excluded dirs.
    write(w, "src/a.rs", "a2\n");
    std::fs::remove_file(w.join("src/b.rs")).unwrap();
    write(w, "src/new.rs", "new\n");
    write(w, "newdir/deep/z.txt", "z\n");
    write(w, "keep.log", "log2\n");
    write(w, "build/artifact", "art\n");
    write(w, "target/out", "t2\n");
    write(w, "node_modules/x/index.js", "n2\n");

    let cp2 = store.snapshot("after", 2).unwrap();
    assert_ne!(cp1.id, cp2.id);

    store.restore(&cp1.id).unwrap();
    assert_eq!(read(w, "src/a.rs").as_deref(), Some("a1\n"));
    assert_eq!(read(w, "src/b.rs").as_deref(), Some("b1\n"));
    assert!(!w.join("src/new.rs").exists());
    assert!(!w.join("newdir").exists(), "empty dirs of removed files are pruned");
    // Ignored / excluded files untouched.
    assert_eq!(read(w, "keep.log").as_deref(), Some("log2\n"));
    assert_eq!(read(w, "build/artifact").as_deref(), Some("art\n"));
    assert_eq!(read(w, "target/out").as_deref(), Some("t2\n"));
    assert_eq!(read(w, "node_modules/x/index.js").as_deref(), Some("n2\n"));

    // Forward again to cp2.
    store.restore(&cp2.id).unwrap();
    assert_eq!(read(w, "src/a.rs").as_deref(), Some("a2\n"));
    assert!(!w.join("src/b.rs").exists());
    assert_eq!(read(w, "newdir/deep/z.txt").as_deref(), Some("z\n"));

    let list = store.list().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].id, cp2.id);
    assert_eq!(list[0].turn, 2);
    assert_eq!(list[1], cp1);
}

#[test]
fn unchanged_snapshot_still_returns_new_id() {
    let ws = tempfile::tempdir().unwrap();
    let shadow = tempfile::tempdir().unwrap();
    write(ws.path(), "a", "x");
    let store = CheckpointStore::open_at(ws.path(), shadow.path()).unwrap();
    let a = store.snapshot("one", 0).unwrap();
    let b = store.snapshot("two", 0).unwrap();
    assert_ne!(a.id, b.id);
    // Empty workspace works too.
    let empty = tempfile::tempdir().unwrap();
    let s2 = CheckpointStore::open_at(empty.path(), shadow.path()).unwrap();
    let c = s2.snapshot("empty", 0).unwrap();
    write(empty.path(), "later.txt", "l");
    s2.restore(&c.id).unwrap();
    assert!(!empty.path().join("later.txt").exists());
    assert_ne!(s2.git_dir(), store.git_dir());
}

#[test]
fn users_git_repo_untouched_and_nested_repos_ok() {
    let ws = tempfile::tempdir().unwrap();
    let shadow = tempfile::tempdir().unwrap();
    let w = ws.path();
    let git = |dir: &Path, args: &[&str]| {
        let o = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).into_owned()
    };
    git(w, &["init", "-q"]);
    write(w, "tracked.txt", "v1\n");
    git(w, &["add", "tracked.txt"]);
    git(w, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    // Nested repo without commits used to make `git add -A` fail.
    write(w, "vendor/lib/README", "nested\n");
    git(&w.join("vendor/lib"), &["init", "-q"]);

    let status_before = git(w, &["status", "--porcelain"]);
    let head_before = git(w, &["rev-parse", "HEAD"]);

    let store = CheckpointStore::open_at(w, shadow.path()).unwrap();
    let cp = store.snapshot("s", 1).unwrap();
    write(w, "tracked.txt", "v2\n");
    store.restore(&cp.id).unwrap();
    assert_eq!(read(w, "tracked.txt").as_deref(), Some("v1\n"));
    assert_eq!(read(w, "vendor/lib/README").as_deref(), Some("nested\n"));
    assert_eq!(git(w, &["status", "--porcelain"]), status_before);
    assert_eq!(git(w, &["rev-parse", "HEAD"]), head_before);
    assert!(!w.join(".git/prism-workspace").exists());
}

#[test]
fn file_ignored_after_restore_rules_is_kept() {
    // A file that becomes non-ignored only because .gitignore was edited after the
    // snapshot must not be deleted on restore (it is ignored under restored rules).
    let ws = tempfile::tempdir().unwrap();
    let shadow = tempfile::tempdir().unwrap();
    let w = ws.path();
    write(w, ".gitignore", "secret.txt\n");
    write(w, "secret.txt", "s\n");
    let store = CheckpointStore::open_at(w, shadow.path()).unwrap();
    let cp = store.snapshot("s", 0).unwrap();
    write(w, ".gitignore", "");
    store.restore(&cp.id).unwrap();
    assert_eq!(read(w, ".gitignore").as_deref(), Some("secret.txt\n"));
    assert_eq!(read(w, "secret.txt").as_deref(), Some("s\n"));
}

#[test]
fn file_dir_type_change() {
    let ws = tempfile::tempdir().unwrap();
    let shadow = tempfile::tempdir().unwrap();
    let w = ws.path();
    write(w, "thing/inner.txt", "i\n");
    let store = CheckpointStore::open_at(w, shadow.path()).unwrap();
    let cp = store.snapshot("s", 0).unwrap();
    std::fs::remove_dir_all(w.join("thing")).unwrap();
    write(w, "thing", "now a file\n");
    store.restore(&cp.id).unwrap();
    assert_eq!(read(w, "thing/inner.txt").as_deref(), Some("i\n"));

    // Reverse: snapshot has a file where a directory now exists.
    let ws2 = tempfile::tempdir().unwrap();
    let w2 = ws2.path();
    write(w2, "thing", "file\n");
    let store2 = CheckpointStore::open_at(w2, shadow.path()).unwrap();
    let cp2 = store2.snapshot("s", 0).unwrap();
    std::fs::remove_file(w2.join("thing")).unwrap();
    write(w2, "thing/sub/inner.txt", "i\n");
    store2.restore(&cp2.id).unwrap();
    assert_eq!(read(w2, "thing").as_deref(), Some("file\n"));
}

#[test]
fn invalid_ids_rejected() {
    let ws = tempfile::tempdir().unwrap();
    let shadow = tempfile::tempdir().unwrap();
    let store = CheckpointStore::open_at(ws.path(), shadow.path()).unwrap();
    assert!(store.restore("--help").is_err());
    assert!(store.restore("deadbeef").is_err());
    assert!(store.restore("").is_err());
}

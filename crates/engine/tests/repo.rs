use prism_engine::repo::git_head;

#[test]
fn branch_detached_worktree_and_none() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("proj");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join("src/deep")).unwrap();
    std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/feature/x\n").unwrap();
    let h = git_head(&root.join("src/deep")).unwrap();
    assert_eq!((h.branch.as_deref(), h.commit, h.root), (Some("feature/x"), None, root.clone()));

    std::fs::write(root.join(".git/HEAD"), "9d510ede367b755c9500a12062fc3fb1e3c82d8a\n").unwrap();
    let h = git_head(&root).unwrap();
    assert_eq!((h.branch, h.commit.as_deref()), (None, Some("9d510ed")));

    // A worktree: `.git` is a file pointing at the real git dir.
    let wt = tmp.path().join("wt");
    std::fs::create_dir_all(root.join(".git/worktrees/wt")).unwrap();
    std::fs::write(root.join(".git/worktrees/wt/HEAD"), "ref: refs/heads/wip\n").unwrap();
    std::fs::create_dir_all(&wt).unwrap();
    std::fs::write(wt.join(".git"), "gitdir: ../proj/.git/worktrees/wt\n").unwrap();
    assert_eq!(git_head(&wt).unwrap().branch.as_deref(), Some("wip"));

    let plain = tmp.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    assert!(git_head(&plain).is_none() || git_head(&plain).unwrap().root != plain);
}

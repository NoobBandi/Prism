//! Thread store persistence.

use prism_engine::agent::new_record;
use prism_engine::protocol::*;
use prism_engine::store::ThreadStore;

fn rec(id: &str, updated: &str) -> ThreadRecord {
    let mut r = new_record(id.into(), std::path::Path::new("/w"), "p".into(), "m".into(), Effort::High, AgentMode::Plan, ApprovalPolicy::FullAuto);
    r.title = format!("title {id}");
    r.updated_at = updated.into();
    r.messages = vec![Message::user_text("hi"), Message::assistant_text("hello")];
    r.plan = vec![PlanItem { step: "s".into(), status: PlanStatus::Completed }];
    r.total_usage = Usage { input_tokens: 5, output_tokens: 6, ..Default::default() };
    r.context_tokens = 11;
    r
}

#[test]
fn save_load_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let store = ThreadStore::new(dir.path());
    let r = rec("abc", "2026-01-01T00:00:00.000Z");
    store.save(&r).unwrap();
    assert!(dir.path().join("threads/abc.json").exists());
    assert_eq!(store.load("abc").unwrap(), r);
    // Overwrite atomically, no temp files left behind.
    let mut r2 = r.clone();
    r2.title = "changed".into();
    store.save(&r2).unwrap();
    assert_eq!(store.load("abc").unwrap().title, "changed");
    let names: Vec<_> = std::fs::read_dir(dir.path().join("threads")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names.len(), 1, "{names:?}");
}

#[test]
fn list_sorted_by_updated_desc() {
    let dir = tempfile::tempdir().unwrap();
    let store = ThreadStore::new(dir.path());
    assert!(store.list().unwrap().is_empty(), "missing dir = empty list");
    store.save(&rec("old", "2026-01-01T00:00:00.000Z")).unwrap();
    store.save(&rec("new", "2026-03-01T00:00:00.000Z")).unwrap();
    store.save(&rec("mid", "2026-02-01T00:00:00+08:00")).unwrap();
    std::fs::write(dir.path().join("threads/garbage.json"), "{not json").unwrap();
    let l = store.list().unwrap();
    let ids: Vec<_> = l.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, vec!["new", "mid", "old"]);
    assert_eq!(l[0].message_count, 2);
    assert_eq!(l[0].title, "title new");
}

#[test]
fn delete_and_invalid_ids() {
    let dir = tempfile::tempdir().unwrap();
    let store = ThreadStore::new(dir.path());
    store.save(&rec("x1", "2026-01-01T00:00:00Z")).unwrap();
    store.delete("x1").unwrap();
    store.delete("x1").unwrap(); // idempotent
    assert!(store.load("x1").is_err());
    assert!(store.load("../etc/passwd").is_err());
    assert!(store.delete("a/b").is_err());
    let mut bad = rec("ok", "2026-01-01T00:00:00Z");
    bad.id = "../x".into();
    assert!(store.save(&bad).is_err());
}

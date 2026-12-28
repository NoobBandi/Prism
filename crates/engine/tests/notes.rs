//! The notes tools through the agent loop: proposals, approvals, old versions.

#[path = "agent_support/mod.rs"]
mod support;

use std::path::{Path, PathBuf};

use prism_engine::protocol::*;
use prism_notes::shared::{docs, undo, Settings, Undo};
use serde_json::json;
use support::*;

struct Folder {
    _dir: tempfile::TempDir,
    home: PathBuf,
    notes: PathBuf,
}

fn folder(files: &[(&str, &str)]) -> Folder {
    let dir = tempfile::tempdir().unwrap();
    let (home, notes) = (dir.path().join("home"), dir.path().join("notes"));
    std::fs::create_dir_all(&notes).unwrap();
    for (f, t) in files {
        std::fs::create_dir_all(notes.join(f).parent().unwrap()).unwrap();
        std::fs::write(notes.join(f), t).unwrap();
    }
    Settings { folder: Some(notes.clone()), on: true, ai: true }.save(&home).unwrap();
    Folder { _dir: dir, home, notes }
}

const FILES: &[(&str, &str)] = &[
    ("開店計畫/菜單設計.md", "---\naliases: [菜單]\ntags: [開店]\n---\n先從三個品項開始，成本算在 [[成本試算]] 裡。\n"),
    ("開店計畫/成本試算.md", "售價照 [[菜單設計]] 的第一版，毛利抓七成。\n"),
    ("開店計畫/開幕活動.md", "買一送一只適用 [[菜單]] 的招牌。\n"),
    ("C# 筆記.md", "Generics and LINQ.\n"),
];

fn opts(f: &Folder, policy: ApprovalPolicy, mode: AgentMode) -> Opts {
    Opts { policy, mode, extra_tools: Some(prism_engine::tools::notes::source(f.home.clone())), ..Default::default() }
}

fn one(name: &str, args: serde_json::Value) -> Step {
    Step::Events(calls(&[("c1", name, &args.to_string())]))
}

/// What the tool answered.
fn answer(evs: &[Event]) -> (String, bool) {
    evs.iter()
        .find_map(|e| match e {
            Event::ToolCallEnd { output, is_error, .. } => Some((output.clone(), *is_error)),
            _ => None,
        })
        .expect("an answer")
}

/// Runs one call without anybody being asked.
async fn call(f: &Folder, name: &str, args: serde_json::Value) -> (String, bool) {
    let mut h = start(vec![one(name, args), Step::Events(text("ok"))], opts(f, ApprovalPolicy::FullAuto, AgentMode::Build));
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    answer(&evs)
}

fn read(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap()
}

#[tokio::test]
async fn finding_and_reading() {
    let f = folder(FILES);
    let (s, _) = call(&f, "notes_search", json!({ "query": "毛利" })).await;
    assert!(s.starts_with("1 notes:\n- 開店計畫/成本試算.md (") && s.contains("line 1: 售價照"), "{s}");
    let (s, _) = call(&f, "notes_search", json!({ "query": "成本毛利計算" })).await;
    assert!(s.starts_with("No note has all of") && s.contains("成本試算.md"), "Chinese without spaces, in parts: {s}");
    let (s, _) = call(&f, "notes_search", json!({ "tag": "#開店" })).await;
    assert!(s.contains("1 of 1 notes") && s.contains("菜單設計.md") && s.contains("#開店"), "{s}");
    let (s, _) = call(&f, "notes_search", json!({ "query": "generics", "folder": "開店計畫" })).await;
    assert!(s.starts_with("No note has"), "{s}");
    for name in ["菜單", "[[菜單設計#成本|那份]]", "開店計畫/菜單設計.md"] {
        let (s, _) = call(&f, "notes_read", json!({ "note": name })).await;
        assert!(s.starts_with("開店計畫/菜單設計.md (changed ") && s.contains("先從三個品項"), "{name}: {s}");
        assert!(s.contains("Links to: 開店計畫/成本試算.md") && s.contains("Linked from: 開店計畫/成本試算.md, 開店計畫/開幕活動.md"), "{s}");
    }
    assert!(call(&f, "notes_read", json!({ "note": "C# 筆記" })).await.0.contains("LINQ"));
    let (s, bad) = call(&f, "notes_read", json!({ "note": "成本試算表" })).await;
    assert!(bad && s.contains("Similar ones: 開店計畫/成本試算.md"), "{s}");
}

#[tokio::test]
async fn long_notes_come_in_parts() {
    let long: String = (1..=1_000).map(|n| format!("line {n}\n")).collect();
    let f = folder(&[("Long.md", &long), ("Empty.md", "")]);
    let (s, _) = call(&f, "notes_read", json!({ "note": "Long" })).await;
    assert!(s.contains("line 400\n") && !s.contains("line 401\n") && s.contains("[lines 1-400 of 1000; use start_line=401 to read more]"), "{s}");
    let (s, _) = call(&f, "notes_read", json!({ "note": "Long", "start_line": 990 })).await;
    assert!(s.contains("line 990\n") && s.contains("line 1000") && !s.contains("to read more"));
    assert!(call(&f, "notes_read", json!({ "note": "Long", "start_line": 1001 })).await.1);
    assert!(call(&f, "notes_read", json!({ "note": "Empty" })).await.0.contains("(empty)"));
}

#[tokio::test]
async fn a_change_is_shown_first_and_can_be_taken_back() {
    let f = folder(FILES);
    let edit = json!({ "note": "成本試算", "edits": [{ "old": "七成", "new": "六成五" }, { "old": "", "new": "- 重新試算過" }] });
    let mut h = start(vec![one("notes_edit", edit), Step::Events(text("done"))], opts(&f, ApprovalPolicy::DangerousOnly, AgentMode::Build));
    h.say("go");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, approval, .. }) = evs.last() else { panic!() };
    let ApprovalKind::NoteChange { path, diff, created, .. } = approval else { panic!("{approval:?}") };
    assert_eq!((path.as_str(), *created), ("開店計畫/成本試算.md", false));
    assert!(diff.contains("+售價照 [[菜單設計]] 的第一版，毛利抓六成五。") && diff.contains("+- 重新試算過"), "{diff}");
    let p = f.notes.join("開店計畫/成本試算.md");
    assert_eq!(read(&p), FILES[1].1, "nothing is written before the answer");
    h.send(Op::Approval { request_id: request_id.clone(), decision: ApprovalDecision::Approve });
    let (evs, _) = h.until_turn_complete().await;
    assert_eq!(read(&p), "售價照 [[菜單設計]] 的第一版，毛利抓六成五。\n- 重新試算過\n");
    assert!(!evs.iter().any(|e| matches!(e, Event::CheckpointCreated { .. })), "the workspace has nothing to do with it");
    let c = &h.record().file_changes["c1"][0];
    assert_eq!((c.path.as_str(), c.added, c.removed), ("開店計畫/成本試算.md", 2, 1));
    let n = c.note.clone().unwrap();
    undo(&docs(&f.home).unwrap(), &c.path, &taken_back(&n), false).unwrap();
    assert_eq!(read(&p), FILES[1].1);
}

#[tokio::test]
async fn a_note_changed_meanwhile_is_left_alone() {
    let f = folder(FILES);
    let p = f.notes.join("開店計畫/成本試算.md");
    let mut h = start(vec![one("notes_edit", json!({ "note": "成本試算", "edits": [{ "old": "七成", "new": "六成" }] })), Step::Events(text("done"))], opts(&f, ApprovalPolicy::AlwaysAsk, AgentMode::Build));
    h.say("go");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, .. }) = evs.last() else { panic!() };
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    std::fs::write(&p, "毛利抓七成，我自己改過。\n").unwrap();
    h.send(Op::Approval { request_id: request_id.clone(), decision: ApprovalDecision::Approve });
    let (evs, _) = h.until_turn_complete().await;
    let (s, bad) = answer(&evs);
    assert!(bad && s.contains("changed by someone else meanwhile"), "{s}");
    assert_eq!(read(&p), "毛利抓七成，我自己改過。\n");
}

#[tokio::test]
async fn writing_new_notes_and_whole_ones() {
    let f = folder(FILES);
    let (s, bad) = call(&f, "notes_write", json!({ "path": "旅行/日本: 行程", "text": "看 [[菜單]] 和 [[還沒寫]]" })).await;
    assert!(!bad && s.contains("Created 旅行/日本 行程.md") && s.contains("lead to no note yet: 還沒寫."), "{s}");
    assert_eq!(read(&f.notes.join("旅行/日本 行程.md")), "看 [[菜單]] 和 [[還沒寫]]\n");
    // The whole text of a note only after it was read.
    let whole = json!({ "path": "成本試算", "text": "全部重寫" });
    let (s, bad) = call(&f, "notes_write", whole.clone()).await;
    assert!(bad && s.contains("Read it as it is now"), "{s}");
    let mut h = start(vec![one("notes_read", json!({ "note": "成本試算" })), one("notes_write", whole), Step::Events(text("ok"))], opts(&f, ApprovalPolicy::FullAuto, AgentMode::Build));
    h.say("go");
    h.until_turn_complete().await;
    assert_eq!(read(&f.notes.join("開店計畫/成本試算.md")), "全部重寫\n");
    // The same title in another folder is another note.
    assert!(!call(&f, "notes_write", json!({ "path": "讀書/成本試算", "text": "x" })).await.1);
    assert_eq!(read(&f.notes.join("開店計畫/成本試算.md")), "全部重寫\n");
    for p in ["../out", "/", "a//b", ".hidden/x/.."] {
        let (s, bad) = call(&f, "notes_write", json!({ "path": p, "text": "x" })).await;
        assert!(bad, "{p}: {s}");
    }
    assert!(!f.notes.parent().unwrap().join("out.md").exists());
}

#[tokio::test]
async fn edits_must_be_plain() {
    let f = folder(&[("N.md", "a b a\r\nc\r\n")]);
    for (old, new, says) in [("a", "x", "2 times"), ("z", "x", "is not in"), ("c", "c", "change nothing")] {
        let (s, bad) = call(&f, "notes_edit", json!({ "note": "N", "edits": [{ "old": old, "new": new }] })).await;
        assert!(bad && s.contains(says), "{old}: {s}");
    }
    assert!(!call(&f, "notes_edit", json!({ "note": "N", "edits": [{ "old": "b a\nc", "new": "b\nc d" }] })).await.1);
    assert_eq!(read(&f.notes.join("N.md")), "a b\r\nc d\r\n", "its line ends stay");
}

#[tokio::test]
async fn moving_takes_the_links_along() {
    let f = folder(FILES);
    let mut h = start(vec![one("notes_move", json!({ "note": "成本試算", "to": "財務/成本" })), Step::Events(text("ok"))], opts(&f, ApprovalPolicy::AlwaysAsk, AgentMode::Build));
    h.say("go");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, approval, .. }) = evs.last() else { panic!() };
    assert_eq!(*approval, ApprovalKind::NoteChange { path: "開店計畫/成本試算.md".into(), diff: String::new(), created: false, to: Some("財務/成本.md".into()), links: 1 });
    h.send(Op::Approval { request_id: request_id.clone(), decision: ApprovalDecision::Approve });
    let (evs, _) = h.until_turn_complete().await;
    assert!(answer(&evs).0.contains("Moved 開店計畫/成本試算.md to 財務/成本.md. The links to it in 1 other notes were changed."));
    assert!(read(&f.notes.join("開店計畫/菜單設計.md")).contains("[[成本]]"));
    // Only a name: in the same folder. Never over another note.
    assert!(!call(&f, "notes_move", json!({ "note": "開幕活動", "to": "開幕" })).await.1);
    assert!(f.notes.join("開店計畫/開幕.md").is_file());
    assert!(call(&f, "notes_move", json!({ "note": "開幕", "to": "菜單設計" })).await.1);
}

/// The page hands `docs_undo` the same JSON.
fn taken_back(n: &NoteUndo) -> Undo {
    serde_json::from_value(serde_json::to_value(n).unwrap()).unwrap()
}

#[tokio::test]
async fn links_follow_a_heading_that_gets_other_words() {
    let files = [
        ("菜單.md", "# 菜單\n\n先看 [[#飲料]]。\n\n## 飲料\n\n拿鐵一百四。\n\n## 甜點\n\n肉桂捲每天二十個。\n"),
        ("成本.md", "照 [[菜單#飲料|那幾杯]] 算，[豆子](菜單.md#飲料) 也是。\n"),
        ("活動.md", "[[菜單#甜點]] 買一送一，[[菜單]] 上要寫。\n"),
    ];
    let f = folder(&files);
    let at = |i: usize| read(&f.notes.join(files[i].0));
    let edit = json!({ "note": "菜單", "edits": [{ "old": "## 飲料", "new": "## 喝的" }] });
    let mut h = start(vec![one("notes_edit", edit), Step::Events(text("done"))], opts(&f, ApprovalPolicy::AlwaysAsk, AgentMode::Build));
    h.say("go");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, approval, .. }) = evs.last() else { panic!() };
    let ApprovalKind::NoteChange { diff, links, to, .. } = approval else { panic!("{approval:?}") };
    assert_eq!((*links, to), (1, &None));
    assert!(diff.contains("+先看 [[#喝的]]。"), "its own link is shown: {diff}");
    assert_eq!((at(0), at(1)), (files[0].1.into(), files[1].1.into()), "nothing before the answer");
    h.send(Op::Approval { request_id: request_id.clone(), decision: ApprovalDecision::Approve });
    let (evs, _) = h.until_turn_complete().await;
    let said = answer(&evs).0;
    assert!(said.contains("other words were changed in 成本.md.") && !said.contains("gone"), "{said}");
    assert_eq!(at(1), "照 [[菜單#喝的|那幾杯]] 算，[豆子](菜單.md#喝的) 也是。\n");
    assert_eq!(at(2), files[2].1);
    let c = h.record().file_changes["c1"][0].clone();
    undo(&docs(&f.home).unwrap(), &c.path, &taken_back(&c.note.unwrap()), false).unwrap();
    assert_eq!((at(0), at(1)), (files[0].1.into(), files[1].1.into()), "one step back takes all of it back");

    // A section that is taken out: its links stay, and the model hears of them.
    let (s, bad) = call(&f, "notes_edit", json!({ "note": "菜單", "edits": [{ "old": "## 甜點\n\n肉桂捲每天二十個。\n", "new": "" }] })).await;
    assert!(!bad && s.contains("gone now: #甜點 (in 活動.md)"), "{s}");
    assert_eq!(at(2), files[2].1);
}

#[tokio::test]
async fn planning_reads_only_and_the_switch_takes_all_away() {
    let f = folder(FILES);
    let step = || vec![Step::Events(text("ok"))];
    let names = |h: &Harness| h.provider.requests()[0].tools.iter().map(|t| t.name.clone()).filter(|n| n.starts_with("notes_")).collect::<Vec<_>>();
    let mut h = start(step(), opts(&f, ApprovalPolicy::AlwaysAsk, AgentMode::Plan));
    h.say("go");
    h.until_turn_complete().await;
    assert_eq!(names(&h), ["notes_search", "notes_read"]);
    let mut s = Settings::load(&f.home);
    s.ai = false;
    s.save(&f.home).unwrap();
    let mut h = start(step(), opts(&f, ApprovalPolicy::AlwaysAsk, AgentMode::Build));
    h.say("go");
    h.until_turn_complete().await;
    assert!(names(&h).is_empty());
}

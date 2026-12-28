//! The repo map: the `repo_map` tool (ignore rules, focus, budget, cache) and
//! the automatic map at the start of a conversation.

#[path = "agent_support/mod.rs"]
mod support;

use std::path::Path;
use std::time::{Duration, Instant};

use prism_engine::protocol::*;
use prism_engine::repomap;
use prism_engine::tools::{ToolContext, ToolOutput, ToolRegistry};
use serde_json::json;
use support::*;
use tokio_util::sync::CancellationToken;

fn write(dir: &Path, rel: &str, content: &[u8]) {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, content).unwrap();
}

async fn map(dir: &Path, args: serde_json::Value) -> ToolOutput {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let ctx = ToolContext { cwd: dir.to_path_buf(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox: None };
    ToolRegistry::builtin().get("repo_map").unwrap().run(args, &ctx).await.unwrap()
}

/// A small project in four languages.
fn project(dir: &Path) {
    write(dir, "src/core.rs", b"pub struct Engine;\nimpl Engine {\n    pub fn start(&self) -> Session { Session }\n}\npub struct Session;\n");
    write(dir, "src/cli.rs", b"use crate::core::{Engine, Session};\nfn main() { let s: Session = Engine.start(); }\n");
    write(dir, "web/store.ts", b"export class Store {\n  load(id: string) {}\n}\nexport function makeStore(): Store { return new Store(); }\n");
    write(dir, "web/app.tsx", b"import { makeStore } from './store';\nexport const App = () => { const s = makeStore(); s.load('x'); return <div />; };\n");
    write(dir, "tools/report.py", b"class Report:\n    def render(self):\n        return format_rows([])\n\ndef format_rows(rows):\n    return rows\n");
    write(dir, "server/main.go", b"package main\n\ntype Server struct{}\n\nfunc NewServer() *Server { return &Server{} }\n\nfunc main() { NewServer() }\n");
    write(dir, "README.md", b"# Demo\n");
}

#[tokio::test]
async fn maps_every_language_and_ranks_used_definitions() {
    let d = tempfile::tempdir().unwrap();
    project(d.path());
    let out = map(d.path(), json!({})).await;
    assert!(!out.is_error, "{}", out.content);
    let c = &out.content;
    for s in [
        "src/core.rs:",
        "1: pub struct Engine",
        "3: pub fn start(&self) -> Session",
        "web/store.ts:",
        "export class Store",
        "4: export function makeStore(): Store",
        "tools/report.py:",
        "class Report:",
        "5: def format_rows(rows):",
        "server/main.go:",
        "5: func NewServer() *Server",
        "README.md",
    ] {
        assert!(c.contains(s), "missing {s:?} in\n{c}");
    }
    // Engine (used by cli.rs) comes before cli.rs's own unused `main`.
    assert!(c.find("pub struct Engine").unwrap() < c.find("src/cli.rs").unwrap_or(usize::MAX), "{c}");
    assert!(c.starts_with("Repo map of the workspace: 7 of 7 files shown"), "{c}");
}

#[tokio::test]
async fn ignore_rules_and_skipped_files() {
    let d = tempfile::tempdir().unwrap();
    project(d.path());
    write(d.path(), ".gitignore", b"generated/\n*.log\n");
    write(d.path(), "generated/out.rs", b"pub struct Generated;\n");
    write(d.path(), "debug.log", b"x\n");
    write(d.path(), "node_modules/lib/index.js", b"export function vendored() {}\n");
    write(d.path(), "target/debug/build.rs", b"pub fn built() {}\n");
    write(d.path(), ".hidden/secret.rs", b"pub fn hidden() {}\n");
    write(d.path(), "Cargo.lock", b"# lock\n");
    write(d.path(), "assets/logo.png", b"\x89PNG\r\n");
    write(d.path(), "dist/app.min.js", b"function a(){}\n");
    write(d.path(), "src/blob.rs", b"pub fn looks_like_code() {}\0\0\0");
    // Over the parse limit: listed by name, not read.
    let mut big = b"pub fn huge_file() {}\n".to_vec();
    big.resize(repomap::MAX_PARSE_BYTES as usize + 10, b'\n');
    write(d.path(), "src/huge.rs", &big);
    // Minified bundle with a source extension.
    write(d.path(), "web/bundle.js", format!("function minified(){{}}{}\n", "x;".repeat(30_000)).as_bytes());

    let c = map(d.path(), json!({"max_tokens": 4000})).await.content;
    for gone in ["Generated", "debug.log", "vendored", "built", "hidden", "Cargo.lock", "logo.png", "app.min.js", "looks_like_code", "huge_file", "minified"] {
        assert!(!c.contains(gone), "{gone} should not be in\n{c}");
    }
    // Unparsed files still appear by name.
    assert!(c.contains("src/: blob.rs, huge.rs") || (c.contains("blob.rs") && c.contains("huge.rs")), "{c}");
    assert!(c.contains("bundle.js"), "{c}");
}

#[tokio::test]
async fn focus_path_scope_and_budget() {
    let d = tempfile::tempdir().unwrap();
    project(d.path());
    // A symbol: its definition comes first.
    let c = map(d.path(), json!({"focus": ["format_rows"], "max_tokens": 256})).await.content;
    let first = c.lines().find(|l| l.ends_with(':') && !l.starts_with("Repo map")).unwrap();
    assert_eq!(first, "tools/report.py:", "{c}");
    // One string works as well as a list; unknown names are reported.
    let c = map(d.path(), json!({"focus": "nothing_like_this"})).await.content;
    assert!(c.contains("[no file or definition matches: nothing_like_this]"), "{c}");
    // A file: what it uses is ranked up.
    let c = map(d.path(), json!({"focus": ["web/app.tsx"]})).await.content;
    assert!(c.find("web/store.ts:").unwrap() < c.find("src/core.rs:").unwrap(), "{c}");
    // Only a folder.
    let c = map(d.path(), json!({"path": "src"})).await.content;
    assert!(c.starts_with("Repo map of src: 2 of 2 files"), "{c}");
    assert!(!c.contains("store.ts"));
    let out = map(d.path(), json!({"path": "nope"})).await;
    assert!(out.is_error);
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let ctx = ToolContext { cwd: d.path().to_path_buf(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox: None };
    let outside = ToolRegistry::builtin().get("repo_map").unwrap().run(json!({"path": "../.."}), &ctx).await;
    assert!(matches!(outside, Err(prism_engine::tools::ToolError::OutsideWorkspace(_))));
}

#[tokio::test]
async fn budget_limits_large_projects() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..300 {
        write(d.path(), &format!("src/m{i:03}.rs"), format!("pub struct Thing{i};\npub fn use_{i}(t: Thing{}) {{}}\n", (i + 1) % 300).as_bytes());
    }
    let out = map(d.path(), json!({"max_tokens": 512})).await;
    let tokens = prism_engine::context::estimate_text_tokens(&out.content);
    assert!(tokens < 700, "{tokens} tokens:\n{}", out.content);
    assert!(out.content.contains("more files not shown"), "{}", out.content);
}

#[test]
fn cache_reuses_unchanged_files_and_sees_edits() {
    let d = tempfile::tempdir().unwrap();
    project(d.path());
    let root = d.path().canonicalize().unwrap();
    let deadline = || Instant::now() + Duration::from_secs(10);
    let first = repomap::index(&root, None, deadline(), None).unwrap();
    assert_eq!(first.parsed_now, 6);
    assert!(!first.partial && !first.truncated);
    let again = repomap::index(&root, None, deadline(), None).unwrap();
    assert_eq!(again.parsed_now, 0, "nothing changed");
    // An edit (new size, so a coarse mtime can't hide it) and a deletion.
    write(d.path(), "src/cli.rs", b"pub fn added_later() {}\n");
    std::fs::remove_file(d.path().join("server/main.go")).unwrap();
    let third = repomap::index(&root, None, deadline(), None).unwrap();
    assert_eq!(third.parsed_now, 1);
    assert_eq!(third.files.len(), 6);
    let cli = third.files.iter().find(|f| f.rel == "src/cli.rs").unwrap();
    assert_eq!(cli.tags.as_ref().unwrap().defs[0].name, "added_later");
    // A folder only: the rest of the cache stays.
    let src = repomap::index(&root, Some("src"), deadline(), None).unwrap();
    assert_eq!(src.files.iter().map(|f| f.rel.as_str()).collect::<Vec<_>>(), ["src/cli.rs", "src/core.rs"]);
    assert_eq!(repomap::index(&root, None, deadline(), None).unwrap().parsed_now, 0);
    // A deadline in the past: files are listed, nothing is parsed, and the
    // result says it's partial.
    write(d.path(), "src/new.rs", b"pub fn fresh() {}\n");
    let past = Instant::now().checked_sub(Duration::from_secs(1)).unwrap_or_else(Instant::now);
    let late = repomap::index(&root, None, past, None).unwrap();
    assert!(late.partial || late.truncated);
}

/// The map of this repository shows the engine's main types.
#[tokio::test]
async fn map_of_this_repository() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let started = Instant::now();
    // (Room to spare: at 4096, a few new files in the repository push a type out.)
    let c = map(&root, json!({"max_tokens": 6000})).await.content;
    eprintln!("repo map of Prism in {:?}", started.elapsed());
    for s in ["crates/engine/src/tools/mod.rs:", "pub trait Tool", "pub struct ToolRegistry", "pub struct Engine", "pub trait Provider", "pub struct ThreadRecord"] {
        assert!(c.contains(s), "missing {s:?} in\n{c}");
    }
    // Focused on the agent loop, its own definitions lead.
    let c = map(&root, json!({"focus": ["crates/engine/src/agent/turn.rs"], "max_tokens": 1024})).await.content;
    assert!(c.contains("crates/engine/src/agent/turn.rs:"), "{c}");
    assert!(c.contains("async fn run_turn"), "{c}");
}

// ── The automatic map ───────────────────────────────────────────────────────

const FILES: &[(&str, &str)] = &[
    ("src/core.rs", "pub struct Engine;\nimpl Engine {\n    pub fn start(&self) {}\n}\n"),
    ("src/cli.rs", "use crate::core::Engine;\npub fn run_cli(e: Engine) { e.start(); }\n"),
    ("src/server.rs", "use crate::core::Engine;\npub fn serve(e: Engine) { e.start(); }\n"),
];

fn first_user(req: &ModelRequest) -> &Message {
    req.messages.iter().find(|m| m.role == Role::User).unwrap()
}

#[tokio::test]
async fn auto_map_goes_with_the_first_message_and_never_changes() {
    let mut h = start(vec![Step::Events(text("one")), Step::Events(text("two"))], Opts { repo_map: true, files: FILES.to_vec(), ..Default::default() });
    h.say("hi");
    h.until_turn_complete().await;
    // The project changes; the map sent with the conversation does not.
    std::fs::write(h.dir.path().join("src/extra.rs"), "pub fn brand_new() {}\n").unwrap();
    h.say("again");
    h.until_turn_complete().await;

    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let m0 = first_user(&reqs[0]);
    let Part::Text { text: map } = &m0.parts[0] else { panic!("{m0:?}") };
    assert!(map.starts_with("<repo-map>") && map.contains("src/core.rs:") && map.contains("pub struct Engine"), "{map}");
    assert!(matches!(&m0.parts[1], Part::Text { text } if text == "hi"));
    assert_eq!(first_user(&reqs[1]), m0, "the first message must stay byte-identical");
    assert!(!map.contains("brand_new"));
    // The system prompt has no map, and the stored history neither.
    assert!(!reqs[0].system.as_deref().unwrap_or("").contains("repo-map"));
    assert_eq!(reqs[0].system, reqs[1].system);
    let rec = h.record();
    assert_eq!(rec.messages[0].parts.len(), 1);
    assert_eq!(rec.repo_map.as_deref(), Some(map.as_str()));
}

#[tokio::test]
async fn auto_map_can_be_turned_off_and_skips_tiny_folders() {
    let mut config = prism_engine::config::Config::default();
    config.repo_map.auto = false;
    let mut h = start(vec![Step::Events(text("ok"))], Opts { repo_map: true, files: FILES.to_vec(), config, ..Default::default() });
    h.say("hi");
    h.until_turn_complete().await;
    assert_eq!(first_user(&h.provider.requests()[0]).parts.len(), 1);
    assert_eq!(h.record().repo_map, None);

    // Fewer than three files with definitions: not worth a map.
    let mut h = start(vec![Step::Events(text("ok"))], Opts { repo_map: true, files: FILES[..2].to_vec(), ..Default::default() });
    h.say("hi");
    h.until_turn_complete().await;
    assert_eq!(first_user(&h.provider.requests()[0]).parts.len(), 1);
}

#[tokio::test]
async fn no_auto_map_for_conversations_that_already_started() {
    let mut h = start(
        vec![Step::Events(text("ok"))],
        Opts { repo_map: true, files: FILES.to_vec(), messages: vec![Message::user_text("earlier"), Message::assistant_text("yes")], ..Default::default() },
    );
    h.say("hi");
    h.until_turn_complete().await;
    assert_eq!(first_user(&h.provider.requests()[0]).parts.len(), 1);
}

//! Engine facade: thread lifecycle, persistence, resume, config, model info.

#[path = "agent_support/mod.rs"]
mod support;

use std::sync::Arc;
use std::time::Duration;

use prism_engine::config::{Config, ProviderConfig, ProviderKind};
use prism_engine::protocol::*;
use prism_engine::{Engine, ThreadHandle, ThreadOptions};
use support::*;

fn config() -> Config {
    let mut c = Config {
        default_provider: Some("mock".into()),
        default_model: Some("mock-model".into()),
        ..Default::default()
    };
    c.providers.insert(
        "mock".into(),
        ProviderConfig {
            kind: ProviderKind::OpenaiCompat,
            base_url: "http://127.0.0.1:9/v1".into(),
            ..Default::default()
        },
    );
    c.providers.insert(
        "other".into(),
        ProviderConfig {
            kind: ProviderKind::OpenaiCompat,
            base_url: "http://127.0.0.1:9/v1".into(),
            enabled_models: vec!["o1".into(), "o2".into()],
            ..Default::default()
        },
    );
    c
}

fn engine(provider: Arc<MockProvider>, home: &std::path::Path) -> Engine {
    let writer = Arc::new(Writer::default());
    Engine::with_services(
        config(),
        home.to_path_buf(),
        Arc::new(MockServices {
            provider,
            window: 50_000,
            live_config: None,
        }),
        registry(writer),
        None,
    )
}

async fn until_complete(h: &mut ThreadHandle) -> Vec<Event> {
    let mut v = vec![];
    loop {
        let e = tokio::time::timeout(Duration::from_secs(5), h.events.recv())
            .await
            .unwrap()
            .unwrap();
        let done = matches!(e, Event::TurnComplete { .. });
        v.push(e);
        if done {
            return v;
        }
    }
}

#[tokio::test]
async fn spawn_persist_list_resume_delete() {
    let home = tempfile::tempdir().unwrap();
    let ws = tempfile::tempdir().unwrap();
    let provider = MockProvider::new(vec![
        Step::Events(text("first answer")),
        Step::Events(text("second answer")),
    ]);
    let eng = engine(provider.clone(), home.path());
    assert!(eng.list_threads().unwrap().is_empty());

    let mut h = eng
        .spawn_thread(ThreadOptions {
            cwd: ws.path().to_path_buf(),
            effort: Some(Effort::High),
            ..Default::default()
        })
        .await
        .unwrap();
    match h.events.recv().await.unwrap() {
        Event::SessionConfigured {
            provider,
            model,
            effort,
            context_window,
            ..
        } => {
            assert_eq!(
                (provider.as_str(), model.as_str(), effort),
                ("mock", "mock-model", Effort::High)
            );
            assert_eq!(context_window, Some(50_000));
        }
        e => panic!("{e:?}"),
    }
    h.submit(Op::UserMessage {
        text: "remember 42".into(),
        images: vec![],
    });
    until_complete(&mut h).await;
    let id = h.id.clone();

    let list = eng.list_threads().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, id);
    assert_eq!(list[0].title, "remember 42");
    assert_eq!(list[0].message_count, 2);
    let rec = eng.get_thread(&id).unwrap();
    assert_eq!(rec.effort, Effort::High);
    assert_eq!(
        rec.cwd,
        std::fs::canonicalize(ws.path())
            .unwrap()
            .display()
            .to_string()
    );

    h.submit(Op::Shutdown);
    drop(h);

    let mut h2 = eng.resume_thread(&id).await.unwrap();
    assert!(matches!(
        h2.events.recv().await.unwrap(),
        Event::SessionConfigured {
            effort: Effort::High,
            ..
        }
    ));
    // Resumed thread re-announces its context usage.
    assert!(matches!(
        h2.events.recv().await.unwrap(),
        Event::TokenUsage { .. }
    ));
    h2.submit(Op::UserMessage {
        text: "what number?".into(),
        images: vec![],
    });
    until_complete(&mut h2).await;
    let reqs = provider.requests();
    let msgs = &reqs[1].messages;
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[0].text(), "remember 42");
    assert_eq!(msgs[1].text(), "first answer");
    assert_eq!(eng.get_thread(&id).unwrap().messages.len(), 4);

    eng.delete_thread(&id).unwrap();
    assert!(eng.list_threads().unwrap().is_empty());
    assert!(eng.get_thread(&id).is_err());
    assert!(eng.resume_thread(&id).await.is_err());
}

#[tokio::test]
async fn spawn_errors() {
    let home = tempfile::tempdir().unwrap();
    let eng = engine(MockProvider::new(vec![]), home.path());
    let missing = home.path().join("nope");
    assert!(eng
        .spawn_thread(ThreadOptions {
            cwd: missing,
            ..Default::default()
        })
        .await
        .is_err());
    let ws = tempfile::tempdir().unwrap();
    assert!(eng
        .spawn_thread(ThreadOptions {
            cwd: ws.path().into(),
            provider: Some("unknown".into()),
            ..Default::default()
        })
        .await
        .is_err());
}

#[test]
fn resolve_model_defaults() {
    let home = tempfile::tempdir().unwrap();
    let eng = engine(MockProvider::new(vec![]), home.path());
    assert_eq!(
        eng.resolve_model(None, None).unwrap(),
        ("mock".into(), "mock-model".into())
    );
    assert_eq!(
        eng.resolve_model(Some("other"), None).unwrap(),
        ("other".into(), "o1".into())
    );
    assert_eq!(
        eng.resolve_model(Some("other"), Some("o2")).unwrap(),
        ("other".into(), "o2".into())
    );
}

#[test]
fn set_config_persists() {
    let home = tempfile::tempdir().unwrap();
    let eng = engine(MockProvider::new(vec![]), home.path());
    let mut c = eng.config();
    c.max_steps = 7;
    eng.set_config(c).unwrap();
    assert_eq!(eng.config().max_steps, 7);
    let loaded = Config::load_from(&home.path().join("config.toml")).unwrap();
    assert_eq!(loaded.max_steps, 7);
}

#[tokio::test]
async fn translate_and_test_provider_use_services() {
    let home = tempfile::tempdir().unwrap();
    let provider = MockProvider::new(vec![Step::Events(text("  你好  "))]);
    let eng = engine(provider.clone(), home.path());
    assert_eq!(eng.translate("hello", "zh-TW").await.unwrap(), "你好");
    let req = &provider.requests()[0];
    assert!(req.tools.is_empty());
    assert!(req.system.as_ref().unwrap().contains("zh-TW"));
    assert_eq!(req.model, "mock-model");

    let r = eng.test_provider("mock").await;
    assert!(r.ok, "{r:?}");
    assert_eq!(r.model_count, 1);
    let r = eng.test_provider("missing").await;
    assert!(!r.ok && r.error.is_some());
    assert_eq!(eng.list_models("mock").await.unwrap()[0].id, "mock-model");
}

#[tokio::test]
async fn real_engine_model_info_uses_overrides_and_default_window() {
    let home = tempfile::tempdir().unwrap();
    let mut c = config();
    c.providers
        .get_mut("mock")
        .unwrap()
        .context_windows
        .insert("big-model".into(), 1_000_000);
    let eng = Engine::with_home(c, home.path().to_path_buf());
    let info = eng.model_info("mock", "big-model").await.unwrap();
    assert_eq!(info.context_window, Some(1_000_000));
    let info = eng
        .model_info("mock", "totally-unknown-model-xyz")
        .await
        .unwrap();
    assert!(info.context_window.unwrap() > 0);
    // Nothing panics on a fresh engine.
    assert!(eng.list_threads().unwrap().is_empty());
}

/// The UI's copy of a record offers only checkpoints that can still be
/// restored: after the stores are cleared, none. Freeing unused space keeps
/// the stores of folders that saved conversations use.
#[test]
fn records_drop_checkpoints_whose_store_was_cleared() {
    use prism_engine::store::checkpoint::CheckpointStore;
    let home = tempfile::tempdir().unwrap();
    let (ws, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    std::fs::write(ws.path().join("f.txt"), "x").unwrap();
    std::fs::write(other.path().join("g.txt"), "y").unwrap();
    let root = home.path().join("checkpoints");
    let real = CheckpointStore::open_at(ws.path(), &root).unwrap().snapshot("before write_file f.txt", 1).unwrap();
    CheckpointStore::open_at(other.path(), &root).unwrap().snapshot("orphan", 1).unwrap();

    let mut rec = prism_engine::agent::new_record("t1".into(), ws.path(), "mock".into(), "mock-model".into(), Effort::Medium, AgentMode::Build, ApprovalPolicy::AlwaysAsk);
    rec.messages.push(Message::user_text("hi"));
    let fake = CheckpointInfo { id: "0123456789abcdef".into(), label: "lost".into(), created_at: String::new(), turn: 1 };
    rec.checkpoints = vec![real.clone(), fake];
    prism_engine::store::ThreadStore::new(home.path()).save(&rec).unwrap();

    let eng = engine(MockProvider::new(vec![]), home.path());
    assert_eq!(eng.get_thread_checked("t1").unwrap().checkpoints, vec![real.clone()]);
    assert_eq!(eng.get_thread("t1").unwrap().checkpoints.len(), 2, "the file itself is not rewritten");

    let u = eng.checkpoint_usage();
    assert_eq!((u.stores, u.orphan_stores), (2, 1));
    assert_eq!(eng.clear_checkpoints(false).stores, 1);
    assert_eq!(eng.get_thread_checked("t1").unwrap().checkpoints, vec![real]);

    assert_eq!(eng.clear_checkpoints(true).stores, 1);
    assert!(eng.get_thread_checked("t1").unwrap().checkpoints.is_empty());
    assert_eq!(eng.checkpoint_usage().stores, 0);
}

//! v0.2.0 plan §2 issues #1–#11: one reproduction each.
//!
//! All servers are fakes on random 127.0.0.1 ports; keys live in an in-memory
//! key store; the models.dev catalog stays offline.

mod fake_http;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use fake_http::*;
use prism_engine::config::{Config, ModelRef, ProviderConfig, ProviderKind, TranslatorConfig};
use prism_engine::protocol::*;
use prism_engine::{Engine, ThreadHandle, ThreadOptions, UpsertRequest, VerifyLevel};
use serde_json::json;

fn setup() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::env::set_var("PRISM_OFFLINE_CATALOG", "1");
        if std::env::var_os("PRISM_HOME").is_none() {
            let dir = std::env::temp_dir().join(format!("prism-test-home-{}", std::process::id()));
            std::env::set_var("PRISM_HOME", dir);
        }
    });
}

fn compat(base: &str, models: &[&str]) -> ProviderConfig {
    ProviderConfig {
        kind: ProviderKind::OpenaiCompat,
        base_url: format!("{base}/v1"),
        enabled_models: models.iter().map(|m| m.to_string()).collect(),
        ..Default::default()
    }
}

fn engine_with(cfg: Config, home: &std::path::Path) -> (Engine, Arc<MemKeys>) {
    let keys = Arc::new(MemKeys::default());
    (
        Engine::with_home_and_keys(cfg, home.to_path_buf(), keys.clone()),
        keys,
    )
}

fn upsert(id: Option<&str>, provider: serde_json::Value, key: Option<&str>) -> UpsertRequest {
    serde_json::from_value(json!({"id": id, "provider": provider, "api_key": key})).unwrap()
}

async fn until_complete(h: &mut ThreadHandle) -> Vec<Event> {
    let mut v = vec![];
    loop {
        let e = tokio::time::timeout(Duration::from_secs(10), h.events.recv())
            .await
            .expect("event timeout")
            .expect("thread ended");
        let done = matches!(e, Event::TurnComplete { .. });
        v.push(e);
        if done {
            return v;
        }
    }
}

fn say(h: &ThreadHandle, text: &str) {
    assert!(h.submit(Op::UserMessage {
        text: text.into(),
        images: vec![]
    }));
}

fn chat_server(answer: &'static str) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
    move |r: &Req| match r.path.as_str() {
        "/v1/chat/completions" => Resp::Sse(sse_text(answer)),
        "/v1/models" => Resp::json(models(&["m"])),
        _ => Resp::not_found(),
    }
}

// #1 — open threads pick up new settings; a deleted provider stops them.
#[tokio::test]
async fn issue_01_running_thread_rebuilds_after_config_change() {
    setup();
    let a = serve(chat_server("from A")).await;
    let b = serve(chat_server("from B")).await;
    let home = tempfile::tempdir().unwrap();
    let ws = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers.insert("p".into(), compat(&a.base, &["m"]));
    cfg.default = Some(ModelRef {
        provider: "p".into(),
        model: "m".into(),
    });
    let (eng, _) = engine_with(cfg, home.path());
    let mut h = eng
        .spawn_thread(ThreadOptions {
            cwd: ws.path().into(),
            ..Default::default()
        })
        .await
        .unwrap();

    say(&h, "hi");
    let evs = until_complete(&mut h).await;
    assert!(
        evs.iter()
            .any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "from A")),
        "{evs:?}"
    );
    let g0 = eng.provider_generation("p").unwrap();

    // Fix the URL while the thread is open.
    let res = eng
        .upsert_provider(upsert(
            Some("p"),
            json!({"base_url": format!("{}/v1", b.base)}),
            None,
        ))
        .unwrap();
    assert!(res.generation > g0);
    say(&h, "again");
    let evs = until_complete(&mut h).await;
    assert!(
        evs.iter()
            .any(|e| matches!(e, Event::ProviderUpdated { provider, .. } if provider == "p")),
        "{evs:?}"
    );
    assert!(
        evs.iter()
            .any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "from B")),
        "{evs:?}"
    );
    assert_eq!(a.hits("/v1/chat/completions"), 1);
    assert_eq!(b.hits("/v1/chat/completions"), 1);

    // Delete it: the thread reports provider_deleted instead of carrying on.
    eng.delete_provider("p").unwrap();
    say(&h, "still there?");
    let evs = until_complete(&mut h).await;
    assert!(
        evs.iter().any(|e| matches!(e, Event::Error { error: Some(i), .. } if i.code == ErrorCode::ProviderDeleted)),
        "{evs:?}"
    );
    assert!(evs.iter().any(|e| matches!(
        e,
        Event::TurnComplete {
            reason: TurnEndReason::Error,
            ..
        }
    )));
    assert_eq!(b.hits("/v1/chat/completions"), 1);
}

// #1 (SetModel) — switching to the same provider id still rebuilds.
#[tokio::test]
async fn issue_01_set_model_always_rebuilds() {
    setup();
    let a = serve(chat_server("A")).await;
    let b = serve(chat_server("B")).await;
    let home = tempfile::tempdir().unwrap();
    let ws = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers.insert("p".into(), compat(&a.base, &["m"]));
    let (eng, _) = engine_with(cfg, home.path());
    let mut h = eng
        .spawn_thread(ThreadOptions {
            cwd: ws.path().into(),
            ..Default::default()
        })
        .await
        .unwrap();
    eng.upsert_provider(upsert(
        Some("p"),
        json!({"base_url": format!("{}/v1", b.base)}),
        None,
    ))
    .unwrap();
    assert!(h.submit(Op::SetModel {
        provider: "p".into(),
        model: "m".into()
    }));
    say(&h, "x");
    let evs = until_complete(&mut h).await;
    assert!(
        evs.iter()
            .any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "B")),
        "{evs:?}"
    );
    assert_eq!(a.hits("/v1/chat/completions"), 0);
}

// #2 — the default model is {provider, model}, validated, and cleared with its provider.
#[tokio::test]
async fn issue_02_default_model_never_points_at_wrong_provider() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers
        .insert("a".into(), compat("http://127.0.0.1:9", &["a-model"]));
    cfg.providers
        .insert("b".into(), compat("http://127.0.0.1:9", &["b-model"]));
    cfg.default = Some(ModelRef {
        provider: "a".into(),
        model: "a-model".into(),
    });
    let (eng, _) = engine_with(cfg, home.path());

    // Another provider never inherits a's model id.
    assert_eq!(
        eng.resolve_model(Some("b"), None).unwrap(),
        ("b".into(), "b-model".into())
    );
    // Unknown provider as default is rejected.
    let e = eng.set_default_model("nope", "x").unwrap_err();
    assert_eq!(e.code, ErrorCode::UnknownProvider);
    assert_eq!(eng.config().default.unwrap().provider, "a");
    // Validation rejects a dangling default.
    let mut bad = eng.config();
    bad.default = Some(ModelRef {
        provider: "gone".into(),
        model: "m".into(),
    });
    assert!(bad.clone().validate().is_err());
    // …but save_config repairs it (older UIs) and reports it.
    let (warnings, _) = eng.save_config(bad).unwrap();
    assert!(warnings.iter().any(|w| w.code == "default_cleared"));
    assert!(eng.config().default.is_none());
    // Deleting the default provider clears the default.
    eng.set_default_model("a", "a-model").unwrap();
    let r = eng.delete_provider("a").unwrap();
    assert!(r.cleared.contains(&"default_model".to_string()));
    assert!(eng.config().default.is_none());
    // New threads fall back to the remaining provider's own model.
    assert_eq!(
        eng.resolve_model(None, None).unwrap(),
        ("b".into(), "b-model".into())
    );
}

// #3 — the first provider is usable right after it is added (no restart / new chat needed).
#[tokio::test]
async fn issue_03_first_provider_usable_immediately() {
    setup();
    let srv = serve(chat_server("ready")).await;
    let home = tempfile::tempdir().unwrap();
    let ws = tempfile::tempdir().unwrap();
    let (eng, _) = engine_with(Config::default(), home.path());
    assert!(eng.resolve_model(None, None).is_err());
    let res = eng
        .upsert_provider(upsert(None, json!({"preset": "custom-openai", "base_url": format!("{}/v1", srv.base), "enabled_models": ["m"]}), None))
        .unwrap();
    assert!(res.created);
    let mut h = eng
        .spawn_thread(ThreadOptions {
            cwd: ws.path().into(),
            ..Default::default()
        })
        .await
        .unwrap();
    say(&h, "hi");
    let evs = until_complete(&mut h).await;
    assert!(
        evs.iter()
            .any(|e| matches!(e, Event::AssistantMessageComplete { text } if text == "ready")),
        "{evs:?}"
    );
}

// #4 — local models: data from the server, price 0, no 128k guess, not hidden.
#[tokio::test]
async fn issue_04_local_models_use_server_metadata() {
    setup();
    let srv = serve(|r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/v1/models") => Resp::json(models(&["qwen3:8b", "deepseek-r1:14b"])),
        ("GET", "/") => Resp::Text(200, "Ollama is running".into()),
        ("GET", "/api/ps") => Resp::json(json!({"models": []})),
        ("POST", "/api/show") => {
            let name = r.json()["model"].as_str().unwrap_or_default().to_string();
            let caps = if name.starts_with("qwen3") { json!(["completion", "tools", "thinking"]) } else { json!(["completion", "thinking"]) };
            Resp::json(json!({"capabilities": caps, "model_info": {"general.architecture": "qwen3", "qwen3.context_length": 131072}, "details": {"parameter_size": "8B"}}))
        }
        _ => Resp::not_found(),
    })
    .await;
    let home = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers.insert(
        "ollama".into(),
        ProviderConfig {
            preset: Some("ollama".into()),
            server: Some("ollama".into()),
            location: Some(prism_engine::config::Location::Local),
            base_url: format!("{}/v1", srv.base),
            ..Default::default()
        },
    );
    let (eng, _) = engine_with(cfg, home.path());
    let list = eng.list_models_info("ollama", false).await.unwrap();
    let q = list.iter().find(|m| m.id == "qwen3:8b").unwrap();
    assert_eq!(q.supports_tools, Some(true), "not hidden as tool-less");
    assert_eq!(
        q.context_window,
        Some(4096),
        "Ollama default context, not 128k"
    );
    assert_eq!(q.context_max, Some(131072));
    assert_eq!(q.context_source.as_deref(), Some("server_default"));
    assert_eq!(q.input_price_per_mtok, Some(0.0));
    let d = list.iter().find(|m| m.id == "deepseek-r1:14b").unwrap();
    assert_eq!(
        d.output_price_per_mtok,
        Some(0.0),
        "no reseller price for a local model"
    );
    assert_eq!(d.supports_tools, Some(false));
    // model_info (used by threads for compaction) agrees.
    let info = eng.model_info("ollama", "deepseek-r1:14b").await.unwrap();
    assert_eq!(info.context_window, Some(4096));
    // Unknown local model: 32k fallback, marked as a default.
    let info = eng.model_info("ollama", "never-listed").await.unwrap();
    assert_eq!(info.context_window, Some(32_768));
    assert_eq!(info.context_source.as_deref(), Some("default"));
}

// #5 — a server that is down never "passes" the test, even with enabled models.
#[tokio::test]
async fn issue_05_verification_never_falls_back_to_enabled_models() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers
        .insert("down".into(), compat("http://127.0.0.1:9", &["m1", "m2"]));
    let (eng, _) = engine_with(cfg, home.path());
    let r = eng.verify_provider("down", VerifyLevel::Quick, None).await;
    assert!(!r.ok);
    assert_eq!(r.error.as_ref().unwrap().code, ErrorCode::ConnectionRefused);
    assert!(r.badges.is_empty());
    let t = eng.test_provider("down").await;
    assert!(!t.ok && t.error.is_some() && t.model_count == 0);
    assert!(eng.list_models("down").await.is_err());
}

// #6 — deleting removes the key, the default model and the translator; a new
// provider with the same id does not inherit the old key.
#[tokio::test]
async fn issue_06_delete_cleans_up_everything() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let (eng, keys) = engine_with(Config::default(), home.path());
    eng.upsert_provider(upsert(Some("p"), json!({"preset": "custom-openai", "base_url": "https://api.example.com/v1", "enabled_models": ["m"]}), Some("sk-test")))
        .unwrap();
    assert_eq!(eng.key_source("p"), "keyring");
    eng.set_default_model("p", "m").unwrap();
    let mut cfg = eng.config();
    cfg.translator = Some(TranslatorConfig {
        provider: "p".into(),
        model: "m".into(),
        target_language: "zh-TW".into(),
    });
    eng.save_config(cfg).unwrap();

    let r = eng.delete_provider("p").unwrap();
    for what in ["config", "api_key", "default_model", "translator"] {
        assert!(
            r.cleared.contains(&what.to_string()),
            "{what}: {:?}",
            r.cleared
        );
    }
    assert!(keys.keys.lock().unwrap().is_empty());
    let cfg = eng.config();
    assert!(cfg.default.is_none() && cfg.translator.is_none() && cfg.providers.is_empty());
    // Same id again, no key given: no stale key.
    keys.keys.lock().unwrap().insert("p".into(), "stale".into()); // e.g. left by v0.1
    eng.upsert_provider(upsert(
        Some("p"),
        json!({"preset": "custom-openai", "base_url": "https://api.example.com/v1"}),
        None,
    ))
    .unwrap();
    assert_eq!(eng.key_source("p"), "none");
    assert!(eng.delete_provider("missing").is_err());
}

// #7 — config and key are saved together.
#[tokio::test]
async fn issue_07_upsert_is_atomic() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let (eng, keys) = engine_with(Config::default(), home.path());
    keys.fail_writes.store(true, Ordering::SeqCst);
    let req = || upsert(None, json!({"preset": "openai"}), Some("sk-test"));
    let e = eng.upsert_provider(req()).unwrap_err();
    assert_eq!(e.code, ErrorCode::KeyringFailed);
    assert!(eng.config().providers.is_empty(), "no half-saved provider");
    assert!(
        !eng.config_path().exists()
            || !std::fs::read_to_string(eng.config_path())
                .unwrap()
                .contains("openai")
    );
    // Retrying works (no "id already exists").
    keys.fail_writes.store(false, Ordering::SeqCst);
    let r = eng.upsert_provider(req()).unwrap();
    assert!(r.created);
    assert_eq!(r.id, "openai");
    assert_eq!(
        keys.keys.lock().unwrap().get("openai").map(String::as_str),
        Some("sk-test")
    );

    // Config write fails → the key change is rolled back.
    let home2 = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(home2.path().join("config.toml").join("blocker")).unwrap();
    let (eng2, keys2) = engine_with(Config::default(), home2.path());
    keys2
        .keys
        .lock()
        .unwrap()
        .insert("openai".into(), "old".into());
    assert!(eng2
        .upsert_provider(upsert(
            Some("openai"),
            json!({"preset": "openai"}),
            Some("new")
        ))
        .is_err());
    assert_eq!(
        keys2.keys.lock().unwrap().get("openai").map(String::as_str),
        Some("old")
    );
    assert!(eng2.config().providers.is_empty());
}

// #8 — input is validated and normalised before it is saved.
#[tokio::test]
async fn issue_08_urls_are_validated_and_normalised() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let (eng, _) = engine_with(Config::default(), home.path());
    let r = eng
        .upsert_provider(upsert(
            Some("c"),
            json!({"preset": "custom-openai", "base_url": "api.example.com/v1/chat/completions"}),
            None,
        ))
        .unwrap();
    assert_eq!(r.provider.base_url, "https://api.example.com");
    assert!(r.warnings.iter().any(|w| w.code == "url_normalized"));
    for (bad, code) in [
        ("", ErrorCode::InvalidUrl),
        ("ftp://x.example", ErrorCode::InvalidUrl),
        ("http://user:pw@x.example", ErrorCode::InvalidUrl),
    ] {
        let e = eng
            .upsert_provider(upsert(
                Some("d"),
                json!({"preset": "custom-openai", "base_url": bad}),
                None,
            ))
            .unwrap_err();
        assert_eq!(e.code, code, "{bad}");
        assert_eq!(e.provider.as_deref(), Some("d"));
    }
    assert!(!eng.config().providers.contains_key("d"));
    // Kind changed but URL still ends in the other API's path.
    let r = eng
        .upsert_provider(upsert(Some("x"), json!({"preset": "custom-anthropic", "base_url": "https://proxy.example.com/v1/chat/completions"}), None))
        .unwrap();
    assert!(
        r.warnings.iter().any(|w| w.code == "kind_mismatch"),
        "{:?}",
        r.warnings
    );
    // Unknown preset / invalid id.
    assert_eq!(
        eng.upsert_provider(upsert(None, json!({"preset": "nope"}), None))
            .unwrap_err()
            .code,
        ErrorCode::InvalidConfig
    );
    assert_eq!(
        eng.upsert_provider(upsert(Some("bad id!"), json!({"preset": "openai"}), None))
            .unwrap_err()
            .code,
        ErrorCode::InvalidConfig
    );
}

// #9 — the model list follows config changes (cache keyed by generation).
#[tokio::test]
async fn issue_09_model_cache_invalidated_on_change() {
    setup();
    let n = Arc::new(AtomicUsize::new(0));
    let n2 = n.clone();
    let srv = serve(move |r: &Req| match r.path.as_str() {
        "/v1/models" => {
            let i = n2.fetch_add(1, Ordering::SeqCst);
            Resp::json(models(&[if i == 0 { "old-model" } else { "new-model" }]))
        }
        _ => Resp::not_found(),
    })
    .await;
    let home = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers.insert("p".into(), compat(&srv.base, &[]));
    let (eng, _) = engine_with(cfg, home.path());
    assert_eq!(
        eng.list_models_info("p", false).await.unwrap()[0].id,
        "old-model"
    );
    assert_eq!(
        eng.list_models_info("p", false).await.unwrap()[0].id,
        "old-model",
        "cached"
    );
    assert_eq!(srv.hits("/v1/models"), 1);
    let g = eng.provider_generation("p").unwrap();
    eng.upsert_provider(upsert(Some("p"), json!({"name": "Renamed"}), None))
        .unwrap();
    assert!(eng.provider_generation("p").unwrap() > g);
    assert_eq!(
        eng.list_models_info("p", false).await.unwrap()[0].id,
        "new-model"
    );
    // A key change is a config change too.
    let g = eng.provider_generation("p").unwrap();
    eng.set_api_key("p", "sk-new").unwrap();
    assert!(eng.provider_generation("p").unwrap() > g);
    eng.list_models_info("p", false).await.unwrap();
    assert_eq!(srv.hits("/v1/models"), 3);
    // Explicit refresh skips the cache.
    eng.list_models_info("p", true).await.unwrap();
    assert_eq!(srv.hits("/v1/models"), 4);
}

// #10 — listing models times out (12 s) instead of spinning forever.
#[tokio::test]
async fn issue_10_list_models_times_out() {
    setup();
    let srv = serve(|_: &Req| Resp::Hang).await;
    let home = tempfile::tempdir().unwrap();
    let mut cfg = Config::default();
    cfg.providers
        .insert("slow".into(), compat(&srv.base, &["m"]));
    let (eng, _) = engine_with(cfg, home.path());
    let t = Instant::now();
    let e = eng.list_models_info("slow", true).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Timeout, "{e:?}");
    assert!(t.elapsed() < Duration::from_secs(15), "{:?}", t.elapsed());
    assert!(t.elapsed() >= Duration::from_secs(11));
}

// #11 — the catalog refreshes in the background and retries after failures.
#[tokio::test]
async fn issue_11_catalog_retries_with_backoff() {
    setup();
    use prism_engine::provider::catalog::{CatalogSource, CatalogUpdater, ModelCatalog};
    let n = Arc::new(AtomicUsize::new(0));
    let n2 = n.clone();
    let srv = serve(move |_: &Req| {
        if n2.fetch_add(1, Ordering::SeqCst) < 2 {
            Resp::status(500, "{}")
        } else {
            Resp::json(json!({"openai": {"id": "openai", "models": {"gpt-new": {"id": "gpt-new", "limit": {"context": 400000, "output": 128000}}}}}))
        }
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let mut up = CatalogUpdater::new(
        dir.path().join("models-dev.json"),
        format!("{}/api.json", srv.base),
    );
    up.initial_backoff = Duration::from_millis(50);
    up.max_backoff = Duration::from_millis(200);
    let slot = Arc::new(std::sync::RwLock::new(Arc::new(ModelCatalog::builtin())));
    let task = tokio::spawn(up.run(slot.clone()));
    let t = Instant::now();
    loop {
        if slot.read().unwrap().source() == CatalogSource::Network {
            break;
        }
        assert!(
            t.elapsed() < Duration::from_secs(5),
            "catalog never refreshed"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    task.abort();
    assert!(
        n.load(Ordering::SeqCst) >= 3,
        "failed twice, then succeeded"
    );
    assert!(slot
        .read()
        .unwrap()
        .lookup(Some("openai"), "gpt-new")
        .is_some());
    assert!(dir.path().join("models-dev.json").exists(), "cache written");
}

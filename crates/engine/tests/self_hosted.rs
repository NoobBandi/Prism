//! Self-hosted servers (plan M3): `check_endpoint` fingerprints and native
//! metadata, against fake servers on random 127.0.0.1 ports.

mod fake_http;

use std::sync::Arc;

use fake_http::*;
use prism_engine::config::{Config, Location};
use prism_engine::protocol::ErrorCode;
use prism_engine::{CheckRequest, CheckResult, Engine, UpsertRequest};
use serde_json::json;

fn setup() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::env::set_var("PRISM_OFFLINE_CATALOG", "1");
        if std::env::var_os("PRISM_HOME").is_none() {
            std::env::set_var(
                "PRISM_HOME",
                std::env::temp_dir().join(format!("prism-test-home-{}", std::process::id())),
            );
        }
    });
}

async fn check(server: &str, srv: &Server, key: Option<&str>) -> CheckResult {
    let req = CheckRequest {
        server: server.into(),
        location: Location::Local,
        host: format!("127.0.0.1:{}", srv.port),
        api_key: key.map(str::to_string),
    };
    prism_engine::provider::local::check_endpoint(&req).await
}

fn engine() -> (Engine, tempfile::TempDir) {
    let home = tempfile::tempdir().unwrap();
    let eng = Engine::with_home_and_keys(
        Config::default(),
        home.path().to_path_buf(),
        Arc::new(MemKeys::default()),
    );
    (eng, home)
}

/// Add a provider through `upsert_provider` the way the UI does (preset + location + host).
fn add(eng: &Engine, preset: &str, srv: &Server) -> String {
    let req: UpsertRequest =
        serde_json::from_value(json!({"provider": {"preset": preset, "location": "local", "host": format!("127.0.0.1:{}", srv.port)}})).unwrap();
    eng.upsert_provider(req).unwrap().id
}

fn ollama_router(
    models_list: &'static [&'static str],
    loaded: Option<(&'static str, u64)>,
) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
    move |r: &Req| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/") => Resp::Text(200, "Ollama is running".into()),
        ("GET", "/v1/models") => Resp::json(models(models_list)),
        ("GET", "/api/ps") => Resp::json(
            json!({"models": loaded.map(|(n, c)| vec![json!({"name": n, "model": n, "context_length": c})]).unwrap_or_default()}),
        ),
        ("POST", "/api/show") => {
            let name = r.json()["model"].as_str().unwrap_or_default().to_string();
            let params = if name.contains("custom") {
                "num_ctx 16384\nstop \"<|end|>\""
            } else {
                ""
            };
            Resp::json(json!({
                "capabilities": ["completion", "tools", "thinking"],
                "parameters": params,
                "model_info": {"general.architecture": "llama", "llama.context_length": 131072},
            }))
        }
        _ => Resp::not_found(),
    }
}

#[tokio::test]
async fn ollama_fingerprint_and_metadata() {
    setup();
    let srv = serve(ollama_router(
        &["gpt-oss:20b", "qwen3:32b", "custom:latest"],
        Some(("qwen3:32b", 32768)),
    ))
    .await;
    let r = check("ollama", &srv, None).await;
    assert!(r.reachable && r.error.is_none(), "{r:?}");
    assert_eq!(r.server_guess.as_deref(), Some("ollama"));
    assert!(!r.server_mismatch);
    assert_eq!(r.model_count, Some(3));
    assert_eq!(r.base_url, format!("http://127.0.0.1:{}", srv.port));
    assert_eq!(
        r.url,
        format!("http://127.0.0.1:{}/v1/chat/completions", srv.port)
    );
    assert!(r.latency_ms.is_some());

    let (eng, _h) = engine();
    let id = add(&eng, "ollama", &srv);
    assert_eq!(id, "ollama");
    let cfg = eng.config();
    let pc = &cfg.providers[&id];
    assert_eq!(pc.server.as_deref(), Some("ollama"));
    assert_eq!(pc.location, Some(Location::Local));
    assert_eq!(
        pc.name.as_deref(),
        Some(format!("Ollama · 127.0.0.1:{}", srv.port).as_str())
    );
    let list = eng.list_models_info(&id, false).await.unwrap();
    let get = |m: &str| list.iter().find(|x| x.id == m).unwrap().clone();
    let loaded = get("qwen3:32b");
    assert_eq!(
        (
            loaded.context_window,
            loaded.context_source.as_deref(),
            loaded.loaded
        ),
        (Some(32768), Some("loaded"), Some(true))
    );
    let custom = get("custom:latest");
    assert_eq!(
        (custom.context_window, custom.context_source.as_deref()),
        (Some(16384), Some("configured"))
    );
    let idle = get("gpt-oss:20b");
    assert_eq!(
        (idle.context_window, idle.context_max, idle.loaded),
        (Some(4096), Some(131072), Some(false))
    );
    let levels = &idle.reasoning.as_ref().unwrap().levels;
    assert!(
        !levels.contains(&prism_engine::protocol::Effort::Off),
        "gpt-oss cannot turn reasoning off"
    );
    assert!(list
        .iter()
        .all(|m| m.input_price_per_mtok == Some(0.0) && m.supports_tools == Some(true)));
}

#[tokio::test]
async fn lmstudio_native_context() {
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(models(&["qwen/qwen3-30b-a3b", "openai/gpt-oss-20b"])),
        "/api/v1/models" => Resp::json(json!({"models": [
            {"key": "qwen/qwen3-30b-a3b", "type": "llm", "max_context_length": 40960,
             "loaded_instances": [{"id": "qwen/qwen3-30b-a3b", "config": {"context_length": 8192}}],
             "capabilities": {"vision": false, "trained_for_tool_use": true, "reasoning": {"allowed_options": ["off", "on"], "default": "on"}}},
            {"key": "openai/gpt-oss-20b", "type": "llm", "max_context_length": 131072, "loaded_instances": [],
             "capabilities": {"vision": false, "trained_for_tool_use": true, "reasoning": {"allowed_options": ["low", "medium", "high"], "default": "medium"}}}
        ]})),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("lmstudio", &srv, None).await;
    assert_eq!(r.server_guess.as_deref(), Some("lmstudio"), "{r:?}");
    let (eng, _h) = engine();
    let id = add(&eng, "lmstudio", &srv);
    let list = eng.list_models_info(&id, false).await.unwrap();
    let q = list.iter().find(|m| m.id == "qwen/qwen3-30b-a3b").unwrap();
    assert_eq!(
        (q.context_window, q.context_max, q.loaded),
        (Some(8192), Some(40960), Some(true))
    );
    assert_eq!(q.supports_tools, Some(true));
    let g = list.iter().find(|m| m.id == "openai/gpt-oss-20b").unwrap();
    assert_eq!(g.loaded, Some(false));
    assert_eq!(g.context_max, Some(131072));
    assert!(g
        .reasoning
        .as_ref()
        .unwrap()
        .levels
        .contains(&prism_engine::protocol::Effort::High));
}

#[tokio::test]
async fn llamacpp_props() {
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(json!({"object": "list", "data": [{"id": "gemma-3-12b", "object": "model", "owned_by": "llamacpp", "meta": {"n_ctx_train": 131072}}]})),
        "/props" => Resp::json(json!({"default_generation_settings": {"n_ctx": 16384}, "modalities": {"vision": true}, "chat_template_caps": {"supports_tools": true}})),
        "/health" => Resp::json(json!({"status": "ok"})),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("llamacpp", &srv, None).await;
    assert_eq!(r.server_guess.as_deref(), Some("llamacpp"), "{r:?}");
    let (eng, _h) = engine();
    let id = add(&eng, "llamacpp", &srv);
    let m = &eng.list_models_info(&id, false).await.unwrap()[0];
    assert_eq!(
        (
            m.context_window,
            m.context_max,
            m.supports_images,
            m.supports_tools
        ),
        (Some(16384), Some(131072), Some(true), Some(true))
    );
}

#[tokio::test]
async fn vllm_max_model_len() {
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(json!({"object": "list", "data": [{"id": "Qwen/Qwen3-32B", "object": "model", "owned_by": "vllm", "max_model_len": 32768}]})),
        "/health" => Resp::Text(200, String::new()),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("vllm", &srv, None).await;
    assert_eq!(r.server_guess.as_deref(), Some("vllm"), "{r:?}");
    assert!(!r.server_mismatch);
    let (eng, _h) = engine();
    let id = add(&eng, "vllm", &srv);
    let m = &eng.list_models_info(&id, false).await.unwrap()[0];
    assert_eq!(
        (m.context_window, m.context_source.as_deref()),
        (Some(32768), Some("server"))
    );
    assert_eq!(m.input_price_per_mtok, Some(0.0));
}

#[tokio::test]
async fn localai_fingerprint() {
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(models(&["llama-3.2-1b-instruct"])),
        "/.well-known/localai.json" => Resp::json(json!({"version": "v3.0.0"})),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("localai", &srv, None).await;
    assert_eq!(r.server_guess.as_deref(), Some("localai"), "{r:?}");
    assert!(!r.server_mismatch && r.warnings.iter().all(|w| w.code != "server_unconfirmed"));
}

#[tokio::test]
async fn koboldcpp_fingerprint_and_context() {
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(models(&["koboldcpp/Mistral-7B"])),
        "/api/extra/version" => Resp::json(json!({"result": "KoboldCpp", "version": "1.90"})),
        "/api/extra/true_max_context_length" => Resp::json(json!({"value": 8192})),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("koboldcpp", &srv, None).await;
    assert_eq!(r.server_guess.as_deref(), Some("koboldcpp"), "{r:?}");
    let (eng, _h) = engine();
    let id = add(&eng, "koboldcpp", &srv);
    let m = &eng.list_models_info(&id, false).await.unwrap()[0];
    assert_eq!(m.context_window, Some(8192));
}

#[tokio::test]
async fn mlx_lm_fingerprint() {
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(json!({"object": "list", "data": [{"id": "mlx-community/Qwen3-4B-4bit", "object": "model", "created": 1}]})),
        "/health" => Resp::json(json!({"status": "ok"})),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("mlx-lm", &srv, None).await;
    assert_eq!(r.server_guess.as_deref(), Some("mlx-lm"), "{r:?}");
    assert!(!r.server_mismatch);
}

#[tokio::test]
async fn lookalike_servers_are_flagged() {
    setup();
    // Chosen "Ollama", but the answers are vLLM's.
    let vllm = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(json!({"data": [{"id": "m", "owned_by": "vllm"}]})),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("ollama", &vllm, None).await;
    assert!(r.reachable);
    assert_eq!(r.server_guess.as_deref(), Some("vllm"));
    assert!(r.server_mismatch);
    assert!(r.warnings.iter().any(|w| w.code == "server_mismatch"));

    // Only looks like Ollama: an OpenAI-compatible list on port 11434-style
    // address, but none of Ollama's own answers.
    let generic = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(json!({"data": [{"id": "llama3", "owned_by": "library"}]})),
        "/" => Resp::Text(200, "OK".into()),
        _ => Resp::not_found(),
    })
    .await;
    let r = check("ollama", &generic, None).await;
    assert!(
        r.reachable && r.server_guess.is_none() && !r.server_mismatch,
        "{r:?}"
    );
    assert!(r.warnings.iter().any(|w| w.code == "server_unconfirmed"));
}

#[tokio::test]
async fn two_ollama_hosts_keep_their_models_apart() {
    setup();
    let a = serve(ollama_router(&["a-only:7b"], None)).await;
    let b = serve(ollama_router(&["b-only:7b"], None)).await;
    let (eng, _h) = engine();
    let ia = add(&eng, "ollama", &a);
    let ib = add(&eng, "ollama", &b);
    assert_eq!((ia.as_str(), ib.as_str()), ("ollama", "ollama-2"));
    let la: Vec<String> = eng
        .list_models_info(&ia, false)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.id)
        .collect();
    let lb: Vec<String> = eng
        .list_models_info(&ib, false)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(la, vec!["a-only:7b"]);
    assert_eq!(lb, vec!["b-only:7b"]);
    // Model info for a model of the other host is not borrowed from it.
    let info = eng.model_info(&ia, "b-only:7b").await.unwrap();
    assert_eq!(info.context_source.as_deref(), Some("default"));
    assert_eq!(a.hits("/api/show") + b.hits("/api/show"), 2);
}

#[tokio::test]
async fn unauthorized_means_needs_key() {
    setup();
    let srv = serve(
        |r: &Req| match (r.path.as_str(), r.header("authorization")) {
            ("/v1/models", Some("Bearer good")) => Resp::json(models(&["m"])),
            ("/v1/models", _) => Resp::status(401, r#"{"error":"unauthorized"}"#),
            ("/", _) => Resp::Text(200, "Ollama is running".into()),
            _ => Resp::not_found(),
        },
    )
    .await;
    let r = check("ollama", &srv, None).await;
    assert!(r.reachable && r.needs_key);
    assert_eq!(r.error.as_ref().unwrap().code, ErrorCode::NeedsKey);
    let r = check("ollama", &srv, Some("bad")).await;
    assert!(!r.needs_key);
    assert_eq!(r.error.as_ref().unwrap().code, ErrorCode::AuthFailed);
    let r = check("ollama", &srv, Some("good")).await;
    assert!(r.error.is_none() && r.model_count == Some(1), "{r:?}");
}

#[tokio::test]
async fn unreachable_and_lan_hints() {
    setup();
    let req = CheckRequest {
        server: "lmstudio".into(),
        location: Location::Local,
        host: "127.0.0.1:9".into(),
        api_key: None,
    };
    let r = prism_engine::provider::local::check_endpoint(&req).await;
    assert!(!r.reachable);
    assert_eq!(r.error.as_ref().unwrap().code, ErrorCode::ConnectionRefused);
    // LAN without a host is an input error, not a network one.
    let req = CheckRequest {
        server: "ollama".into(),
        location: Location::Lan,
        host: String::new(),
        api_key: None,
    };
    let r = prism_engine::provider::local::check_endpoint(&req).await;
    assert_eq!(r.error.as_ref().unwrap().code, ErrorCode::InvalidUrl);
    // Local with no host uses the default port.
    let req = CheckRequest {
        server: "ollama".into(),
        location: Location::Local,
        host: String::new(),
        api_key: None,
    };
    let r = prism_engine::provider::local::check_endpoint(&req).await;
    assert_eq!(r.base_url, "http://127.0.0.1:11434");
}

#[tokio::test]
async fn ollama_cloud_upsert() {
    setup();
    let (eng, _h) = engine();
    let req: UpsertRequest = serde_json::from_value(
        json!({"provider": {"preset": "ollama", "location": "cloud"}, "api_key": "k"}),
    )
    .unwrap();
    let r = eng.upsert_provider(req).unwrap();
    assert_eq!(r.provider.base_url, "https://ollama.com");
    assert_eq!(r.provider.name.as_deref(), Some("Ollama Cloud"));
    assert_eq!(
        r.provider.auth,
        Some(prism_engine::config::AuthType::Bearer)
    );
    assert_eq!(r.provider.request_base(), "https://ollama.com/v1");
    assert!(r
        .provider
        .key_url()
        .unwrap()
        .contains("ollama.com/settings/keys"));
}

/// A provider that isn't marked as self-hosted: the levels its list gives are
/// the ones requests use, and one it doesn't have becomes the nearest.
#[tokio::test]
async fn listed_levels_reach_the_request() {
    use prism_engine::protocol::Effort;
    setup();
    let srv = serve(|r: &Req| match r.path.as_str() {
        "/v1/models" => Resp::json(json!({"data": [{"id": "always-thinks", "reasoning": {"supported_efforts": ["low", "high", "max"], "mandatory": true}}]})),
        "/v1/chat/completions" => Resp::Sse(sse_text("好")),
        _ => Resp::not_found(),
    })
    .await;
    let home = tempfile::tempdir().unwrap();
    let cfg: Config = serde_json::from_value(json!({"providers": {"plain": {"kind": "openai_compat", "base_url": format!("http://127.0.0.1:{}/v1", srv.port)}}})).unwrap();
    let eng = Engine::with_home_and_keys(cfg, home.path().to_path_buf(), Arc::new(MemKeys::default()));
    eng.list_models_info("plain", false).await.unwrap();
    let caps = eng.model_info("plain", "always-thinks").await.unwrap().reasoning.unwrap();
    assert_eq!(caps.levels, [Effort::Low, Effort::High, Effort::Max]);
    for (chosen, sent) in [(Effort::Off, "low"), (Effort::Max, "max")] {
        let ask = prism_engine::note_ai::Ask { task: "improve".into(), text: "豆子".into(), effort: Some(chosen), ..Default::default() };
        eng.note_ai("plain", "always-thinks", &ask, |_, _| {}).await.unwrap();
        let log = srv.requests();
        assert_eq!(log.last().unwrap().json()["reasoning_effort"], sent);
    }
}

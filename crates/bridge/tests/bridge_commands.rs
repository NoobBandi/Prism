//! Bridge commands (docs/BRIDGE.md): legacy UI config shapes, the mock's
//! provider commands and the real bridge's error / event contract.

use std::sync::{Arc, Mutex};

use prism_bridge::mock::MockBridge;
use prism_bridge::{config_for_ui, merge_config_from_ui, EventSink, Handler};
use prism_config::{Config, ModelRef, ProviderConfig, ProviderKind};
use serde_json::{json, Value};

fn setup() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::env::set_var("PRISM_OFFLINE_CATALOG", "1");
        std::env::set_var("PRISM_NO_KEYRING", "1");
        let dir = std::env::temp_dir().join(format!("prism-bridge-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("PRISM_HOME", dir);
    });
}

fn sink() -> (EventSink, Arc<Mutex<Vec<Value>>>) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let l2 = log.clone();
    (Arc::new(move |v: Value| l2.lock().unwrap().push(v)), log)
}

fn two_providers() -> Config {
    let mut c = Config::default();
    for (id, m) in [("a", "m1"), ("b", "m2")] {
        c.providers.insert(
            id.into(),
            ProviderConfig {
                kind: ProviderKind::OpenaiCompat,
                base_url: "https://x.example".into(),
                enabled_models: vec![m.into()],
                ..Default::default()
            },
        );
    }
    c.default = Some(ModelRef {
        provider: "a".into(),
        model: "m1".into(),
    });
    c
}

#[test]
fn config_for_ui_has_v01_mirrors() {
    setup();
    let v = config_for_ui(&two_providers());
    assert_eq!(v["default"], json!({"provider": "a", "model": "m1"}));
    assert_eq!(v["default_provider"], "a");
    assert_eq!(v["default_model"], "m1");
    assert_eq!(v["providers"]["a"]["models"], json!(["m1"]));
    assert_eq!(v["providers"]["a"]["enabled_models"], json!(["m1"]));
    assert_eq!(v["has_key"]["a"], false);
    assert_eq!(v["key_source"]["a"], "none");
    assert_eq!(v["runs_locally"]["a"], false);
}

#[test]
fn config_for_ui_says_which_providers_run_locally() {
    setup();
    let mut c = two_providers();
    // A tailnet address (no self-hosted preset): local all the same.
    c.providers.get_mut("b").unwrap().base_url = "http://100.101.1.2:8000/v1".into();
    let v = config_for_ui(&c);
    assert_eq!((v["runs_locally"]["a"].clone(), v["runs_locally"]["b"].clone()), (json!(false), json!(true)));
    // The UI echoes it back: not saved.
    let back = merge_config_from_ui(&c, &json!({"config": v})).unwrap();
    assert_eq!(back, c);
}

#[test]
fn merge_accepts_v01_and_v02_edits() {
    setup();
    let cur = two_providers();
    // Echo unchanged: same config.
    let echo = config_for_ui(&cur);
    assert_eq!(
        merge_config_from_ui(&cur, &json!({"config": echo}))
            .unwrap()
            .default,
        cur.default
    );
    // v0.1 UI changes the legacy fields only.
    let mut legacy = config_for_ui(&cur);
    legacy["default_provider"] = json!("b");
    legacy["default_model"] = json!("m2");
    legacy["providers"]["b"]["models"] = json!(["m2", "m3"]);
    let next = merge_config_from_ui(&cur, &json!({"config": legacy})).unwrap();
    assert_eq!(
        next.default,
        Some(ModelRef {
            provider: "b".into(),
            model: "m2".into()
        })
    );
    assert_eq!(next.providers["b"].enabled_models, vec!["m2", "m3"]);
    // v0.1 UI picks a provider only: its first model, never the old provider's.
    let mut legacy = config_for_ui(&cur);
    legacy["default_provider"] = json!("b");
    legacy.as_object_mut().unwrap().remove("default_model");
    let next = merge_config_from_ui(&cur, &json!({"config": legacy})).unwrap();
    assert_eq!(
        next.default,
        Some(ModelRef {
            provider: "b".into(),
            model: "m2".into()
        })
    );
    // v0.2 UI changes `default` / `enabled_models` and echoes stale mirrors.
    let mut v2 = config_for_ui(&cur);
    v2["default"] = json!({"provider": "b", "model": "m2"});
    v2["providers"]["a"]["enabled_models"] = json!(["m1", "m9"]);
    let next = merge_config_from_ui(&cur, &json!({"config": v2})).unwrap();
    assert_eq!(next.default.unwrap().provider, "b");
    assert_eq!(next.providers["a"].enabled_models, vec!["m1", "m9"]);
    // Plain v0.2 shape without mirrors.
    let plain = serde_json::to_value(&cur).unwrap();
    assert_eq!(merge_config_from_ui(&cur, &plain).unwrap(), cur);
}

#[tokio::test]
async fn mock_provider_commands() {
    setup();
    let (sink, events) = sink();
    let m = MockBridge::new(sink);
    // Presets.
    let presets = m.call("provider_presets", json!({})).await.unwrap();
    let list = presets.as_array().unwrap();
    assert!(list
        .iter()
        .any(|p| p["id"] == "ollama" && p["configured"] == json!(["ollama", "ollama-2"])));
    assert!(list.iter().all(|p| p["hidden"] != true));
    // Config shapes.
    let cfg = m.call("get_config", json!({})).await.unwrap();
    assert_eq!(cfg["providers"]["ollama"]["location"], "lan");
    assert_eq!(cfg["providers"]["ollama-2"]["location"], "cloud");
    // check_endpoint: LAN Ollama ok, mismatch, unreachable LM Studio, cloud needs a key.
    let ok = m
        .call(
            "check_endpoint",
            json!({"server": "ollama", "location": "lan", "host": "192.168.1.20"}),
        )
        .await
        .unwrap();
    assert_eq!(
        (ok["reachable"].as_bool(), ok["server_guess"].as_str()),
        (Some(true), Some("ollama"))
    );
    assert_eq!(ok["base_url"], "http://192.168.1.20:11434");
    let mm = m
        .call(
            "check_endpoint",
            json!({"server": "ollama", "location": "lan", "host": "10.0.0.9"}),
        )
        .await
        .unwrap();
    assert_eq!(mm["server_mismatch"], true);
    let down = m
        .call(
            "check_endpoint",
            json!({"server": "lmstudio", "location": "local", "host": ""}),
        )
        .await
        .unwrap();
    assert_eq!(down["error"]["code"], "connection_refused");
    let cloud = m
        .call(
            "check_endpoint",
            json!({"server": "ollama", "location": "cloud"}),
        )
        .await
        .unwrap();
    assert_eq!(
        (
            cloud["needs_key"].as_bool(),
            cloud["error"]["code"].as_str()
        ),
        (Some(true), Some("needs_key"))
    );
    let bad = m
        .call(
            "check_endpoint",
            json!({"server": "ollama", "location": "lan", "host": ""}),
        )
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::from_str::<Value>(&bad).unwrap()["code"],
        "invalid_url"
    );
    // Models.
    let models = m
        .call("list_models", json!({"provider_id": "ollama"}))
        .await
        .unwrap();
    assert!(models
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["context_source"] == "loaded"));
    let err = m
        .call("list_models", json!({"provider_id": "lmstudio"}))
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::from_str::<Value>(&err).unwrap()["code"],
        "connection_refused"
    );
    let v = m
        .call("verify_provider", json!({"provider_id": "lmstudio"}))
        .await
        .unwrap();
    assert_eq!(
        (v["ok"].as_bool(), v["error"]["code"].as_str()),
        (Some(false), Some("connection_refused"))
    );
    let v = m
        .call(
            "verify_provider",
            json!({"provider_id": "ollama", "level": "full"}),
        )
        .await
        .unwrap();
    assert_eq!(v["badges"], json!(["connected", "chat", "tools"]));
    let s = m
        .call("sync_models", json!({"provider_id": "ollama"}))
        .await
        .unwrap();
    assert_eq!(s["total"], 4);
    assert_eq!(s["unchanged"].as_array().unwrap().len(), 2);
    // Upsert / delete emit config events with the provider id.
    let r = m
        .call(
            "upsert_provider",
            json!({"provider": {"preset": "vllm", "location": "lan", "host": "gpu-box"}}),
        )
        .await
        .unwrap();
    assert_eq!(r["id"], "vllm");
    assert_eq!(r["provider"]["base_url"], "http://gpu-box:8000");
    assert_eq!(r["provider"]["name"], "vLLM · gpu-box");
    let e = m
        .call(
            "upsert_provider",
            json!({"provider": {"preset": "custom-openai", "base_url": "ftp://x"}}),
        )
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::from_str::<Value>(&e).unwrap()["code"],
        "invalid_url"
    );
    let d = m
        .call("delete_provider", json!({"provider_id": "qwen"}))
        .await
        .unwrap();
    assert!(d["cleared"]
        .as_array()
        .unwrap()
        .contains(&json!("default_model")));
    let evs = events.lock().unwrap().clone();
    let cfg_evs: Vec<&Value> = evs
        .iter()
        .filter(|e| e["event"]["type"] == "config_changed")
        .collect();
    assert!(cfg_evs.iter().all(|e| e["thread_id"].is_null()));
    assert!(cfg_evs
        .iter()
        .any(|e| e["event"]["change"] == "upserted" && e["event"]["provider_id"] == "vllm"));
    assert!(cfg_evs
        .iter()
        .any(|e| e["event"]["change"] == "deleted" && e["event"]["provider_id"] == "qwen"));
    // resolve_url (shared with the real bridge).
    let u = m
        .call(
            "resolve_url",
            json!({"url": "api.example.com/v1/chat/completions", "kind": "openai_compat"}),
        )
        .await
        .unwrap();
    assert_eq!(u["base_url"], "https://api.example.com");
    assert_eq!(u["chat_url"], "https://api.example.com/v1/chat/completions");
    let u = m.call("resolve_url", json!({"url": "https://{resource}.openai.azure.com/openai/v1", "preset": "azure-openai", "vars": {"resource": "r1"}})).await.unwrap();
    assert_eq!(
        u["chat_url"],
        "https://r1.openai.azure.com/openai/v1/chat/completions"
    );
}

#[cfg(feature = "engine")]
#[tokio::test]
async fn real_bridge_errors_and_events() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let (sink, events) = sink();
    let engine = prism_engine::Engine::with_home(Config::default(), home.path().to_path_buf());
    let b = prism_bridge::Bridge::new(engine, sink);
    let r = b
        .call(
            "upsert_provider",
            json!({"provider": {"preset": "openai"}, "api_key": "sk-test"}),
        )
        .await
        .unwrap();
    assert_eq!(r["id"], "openai");
    assert!(
        r["provider"].get("api_key").is_none(),
        "keys never go to the UI"
    );
    assert_eq!(r["key_source"], "config");
    let cfg = b.call("get_config", json!({})).await.unwrap();
    assert!(!cfg.to_string().contains("sk-test"));
    assert_eq!(cfg["has_key"]["openai"], true);
    let e = b
        .call(
            "upsert_provider",
            json!({"provider": {"preset": "custom-openai", "base_url": ""}}),
        )
        .await
        .unwrap_err();
    let info: Value = serde_json::from_str(&e).expect("structured error");
    assert_eq!(info["code"], "invalid_url");
    assert!(info["message"].as_str().unwrap().len() > 3);
    b.call(
        "set_default_model",
        json!({"provider": "openai", "model": "gpt-5"}),
    )
    .await
    .unwrap();
    let e = b
        .call(
            "set_default_model",
            json!({"provider": "nope", "model": "x"}),
        )
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::from_str::<Value>(&e).unwrap()["code"],
        "unknown_provider"
    );
    let saved = b
        .call(
            "save_config",
            json!({"config": b.call("get_config", json!({})).await.unwrap()}),
        )
        .await
        .unwrap();
    assert!(saved["warnings"].is_array());
    let d = b
        .call("delete_provider", json!({"provider_id": "openai"}))
        .await
        .unwrap();
    assert!(d["cleared"]
        .as_array()
        .unwrap()
        .contains(&json!("default_model")));
    let v = b
        .call("verify_provider", json!({"provider_id": "openai"}))
        .await
        .unwrap();
    assert_eq!(v["error"]["code"], "unknown_provider");
    let img = b
        .call(
            "image_generate",
            json!({"provider": "none", "model": "x", "prompt": "p"}),
        )
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::from_str::<Value>(&img).unwrap()["code"],
        "unknown_provider"
    );
    let evs = events.lock().unwrap().clone();
    let changes: Vec<&str> = evs
        .iter()
        .filter_map(|e| e["event"]["change"].as_str())
        .collect();
    assert!(changes.starts_with(&["upserted", "default"]), "{changes:?}");
    assert!(changes.contains(&"deleted"));
}

/// Settings › SSH Hosts on the real bridge: save (with validation and a fresh
/// id), list, a whole-config save from an older UI keeps the hosts, delete.
/// No connection is made.
#[tokio::test]
async fn ssh_host_commands_on_the_real_bridge() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let (sink, log) = sink();
    let engine = prism_engine::Engine::with_home(Config::default(), home.path().to_path_buf());
    let b = prism_bridge::Bridge::new(engine, sink);
    let bad = b.call("save_ssh_host", json!({ "host": { "hostname": "-oProxyCommand=touch /tmp/x" } })).await.unwrap_err();
    let e: Value = serde_json::from_str(&bad).unwrap();
    assert_eq!(e["field"], "hostname");
    let r = b.call("save_ssh_host", json!({ "host": { "label": "Staging Web", "alias": "staging", "default_dir": "/srv/app" } })).await.unwrap();
    assert_eq!(r["id"], "staging-web");
    assert_eq!(r["host"]["access"], "ask", "new hosts ask");
    let list = b.call("ssh_hosts", json!({})).await.unwrap();
    assert_eq!(list[0]["id"], "staging-web");
    assert_eq!(list[0]["status"]["state"], "idle");
    assert_eq!(list[0]["used_by"], 0);
    assert!(log.lock().unwrap().iter().any(|v| v["event"]["type"] == "config_changed"));
    // A UI that loaded the config before the host existed saves it whole.
    let stale = config_for_ui(&Config::default());
    b.call("save_config", stale).await.unwrap();
    let cfg = b.call("get_config", json!({})).await.unwrap();
    assert!(cfg["ssh_hosts"]["staging-web"].is_object(), "{cfg}");
    let text = std::fs::read_to_string(home.path().join("config.toml")).unwrap();
    assert!(text.contains("[ssh_hosts.staging-web]"), "{text}");
    // Settings for every host.
    b.call("save_ssh_settings", json!({ "ssh": { "idle_close_mins": 5, "audit": false } })).await.unwrap();
    assert_eq!(b.call("get_config", json!({})).await.unwrap()["ssh"]["idle_close_mins"], 5);
    assert_eq!(b.call("ssh_audit", json!({})).await.unwrap(), json!([]));
    assert_eq!(b.call("ssh_prompt_answer", json!({ "request_id": "gone", "answer": "x" })).await.unwrap(), json!(false));
    b.call("delete_ssh_host", json!({ "id": "staging-web" })).await.unwrap();
    assert_eq!(b.call("ssh_hosts", json!({})).await.unwrap(), json!([]));
}

/// The mock's fake hosts: the sample hosts, a host-key prompt answered
/// through `ssh_prompt_answer`, the changed-key host, offline mode.
#[tokio::test]
async fn mock_hosts_connect_with_a_prompt() {
    setup();
    let (sink, log) = sink();
    let m = Arc::new(MockBridge::new(sink));
    let list = m.call("ssh_hosts", json!({})).await.unwrap();
    let ids: Vec<&str> = list.as_array().unwrap().iter().map(|h| h["id"].as_str().unwrap()).collect();
    assert!(ids.contains(&"staging") && ids.contains(&"old-box"), "{ids:?}");
    let m2 = m.clone();
    let connect = tokio::spawn(async move { m2.call("ssh_connect", json!({ "id": "staging" })).await });
    let rid = loop {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let found = log.lock().unwrap().iter().find(|v| v["event"]["type"] == "ssh_prompt").map(|v| v["event"]["request_id"].as_str().unwrap().to_string());
        if let Some(r) = found {
            break r;
        }
    };
    assert_eq!(m.call("ssh_prompt_answer", json!({ "request_id": rid, "answer": "yes" })).await.unwrap(), json!(true));
    let st = connect.await.unwrap().unwrap();
    assert_eq!(st["state"], "connected");
    let old = m.call("ssh_test", json!({ "id": "old-box" })).await.unwrap();
    assert_eq!(old["error"]["code"], "host_key_changed");
}

/// ⌘K content search, pins and their clean-up on the real bridge: the
/// search reads the saved thread files (and again after one changes).
#[tokio::test]
async fn search_and_pins_on_the_real_bridge() {
    setup();
    let home = tempfile::tempdir().unwrap();
    let (sink, _events) = sink();
    let engine = prism_engine::Engine::with_home(Config::default(), home.path().to_path_buf());
    let store = prism_engine::store::ThreadStore::new(home.path());
    let mut rec = prism_engine::agent::new_record("s1".into(), home.path(), "p".into(), "m".into(), Default::default(), Default::default(), Default::default());
    rec.title = "部署".into();
    rec.messages = vec![prism_protocol::Message::user_text("怎麼設定 Tailscale？"), prism_protocol::Message::assistant_text("先在兩台機器上登入 Tailscale，再用 100.x 的位址連線。")];
    store.save(&rec).unwrap();
    let b = prism_bridge::Bridge::new(engine, sink);

    let hits = b.call("search_threads", json!({ "query": "tailscale" })).await.unwrap();
    let hits = hits.as_array().unwrap();
    assert_eq!(hits.len(), 2, "{hits:?}");
    assert_eq!(hits[0]["thread_id"], "s1");
    assert_eq!(hits[0]["role"], "user");
    assert_eq!(hits[1]["message_index"], 1);
    let snip: Vec<char> = hits[0]["snippet"].as_str().unwrap().chars().collect();
    let (at, len) = (hits[0]["mark_start"].as_u64().unwrap() as usize, hits[0]["mark_len"].as_u64().unwrap() as usize);
    assert_eq!(snip[at..at + len].iter().collect::<String>(), "Tailscale");
    // A changed file is read again.
    rec.messages.push(prism_protocol::Message::user_text("還有 vLLM 的連接埠"));
    store.save(&rec).unwrap();
    let hits = b.call("search_threads", json!({ "query": "vllm", "limit": 5 })).await.unwrap();
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert_eq!(b.call("search_threads", json!({ "query": "  " })).await.unwrap(), json!([]));
    assert!(b.call("search_threads", json!({})).await.is_err());

    // Pins: newest first, kept on disk, invalid ids refused, unpinned on delete.
    assert_eq!(b.call("list_pins", json!({})).await.unwrap(), json!([]));
    b.call("set_pinned", json!({ "thread_id": "x1", "pinned": true })).await.unwrap();
    let l = b.call("set_pinned", json!({ "thread_id": "s1", "pinned": true })).await.unwrap();
    assert_eq!(l, json!(["s1", "x1"]));
    assert!(prism_config::prism_home().join("pins.json").exists());
    assert!(b.call("set_pinned", json!({ "thread_id": "../etc", "pinned": true })).await.is_err());
    assert_eq!(b.call("set_pinned", json!({ "thread_id": "x1", "pinned": false })).await.unwrap(), json!(["s1"]));
    b.call("delete_thread", json!({ "thread_id": "s1" })).await.unwrap();
    assert_eq!(b.call("list_pins", json!({})).await.unwrap(), json!([]));
    assert_eq!(b.call("search_threads", json!({ "query": "tailscale" })).await.unwrap(), json!([]), "a deleted conversation is gone from the index");
}

/// The mock answers again like the engine: the old answer is kept as a
/// version, the switcher swaps it back, search and pins work in memory.
#[tokio::test]
async fn mock_regenerate_search_and_pins() {
    setup();
    let (sink, events) = sink();
    let m = MockBridge::new(sink);
    let id = m.call("create_thread", json!({ "cwd": "/tmp" })).await.unwrap()["thread_id"].as_str().unwrap().to_string();
    let turns = |events: &Arc<Mutex<Vec<Value>>>| events.lock().unwrap().iter().filter(|e| e["event"]["type"] == "turn_complete").count();
    let wait = |n: usize| {
        let events = events.clone();
        async move {
            for _ in 0..400 {
                if turns(&events) >= n {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            panic!("no turn_complete #{n}");
        }
    };
    m.call("submit", json!({ "thread_id": id, "op": { "type": "user_message", "text": "用简体回答" } })).await.unwrap();
    wait(1).await;
    let rec = m.call("get_thread", json!({ "thread_id": id })).await.unwrap();
    let first = rec["messages"][1]["parts"][1]["text"].as_str().unwrap().to_string();
    assert!(first.contains("数据库"), "a Simplified Chinese answer: {first}");

    m.call("submit", json!({ "thread_id": id, "op": { "type": "regenerate", "original": "用简体回答", "adjust": "concise" } })).await.unwrap();
    wait(2).await;
    let rec = m.call("get_thread", json!({ "thread_id": id })).await.unwrap();
    assert_eq!(rec["messages"].as_array().unwrap().len(), 2, "no extra user message");
    assert_eq!(rec["replies"][0]["current"], json!({ "n": 2, "adjust": "concise", "created_at": rec["replies"][0]["current"]["created_at"] }));
    assert_eq!(rec["replies"][0]["others"][0]["n"], 1);
    assert_ne!(rec["messages"][1]["parts"][1]["text"].as_str().unwrap(), first);

    m.call("submit", json!({ "thread_id": id, "op": { "type": "select_reply", "original": "用简体回答", "version": 1 } })).await.unwrap();
    let rec = m.call("get_thread", json!({ "thread_id": id })).await.unwrap();
    assert_eq!(rec["messages"][1]["parts"][1]["text"].as_str().unwrap(), first);
    assert!(m.call("submit", json!({ "thread_id": id, "op": { "type": "select_reply", "original": "x", "version": 7 } })).await.is_err());

    m.call("submit", json!({ "thread_id": id, "op": { "type": "save_user_message", "from_end": 0, "original": "用简体回答", "text": "用簡體回答" } })).await.unwrap();
    let rec = m.call("get_thread", json!({ "thread_id": id })).await.unwrap();
    assert_eq!(rec["messages"][0]["parts"][0]["text"], "用簡體回答");
    assert_eq!(rec["messages"].as_array().unwrap().len(), 2);

    let hits = m.call("search_threads", json!({ "query": "数据库" })).await.unwrap();
    assert_eq!(hits[0]["thread_id"], json!(id));
    assert_eq!(hits[0]["message_index"], 1);
    assert_eq!(m.call("set_pinned", json!({ "thread_id": id, "pinned": true })).await.unwrap(), json!([id]));
    m.call("delete_thread", json!({ "thread_id": id })).await.unwrap();
    assert_eq!(m.call("list_pins", json!({})).await.unwrap(), json!([]));
}

/// Settings loaded before a server was added must not remove it when they are
/// saved; and the page never gets a token.
#[test]
fn saving_settings_keeps_mcp_servers_and_hides_tokens() {
    setup();
    let mut cur = two_providers();
    let stale = config_for_ui(&cur);
    let server = prism_config::McpServerConfig { url: Some("https://x/mcp".into()), bearer_token: Some("t0k-plain".into()), enabled: true, ..Default::default() };
    cur.mcp_servers.insert("web".into(), server);
    cur.skills.disabled.push("pdf".into());
    let next = merge_config_from_ui(&cur, &json!({"config": stale})).unwrap();
    assert_eq!((&next.mcp_servers, &next.skills), (&cur.mcp_servers, &cur.skills));

    let v = config_for_ui(&cur);
    assert!(!v.to_string().contains("t0k-plain"));
    assert_eq!(v["mcp_servers"]["web"]["has_token"], true);
    assert_eq!(merge_config_from_ui(&cur, &json!({"config": v})).unwrap(), cur);
}

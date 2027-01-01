//! Prism front-end bridge.
//!
//! The UI talks to the engine through **one call function and one event
//! channel** (see `docs/BRIDGE.md`). This crate holds all of that logic so the
//! Tauri app and the dev WebSocket server are thin wrappers:
//!
//! - [`Bridge`] wraps a real [`prism_engine::Engine`].
//! - [`mock::MockBridge`] simulates an engine with scripted events (UI development
//!   without a model / API key).
//!
//! Both implement [`Handler`]; events are pushed into an [`EventSink`] as
//! `{ "thread_id": "...", "event": <prism_protocol::Event> }`.

// `as_chunks` needs Rust 1.88; `chunks_exact` stays for the 1.80 MSRV.
#![allow(clippy::chunks_exact_to_as_chunks)]

pub mod dictation;
pub mod docs;
pub mod documents;
pub mod files;
pub mod hosts;
pub mod logging;
#[cfg(feature = "engine")]
pub mod media;
pub mod mock;
pub mod mock_hosts;
pub mod note_ai;
pub mod preview;
pub mod scratch;
pub mod skill_files;

#[cfg(feature = "engine")]
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
#[cfg(feature = "engine")]
use std::sync::Mutex;

use async_trait::async_trait;
use prism_config::Config;
/// Prism's folder (`$PRISM_HOME` or `~/.prism`), for the desktop shell.
pub use prism_config::prism_home;
#[cfg(feature = "engine")]
use prism_engine::{Engine, ThreadHandle, ThreadOptions};
use prism_protocol::Event;
#[cfg(feature = "engine")]
use prism_protocol::{Op, Submission};
use serde_json::{json, Value};
#[cfg(feature = "engine")]
use tokio::sync::mpsc;

/// Receives every event payload (`{thread_id, event}`) produced by any thread.
pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;

/// Common interface of the real and the mock bridge.
#[async_trait]
pub trait Handler: Send + Sync {
    async fn call(&self, cmd: &str, args: Value) -> Result<Value, String>;
    /// The app is quitting: stop child processes (MCP servers).
    async fn shutdown(&self) {}
}

/// Askpass helper mode: when ssh started this process as `SSH_ASKPASS`,
/// answer it and return the exit code. Call first thing in `main`.
pub fn askpass_helper() -> Option<i32> {
    #[cfg(feature = "engine")]
    {
        prism_engine::ssh::askpass::helper_if_requested()
    }
    #[cfg(not(feature = "engine"))]
    {
        None
    }
}

/// Wrap an event in the bridge payload shape.
pub fn event_payload(thread_id: &str, event: &Event) -> Value {
    json!({ "thread_id": thread_id, "event": event })
}

#[cfg(feature = "engine")]
fn err<E: std::fmt::Display>(e: E) -> String {
    format!("{e:#}")
}

#[cfg(feature = "engine")]
/// The strings of a JSON array argument.
fn strings_arg(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// File work on a thread of its own.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?.map_err(err)
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string argument '{key}'"))
}

/// Config as sent to the UI (shared by real + mock):
/// - plaintext keys removed; `has_key: {id: bool}` and
///   `key_source: {id: "env"|"keyring"|"config"|"none"}` added;
/// - `runs_locally: {id: bool}`: served from this computer, the LAN or a
///   tailnet (Keep working bounds its runs by time only), the engine's test;
/// - v0.1 mirrors for older UI code: top-level `default_provider` /
///   `default_model` (from `default`) and per-provider `models` (= `enabled_models`).
pub fn config_for_ui(config: &Config) -> Value {
    config_for_ui_with(config, &prism_config::OsKeyring)
}

/// Answer of the `ping` command: whether the bridge is the mock, and the app
/// version (the About panel shows it without a second round-trip).
fn ping_payload(mock: bool) -> Value {
    json!({ "mock": mock, "app_version": env!("CARGO_PKG_VERSION") })
}

/// [`config_for_ui`] with an explicit key store.
pub fn config_for_ui_with(config: &Config, keys: &dyn prism_config::KeyStore) -> Value {
    let mut has_key = serde_json::Map::new();
    let mut key_source = serde_json::Map::new();
    let mut runs_locally = serde_json::Map::new();
    for (id, p) in &config.providers {
        let src = config.key_source_with(id, keys);
        has_key.insert(id.clone(), Value::Bool(src != "none"));
        key_source.insert(id.clone(), Value::String(src.into()));
        runs_locally.insert(id.clone(), Value::Bool(p.runs_locally()));
    }
    let mut v = serde_json::to_value(config).unwrap_or(Value::Null);
    if let Some(providers) = v.get_mut("providers").and_then(Value::as_object_mut) {
        for p in providers.values_mut() {
            if let Some(obj) = p.as_object_mut() {
                obj.remove("api_key");
                let enabled = obj
                    .get("enabled_models")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                obj.insert("models".into(), enabled);
            }
        }
    }
    if let Some(servers) = v.get_mut("mcp_servers").and_then(Value::as_object_mut) {
        for s in servers.values_mut() {
            hide_token(s);
        }
    }
    if let Some(obj) = v.as_object_mut() {
        obj.insert("has_key".into(), Value::Object(has_key));
        obj.insert("key_source".into(), Value::Object(key_source));
        obj.insert("runs_locally".into(), Value::Object(runs_locally));
        if let Some(d) = &config.default {
            obj.insert("default_provider".into(), Value::String(d.provider.clone()));
            obj.insert("default_model".into(), Value::String(d.model.clone()));
        }
    }
    v
}

fn mcp_found() -> Vec<prism_config::mcp_import::FoundServer> {
    let Some(home) = dirs::home_dir() else { return Vec::new() };
    prism_config::mcp_import::other_apps(&home, dirs::config_dir().as_deref())
}

/// An MCP server's config as the UI gets it: `has_token` in place of the token.
pub(crate) fn hide_token(server: &mut Value) {
    if let Some(o) = server.as_object_mut() {
        let plain = o.remove("bearer_token").is_some();
        let saved = o.remove("token_saved").is_some_and(|v| v == true);
        o.insert("has_token".into(), Value::Bool(plain || saved));
    }
}

/// Parse a config sent by the UI, keeping existing plaintext keys when blank.
///
/// Accepts both shapes: v0.2 (`default`, `enabled_models`) and v0.1
/// (`default_provider`/`default_model`, `models`). When the UI echoes both,
/// the one that differs from the current config wins (a v0.1 UI edits only the
/// legacy field; a v0.2 UI only the new one).
pub fn merge_config_from_ui(current: &Config, args: &Value) -> Result<Config, String> {
    let mut raw = args.get("config").cloned().unwrap_or_else(|| args.clone());
    let obj = raw
        .as_object_mut()
        .ok_or("invalid config: expected an object")?;
    obj.remove("has_key");
    obj.remove("key_source");
    obj.remove("runs_locally");
    // Default model.
    let legacy_p = obj
        .remove("default_provider")
        .and_then(|v| v.as_str().map(str::to_string))
        .filter(|s| !s.is_empty());
    let legacy_m = obj
        .remove("default_model")
        .and_then(|v| v.as_str().map(str::to_string))
        .filter(|s| !s.is_empty());
    let cur = current.default.as_ref();
    let legacy_changed = (legacy_p.is_some()
        && legacy_p.as_deref() != cur.map(|d| d.provider.as_str()))
        || (legacy_m.is_some() && legacy_m.as_deref() != cur.map(|d| d.model.as_str()));
    let new_given = obj.get("default").is_some_and(|d| !d.is_null());
    let new_changed = obj
        .get("default")
        .map(|d| {
            serde_json::from_value::<Option<prism_config::ModelRef>>(d.clone())
                .ok()
                .flatten()
                .as_ref()
                != cur
        })
        .unwrap_or(false);
    if legacy_changed && !new_changed {
        let provider = legacy_p.or_else(|| cur.map(|d| d.provider.clone()));
        if let Some(provider) = provider {
            let model = legacy_m
                .or_else(|| {
                    cur.filter(|d| d.provider == provider)
                        .map(|d| d.model.clone())
                })
                .or_else(|| {
                    obj.get("providers")
                        .and_then(|p| p.get(&provider))
                        .and_then(|p| p.get("models").or_else(|| p.get("enabled_models")))
                        .and_then(|m| m.get(0))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
            if let Some(model) = model {
                obj.insert(
                    "default".into(),
                    json!({"provider": provider, "model": model}),
                );
            }
        }
    } else if !new_given && !legacy_changed && cur.is_some() && !obj.contains_key("default") {
        // Field simply absent: keep the current default.
        obj.insert(
            "default".into(),
            serde_json::to_value(cur).unwrap_or(Value::Null),
        );
    }
    // Enabled models.
    if let Some(providers) = obj.get_mut("providers").and_then(Value::as_object_mut) {
        for (id, p) in providers.iter_mut() {
            let Some(po) = p.as_object_mut() else {
                continue;
            };
            if let Some(legacy) = po.remove("models") {
                let cur_models = current
                    .providers
                    .get(id)
                    .map(|c| serde_json::to_value(&c.enabled_models).unwrap_or_default());
                let new_changed = po
                    .get("enabled_models")
                    .is_some_and(|m| Some(m) != cur_models.as_ref());
                if !po.contains_key("enabled_models")
                    || (Some(&legacy) != cur_models.as_ref() && !new_changed)
                {
                    po.insert("enabled_models".into(), legacy);
                }
            }
        }
    }
    let mut next: Config =
        serde_json::from_value(raw).map_err(|e| format!("invalid config: {e}"))?;
    // SSH hosts and `[ssh]` change only through their own commands
    // (Settings › SSH Hosts): a config the UI loaded earlier can't drop a host.
    // The same goes for MCP servers and which skills are off.
    next.mcp_servers = current.mcp_servers.clone();
    next.skills = current.skills.clone();
    next.ssh = current.ssh.clone();
    next.ssh_hosts = current.ssh_hosts.clone();
    for (id, p) in next.providers.iter_mut() {
        let blank = p.api_key.as_deref().map(str::is_empty).unwrap_or(true);
        if blank {
            p.api_key = current
                .providers
                .get(id)
                .and_then(|old| old.api_key.clone());
        }
    }
    Ok(next)
}

/// Payload of a config event (`thread_id: null`). `change`: `upserted` |
/// `deleted` | `key` | `saved` | `default`.
pub fn config_event(change: &str, provider_id: Option<&str>, generation: Option<u64>) -> Value {
    json!({
        "thread_id": Value::Null,
        "event": {"type": "config_changed", "change": change, "provider_id": provider_id, "generation": generation},
    })
}

/// Structured error string (`JSON.parse`-able `ProviderErrorInfo`).
pub fn info_err(info: prism_protocol::ProviderErrorInfo) -> String {
    info.to_json_string()
}

/// `resolve_url`: normalise a base URL and show the request URLs (pure; shared by real + mock).
///
/// Args: `{url, kind?, preset?, variant?, server?, location?, vars?}`.
pub fn resolve_url_call(args: &Value) -> Result<Value, String> {
    use prism_protocol::{ErrorCode, ProviderErrorInfo};
    let url = args.get("url").and_then(Value::as_str).unwrap_or("");
    let mut pc = prism_config::ProviderConfig::default();
    let s = |k: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    pc.preset = s("preset");
    if let Some(p) = pc.preset.as_deref().and_then(prism_config::presets::find) {
        pc.kind = p.kind;
        pc.server = p.server.clone();
        if let Some(v) = s("variant").and_then(|v| p.variants.iter().find(|x| x.id == v).cloned()) {
            if let Some(k) = v.kind {
                pc.kind = k;
            }
        }
    }
    if let Some(k) = args.get("kind").filter(|k| !k.is_null()) {
        pc.kind = serde_json::from_value(k.clone()).map_err(|e| {
            info_err(
                ProviderErrorInfo::new(ErrorCode::InvalidConfig)
                    .with_detail(e.to_string())
                    .with_field("kind"),
            )
        })?;
    }
    if let Some(sv) = s("server") {
        pc.server = Some(sv);
    }
    if let Some(l) = args.get("location").filter(|l| !l.is_null()) {
        pc.location = serde_json::from_value(l.clone()).ok();
    }
    let mut url = url.to_string();
    if url.contains('{') {
        let vars: std::collections::BTreeMap<String, String> = args
            .get("vars")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        url = prism_config::endpoint::fill_template(&url, &vars).map_err(|var| {
            info_err(
                ProviderErrorInfo::new(ErrorCode::InvalidConfig)
                    .with_message(format!("Fill in '{var}' for the URL."))
                    .with_field(format!("vars.{var}")),
            )
        })?;
    }
    let spec = prism_config::endpoint::EndpointSpec::for_provider(&pc);
    let r = prism_config::endpoint::resolve(&url, spec).map_err(info_err)?;
    serde_json::to_value(r).map_err(|e| e.to_string())
}

/// Small persisted UI state (last used folder) in `$PRISM_HOME/app-state.json`.
fn app_state_path() -> PathBuf {
    prism_config::prism_home().join("app-state.json")
}

pub fn load_last_cwd() -> Option<String> {
    let s = std::fs::read_to_string(app_state_path()).ok()?;
    let v: Value = serde_json::from_str(&s).ok()?;
    let cwd = v.get("last_cwd")?.as_str()?.to_string();
    std::path::Path::new(&cwd).is_dir().then_some(cwd)
}

pub fn store_last_cwd(cwd: &str) {
    write_app_state(json!({ "last_cwd": cwd }));
}

/// The last new conversation had no folder: start the next one that way too
/// (the last real folder is kept for when one is picked again).
pub fn store_no_folder() {
    let last = load_last_cwd();
    write_app_state(json!({ "last_cwd": last, "no_folder": true }));
}

/// Whether the last new conversation had no folder.
pub fn last_no_folder() -> bool {
    std::fs::read_to_string(app_state_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("no_folder").and_then(Value::as_bool))
        .unwrap_or(false)
}

fn write_app_state(v: Value) {
    let path = app_state_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, v.to_string());
}

/// Pinned conversations (the sidebar's 「釘選」), most recently pinned first.
/// Kept apart from the thread files (a running conversation rewrites its own
/// file), in `$PRISM_HOME/pins.json`: `{"pinned": ["<thread id>", …]}`.
#[cfg(feature = "engine")]
fn pins_path() -> PathBuf {
    prism_config::prism_home().join("pins.json")
}

#[cfg(feature = "engine")]
pub fn load_pins() -> Vec<String> {
    std::fs::read_to_string(pins_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| serde_json::from_value::<Vec<String>>(v.get("pinned")?.clone()).ok())
        .unwrap_or_default()
}

#[cfg(feature = "engine")]
fn store_pins(ids: &[String]) -> Result<(), String> {
    let path = pins_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(&json!({ "pinned": ids })).map_err(err)?).map_err(err)?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        err(e)
    })
}

/// Pin `id` (to the top) or unpin it in `list`. Thread ids only.
pub fn set_pin(list: &mut Vec<String>, id: &str, on: bool) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("invalid thread id '{id}'"));
    }
    list.retain(|x| x != id);
    if on {
        list.insert(0, id.to_string());
    }
    Ok(())
}

/// `set_pinned { thread_id, pinned }` on the stored list; the list afterwards.
#[cfg(feature = "engine")]
fn pin_call(args: &Value) -> Result<Value, String> {
    let id = str_arg(args, "thread_id")?;
    let on = args.get("pinned").and_then(Value::as_bool).unwrap_or(true);
    let mut list = load_pins();
    set_pin(&mut list, id, on)?;
    store_pins(&list)?;
    Ok(json!(list))
}

/// Unpin a deleted conversation (nothing when it wasn't pinned).
#[cfg(feature = "engine")]
fn unpin_deleted(id: &str) {
    let mut list = load_pins();
    if list.iter().any(|x| x == id) {
        list.retain(|x| x != id);
        let _ = store_pins(&list);
    }
}

/// `search_threads { query, limit? }`: how many hits at most (default 40, at most 100).
pub fn search_limit(args: &Value) -> usize {
    args.get("limit").and_then(Value::as_u64).map(|n| n.clamp(1, 100) as usize).unwrap_or(40)
}

/// `create_thread` args: `scratch: true` gives the conversation its own
/// scratch folder instead of `cwd`. Returns the folder to use, if any.
/// `remember`: start the next conversation without a folder too.
pub fn take_scratch(args: &mut Value, remember: bool) -> Result<Option<String>, String> {
    let wants = args
        .as_object_mut()
        .and_then(|o| o.remove("scratch"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !wants {
        return Ok(None);
    }
    let dir = scratch::create()?.to_string_lossy().into_owned();
    if remember {
        store_no_folder();
    }
    if let Some(o) = args.as_object_mut() {
        o.insert("cwd".into(), Value::String(dir.clone()));
    }
    Ok(Some(dir))
}

/// `app_paths`: Prism's folders, and whether new conversations start without one.
pub fn app_paths() -> Value {
    let mut v = scratch::paths();
    v["no_folder"] = Value::Bool(last_no_folder());
    v
}

/// `sandbox_status`: whether agent commands can be sandboxed on this system
/// (`{ available, backend, platform }`). Shared by the real bridge and the mock.
pub fn sandbox_status() -> Value {
    #[cfg(feature = "engine")]
    {
        prism_engine::sandbox::status()
    }
    #[cfg(not(feature = "engine"))]
    {
        json!({ "available": false, "backend": null, "platform": std::env::consts::OS })
    }
}

/// `persistent_settings`: the `[persistent]` config and what this platform can do.
pub fn persistent_settings(config: &Config, mock: bool) -> Value {
    let os = std::env::consts::OS;
    json!({
        "config": config.persistent,
        "platform": {
            "os": os,
            "mock": mock,
            "sandbox": sandbox_status().get("available").cloned().unwrap_or(Value::Bool(false)),
            "tray": true,
            "notifications": true,
            "autostart": matches!(os, "macos" | "linux" | "windows"),
            "keep_awake": os == "macos",
        },
    })
}

/// `list_projects` / `save_project` / `delete_project` (shared by real + mock).
pub fn projects_call(cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    use prism_config::projects::{load_projects, save_projects, Project};
    let res = match cmd {
        "list_projects" => serde_json::to_value(load_projects()).map_err(|e| e.to_string()),
        "save_project" => (|| {
            let raw = args.get("project").cloned().unwrap_or_else(|| args.clone());
            let mut p: Project =
                serde_json::from_value(raw).map_err(|e| format!("invalid project: {e}"))?;
            p.name = p.name.trim().to_string();
            p.cwd = p.cwd.trim().to_string();
            p.description = p.description.split_whitespace().collect::<Vec<_>>().join(" ");
            if p.name.is_empty() || p.cwd.is_empty() {
                return Err("project needs a name and a folder".to_string());
            }
            if !std::path::Path::new(&p.cwd).is_dir() {
                return Err(format!("folder does not exist: {}", p.cwd));
            }
            let mut list = load_projects();
            if list.iter().any(|x| {
                x.id != p.id
                    && prism_config::projects::project_for_cwd(std::slice::from_ref(x), &p.cwd)
                        .is_some()
            }) {
                return Err("another project already uses this folder".to_string());
            }
            if p.id.is_empty() {
                p.id = uuid::Uuid::new_v4().to_string();
            }
            if p.created_at.is_empty() {
                p.created_at = chrono::Utc::now().to_rfc3339();
            }
            match list.iter_mut().find(|x| x.id == p.id) {
                Some(slot) => *slot = p.clone(),
                None => list.push(p.clone()),
            }
            save_projects(&list).map_err(|e| e.to_string())?;
            serde_json::to_value(p).map_err(|e| e.to_string())
        })(),
        "delete_project" => (|| {
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .ok_or("missing 'id'")?;
            let mut list = load_projects();
            list.retain(|x| x.id != id);
            save_projects(&list).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        })(),
        _ => return None,
    };
    Some(res)
}

/// `list_groups` / `save_group` / `delete_group` / `group_plan` (shared by
/// real + mock; groups live in `$PRISM_HOME/groups.json`).
pub fn groups_call(cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    use prism_config::groups::{load_groups, normalize, save_groups, validate};
    let res = match cmd {
        "list_groups" => serde_json::to_value(load_groups()).map_err(|e| e.to_string()),
        "save_group" => (|| {
            let raw = args.get("group").cloned().unwrap_or_else(|| args.clone());
            let mut g: prism_protocol::Group = serde_json::from_value(raw).map_err(|e| format!("invalid group: {e}"))?;
            normalize(&mut g);
            validate(&g)?;
            let now = chrono::Utc::now().to_rfc3339();
            if g.id.is_empty() {
                g.id = uuid::Uuid::new_v4().to_string();
            }
            if g.created_at.is_empty() {
                g.created_at = now.clone();
            }
            g.updated_at = now;
            let mut list = load_groups();
            match list.iter_mut().find(|x| x.id == g.id) {
                Some(slot) => *slot = g.clone(),
                None => list.push(g.clone()),
            }
            save_groups(&list).map_err(|e| e.to_string())?;
            serde_json::to_value(g).map_err(|e| e.to_string())
        })(),
        "delete_group" => (|| {
            let id = args.get("id").and_then(Value::as_str).ok_or("missing 'id'")?;
            let mut list = load_groups();
            list.retain(|x| x.id != id);
            save_groups(&list).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        })(),
        // The shared plan of a group conversation: `{revision, text, updated_by}`.
        "group_plan" => (|| {
            let id = args.get("thread_id").and_then(Value::as_str).ok_or("missing 'thread_id'")?;
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                return Err("invalid thread id".to_string());
            }
            let dir = prism_config::prism_home().join("groups").join(id);
            let text = std::fs::read_to_string(dir.join("plan.md")).unwrap_or_default();
            let meta: Value = std::fs::read_to_string(dir.join("plan.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
            Ok(json!({ "revision": meta.get("revision").cloned().unwrap_or(json!(0)), "updated_by": meta.get("updated_by").cloned().unwrap_or(Value::Null), "text": text }))
        })(),
        _ => return None,
    };
    Some(res)
}

/// The group `create_group_thread` starts with (`group_id` from groups.json).
pub fn group_for_thread(args: &Value) -> Result<prism_protocol::Group, String> {
    let id = args.get("group_id").and_then(Value::as_str).ok_or("missing 'group_id'")?;
    prism_config::groups::load_groups().into_iter().find(|g| g.id == id).ok_or_else(|| "that group no longer exists".to_string())
}

pub fn default_cwd() -> String {
    load_last_cwd()
        .or_else(|| dirs::home_dir().map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_else(|| ".".into())
}

#[cfg(feature = "engine")]
type Threads = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Submission>>>>;

/// How many finished turns a conversation without a topic (greetings) is asked about.
#[cfg(feature = "engine")]
const TITLE_TRIES: u32 = 3;

/// Have the conversation's model name it, beside whatever comes next in it.
/// Nothing happens when that fails: the first message's line stays its title.
#[cfg(feature = "engine")]
async fn name_thread(engine: Engine, ops: mpsc::UnboundedSender<Submission>, thread_id: String) {
    if !engine.config().auto_title {
        return;
    }
    let asked = tokio::time::timeout(std::time::Duration::from_secs(90), engine.suggest_title(&thread_id)).await;
    match asked {
        Ok(Ok(Some((title, usage)))) => {
            let op = Op::SetTitle { title: title.unwrap_or_default(), by: prism_protocol::TitleBy::Model, usage: Some(usage) };
            let _ = ops.send(Submission { id: uuid::Uuid::new_v4().to_string(), op });
        }
        Ok(Ok(None)) => {}
        Ok(Err(e)) => tracing::debug!("no title for {thread_id}: {e:#}"),
        Err(_) => tracing::debug!("no title for {thread_id}: no answer in time"),
    }
}

/// The title in `rename_thread`'s args: one line, at most 120 characters.
pub fn title_arg(args: &Value) -> Result<String, String> {
    let title = str_arg(args, "title")?.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() {
        return Err("the title is empty".into());
    }
    Ok(title.chars().take(120).collect())
}

/// Register a running thread and spawn its event forwarder.
#[cfg(feature = "engine")]
fn attach_to(engine: &Engine, threads: &Threads, sink: &EventSink, handle: ThreadHandle) -> String {
    let ThreadHandle { id, ops, mut events } = handle;
    threads.lock().unwrap().insert(id.clone(), ops.clone());
    let sink = sink.clone();
    let threads = threads.clone();
    let tid = id.clone();
    let engine = engine.clone();
    tokio::spawn(async move {
        let mut title_tries = 0;
        while let Some(ev) = events.recv().await {
            let done = matches!(ev, Event::ShutdownComplete);
            sink(event_payload(&tid, &ev));
            if matches!(ev, Event::TurnComplete { reason: prism_protocol::TurnEndReason::Completed, .. }) && title_tries < TITLE_TRIES {
                title_tries += 1;
                tokio::spawn(name_thread(engine.clone(), ops.clone(), tid.clone()));
            }
            if done {
                break;
            }
        }
        // Only drop the entry if it still belongs to this run (a resume may have replaced it).
        let mut map = threads.lock().unwrap();
        if map.get(&tid).map(|s| s.same_channel(&ops)).unwrap_or(false) {
            map.remove(&tid);
        }
    });
    id
}

/// The conversation's op sender, starting it from disk when it isn't running.
#[cfg(feature = "engine")]
async fn running(engine: &Engine, threads: &Threads, sink: &EventSink, thread_id: &str) -> Result<mpsc::UnboundedSender<Submission>, String> {
    let live = threads.lock().unwrap().get(thread_id).filter(|s| !s.is_closed()).cloned();
    if let Some(s) = live {
        return Ok(s);
    }
    let handle = engine.resume_thread(thread_id).await.map_err(err)?;
    attach_to(engine, threads, sink, handle);
    threads.lock().unwrap().get(thread_id).filter(|s| !s.is_closed()).cloned().ok_or_else(|| "thread stopped".to_string())
}

/// Keep working: the scheduler's wakes reach conversations (started from disk
/// when needed, e.g. after a restart).
#[cfg(feature = "engine")]
struct Waker {
    engine: Engine,
    threads: Threads,
    sink: EventSink,
}

#[cfg(feature = "engine")]
impl prism_engine::persistent::WakeSink for Waker {
    fn send(&self, thread_id: &str, op: Op) {
        let (engine, threads, sink, id) = (self.engine.clone(), self.threads.clone(), self.sink.clone(), thread_id.to_string());
        tokio::spawn(async move {
            match running(&engine, &threads, &sink, &id).await {
                Ok(tx) => {
                    let _ = tx.send(Submission { id: uuid::Uuid::new_v4().to_string(), op });
                }
                Err(e) => tracing::warn!(thread = %id, "Keep working: could not wake the conversation: {e}"),
            }
        });
    }
}

/// Real bridge over [`Engine`].
/// One MCP server's sign-in: how to stop it, and what waits for the browser.
#[cfg(feature = "engine")]
type McpSignIn = (prism_engine::chatgpt::CancellationToken, Option<prism_engine::mcp::oauth::PendingSignIn>);

#[cfg(feature = "engine")]
pub struct Bridge {
    engine: Engine,
    threads: Threads,
    sink: EventSink,
    /// Keep working: the scheduler (None outside a tokio runtime).
    waker: Option<Arc<Waker>>,
    /// Sign in with ChatGPT waiting for the browser (start → wait / cancel).
    signin: Arc<Mutex<Option<prism_engine::chatgpt::PendingSignIn>>>,
    signin_cancel: Arc<Mutex<Option<prism_engine::chatgpt::CancellationToken>>>,
    /// Sign-ins to MCP servers in the browser, by server name.
    mcp_signins: Arc<Mutex<HashMap<String, McpSignIn>>>,
    /// Videos being made at a provider.
    videos: Arc<prism_engine::images::video::Videos>,
    dictation: dictation::Dictation,
    note_ai: note_ai::NoteAi,
}

/// The video jobs, asking with each provider's address and key of the moment
/// and telling the page about every change (`image_job`).
#[cfg(feature = "engine")]
fn video_jobs(engine: &Engine, sink: &EventSink) -> Arc<prism_engine::images::video::Videos> {
    use prism_engine::images::{host, video};
    use prism_protocol::{ErrorCode, ProviderErrorInfo};
    let (engine, sink) = (engine.clone(), sink.clone());
    // A test's stand-in for a provider needn't be waited for.
    let poll = std::env::var("PRISM_VIDEO_POLL_MS").ok().filter(|_| cfg!(debug_assertions)).and_then(|v| v.parse().ok());
    video::Videos::new(
        Arc::new(move |id| {
            let cfg = engine.config();
            let pc = cfg.provider(id).map_err(|e| anyhow::anyhow!(info_err(e.info())))?;
            let host = host::of(pc).ok_or_else(|| anyhow::anyhow!(info_err(ProviderErrorInfo::new(ErrorCode::Unsupported).with_provider(id))))?;
            let key = engine.resolve_api_key(id).filter(|k| !k.is_empty()).ok_or_else(|| anyhow::anyhow!(info_err(ProviderErrorInfo::new(ErrorCode::MissingKey).with_provider(id))))?;
            Ok(video::Access { host, key })
        }),
        Arc::new(move |session, generation| sink(json!({ "thread_id": Value::Null, "event": { "type": "image_job", "session_id": session, "generation": generation } }))),
        poll.map_or(video::POLL, std::time::Duration::from_millis),
    )
}

#[cfg(feature = "engine")]
impl Bridge {
    /// Asks every provider with a picture API for its models, side by side:
    /// `(provider, whether list prices are its own, models)`.
    async fn image_hosts<M, F: std::future::Future<Output = Vec<M>>>(&self, ask: impl Fn(prism_engine::images::host::Host, Vec<prism_protocol::ModelInfo>) -> F) -> Vec<(String, Option<bool>, Vec<M>)> {
        use prism_engine::images::host;
        let (cfg, ask) = (self.engine.config(), &ask);
        futures::future::join_all(cfg.providers.iter().filter_map(|(pid, pc)| Some((pid, host::of(pc)?))).map(|(pid, h)| async move {
            // OpenRouter lists its models to anyone; without a key they are no use.
            let listed = match h.api {
                host::Api::OpenRouter => self.engine.resolve_api_key(pid).filter(|k| !k.is_empty()).map(|_| vec![]),
                _ => self.engine.list_models(pid).await.ok(),
            };
            let priced = h.priced();
            let models = match listed { Some(l) => ask(h, l).await, None => vec![] };
            (pid.clone(), priced, models)
        }))
        .await
    }

    /// Load config from disk (`$PRISM_HOME/config.toml`) and create the engine.
    pub fn from_disk(sink: EventSink) -> anyhow::Result<Self> {
        let config = Config::load()?;
        Ok(Self::new(Engine::new(config), sink))
    }

    pub fn new(engine: Engine, sink: EventSink) -> Self {
        // MCP servers start in the background; Settings › MCP hears about
        // every change. (Needs the tokio runtime: Tauri and the dev server
        // build the bridge inside it.)
        if tokio::runtime::Handle::try_current().is_ok() {
            engine.start_mcp();
            let mut rx = engine.mcp_subscribe();
            let mcp_sink = sink.clone();
            tokio::spawn(async move {
                while rx.changed().await.is_ok() {
                    mcp_sink(json!({ "thread_id": Value::Null, "event": { "type": "mcp_changed" } }));
                }
            });
            // SSH hosts: connection state and login prompts (no conversation).
            let mut ssh = engine.ssh().subscribe();
            let ssh_sink = sink.clone();
            tokio::spawn(async move {
                loop {
                    match ssh.recv().await {
                        Ok(ev) => ssh_sink(json!({ "thread_id": Value::Null, "event": ev })),
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => break,
                    }
                }
            });
            // Group icons: drawn, or failed.
            let mut icons = engine.icons().subscribe();
            let icon_sink = sink.clone();
            tokio::spawn(async move {
                loop {
                    match icons.recv().await {
                        Ok(d) => icon_sink(json!({ "thread_id": Value::Null, "event": { "type": "group_icon", "session_id": d.session_id, "generation": d.generation } })),
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => break,
                    }
                }
            });
            // Background processes: every change goes to its conversation's UI.
            let mut jobs = engine.background().subscribe();
            let job_sink = sink.clone();
            tokio::spawn(async move {
                while let Ok((thread_id, job)) = jobs.recv().await {
                    job_sink(json!({ "thread_id": thread_id, "event": { "type": "background", "job": job } }));
                }
            });
        }
        let threads: Threads = Arc::new(Mutex::new(HashMap::new()));
        let mut waker = None;
        if tokio::runtime::Handle::try_current().is_ok() {
            // Keep working: the scheduler wakes resting runs (and resumes them after a restart).
            let w = Arc::new(Waker { engine: engine.clone(), threads: threads.clone(), sink: sink.clone() });
            engine.start_persistent(w.clone());
            waker = Some(w);
            // The tray, the Dock badge and the groups list hear every change.
            let hub = engine.persistent().clone();
            let mut changed = hub.subscribe();
            let summary_sink = sink.clone();
            tokio::spawn(async move {
                let mut last = Value::Null;
                loop {
                    let summary = hub.summary();
                    if summary != last {
                        summary_sink(json!({ "thread_id": Value::Null, "event": { "type": "persistent_summary", "summary": summary } }));
                        last = summary;
                    }
                    if changed.changed().await.is_err() {
                        break;
                    }
                }
            });
        }
        let videos = video_jobs(&engine, &sink);
        if tokio::runtime::Handle::try_current().is_ok() {
            videos.resume();
        }
        Self {
            engine,
            threads,
            sink,
            videos,
            dictation: Default::default(),
            note_ai: Default::default(),
            waker,
            signin: Arc::new(Mutex::new(None)),
            signin_cancel: Arc::new(Mutex::new(None)),
            mcp_signins: Arc::default(),
        }
    }

    /// Pause all (creates the STOP file) or resume all (removes it).
    fn persistent_all(&self, pause: bool) -> Result<Value, String> {
        use prism_engine::persistent::WakeSink;
        use prism_protocol::{PersistentAction, RunStatus};
        let hub = self.engine.persistent();
        hub.set_stopped(pause).map_err(err)?;
        let mut n = 0;
        for e in hub.entries() {
            let action = if pause && e.status.active() {
                PersistentAction::PauseAll
            } else if !pause && e.status == RunStatus::Paused && e.reason == "killed" {
                PersistentAction::ResumeAll
            } else {
                continue;
            };
            if let Some(w) = &self.waker {
                w.send(&e.thread_id, Op::Persistent { action });
                n += 1;
            }
        }
        Ok(json!({ "affected": n }))
    }

    /// Signing in to MCP servers: start → the browser → wait, or cancel.
    async fn mcp_sign_in_call(&self, cmd: &str, args: &Value) -> Result<Value, String> {
        use prism_engine::{chatgpt::CancellationToken, mcp::OAuthError};
        let fail = |e: OAuthError| json!({ "code": e.code(), "message": e.to_string() }).to_string();
        let name = str_arg(args, "name")?.trim().to_string();
        match cmd {
            "mcp_sign_in_start" => {
                let cancel = CancellationToken::new();
                if let Some((old, _)) = self.mcp_signins.lock().unwrap().insert(name.clone(), (cancel.clone(), None)) {
                    old.cancel();
                }
                let started = tokio::select! {
                    _ = cancel.cancelled() => Err(OAuthError::Cancelled),
                    r = self.engine.mcp_sign_in(&name) => r,
                };
                let mut all = self.mcp_signins.lock().unwrap();
                // Cancelled, or started again, while this one asked the server.
                if cancel.is_cancelled() {
                    return Err(fail(OAuthError::Cancelled));
                }
                match started {
                    Ok(pending) => {
                        let (url, code) = (pending.url.clone(), pending.code.clone());
                        all.insert(name, (cancel, Some(pending)));
                        Ok(json!({ "url": url, "code": code }))
                    }
                    Err(e) => {
                        all.remove(&name);
                        Err(fail(e))
                    }
                }
            }
            "mcp_sign_in_wait" => {
                let waiting = self.mcp_signins.lock().unwrap().get_mut(&name).and_then(|(c, p)| Some((c.clone(), p.take()?)));
                let (cancel, pending) = waiting.ok_or_else(|| fail(OAuthError::Cancelled))?;
                let done = pending.finish(cancel.clone()).await;
                if !cancel.is_cancelled() {
                    self.mcp_signins.lock().unwrap().remove(&name);
                }
                done.map_err(fail)?;
                self.engine.mcp_signed_in(&name)?;
                Ok(Value::Null)
            }
            "mcp_sign_in_cancel" => {
                if let Some((c, _)) = self.mcp_signins.lock().unwrap().remove(&name) {
                    c.cancel();
                }
                Ok(Value::Null)
            }
            "mcp_sign_out" => Ok(json!({ "revoked": self.engine.mcp_sign_out(&name).await })),
            _ => Err(format!("unknown command '{cmd}'")),
        }
    }

    /// Sign in with ChatGPT commands.
    async fn chatgpt_call(&self, cmd: &str, args: &Value) -> Result<Value, String> {
        use prism_engine::chatgpt::{AuthError, CancellationToken, SignInMode};
        let auth = self.engine.chatgpt();
        let auth_err = |e: AuthError| json!({ "code": e.code(), "message": e.to_string() }).to_string();
        let status = |s: prism_engine::chatgpt::ChatGptStatus, provider: Option<String>| {
            let mut v = serde_json::to_value(s).unwrap_or_default();
            v["usage_url"] = json!(prism_engine::chatgpt::USAGE_URL);
            v["provider_id"] = json!(provider);
            v
        };
        match cmd {
            "chatgpt_status" => {
                let provider = self.engine.chatgpt_provider_ids().into_iter().next();
                Ok(status(auth.status(), provider))
            }
            "chatgpt_sign_in_start" => {
                let mode = match args.get("mode").and_then(Value::as_str) {
                    Some("new") => SignInMode::NewAccount,
                    Some("reconsent") => SignInMode::Reconsent,
                    _ => SignInMode::Continue,
                };
                if let Some(c) = self.signin_cancel.lock().unwrap().take() {
                    c.cancel();
                }
                let pending = auth.start_sign_in(mode).await.map_err(auth_err)?;
                let url = pending.url.clone();
                *self.signin.lock().unwrap() = Some(pending);
                Ok(json!({ "url": url }))
            }
            "chatgpt_sign_in_wait" => {
                let pending = self
                    .signin
                    .lock()
                    .unwrap()
                    .take()
                    .ok_or_else(|| auth_err(AuthError::Cancelled))?;
                let cancel = CancellationToken::new();
                *self.signin_cancel.lock().unwrap() = Some(cancel.clone());
                let st = pending.finish(cancel).await.map_err(auth_err)?;
                self.signin_cancel.lock().unwrap().take();
                let mut provider = None;
                if st.signed_in {
                    let (id, created) = self.engine.ensure_chatgpt_provider().map_err(info_err)?;
                    if created {
                        (self.sink)(config_event("upserted", Some(&id), self.engine.provider_generation(&id)));
                    }
                    provider = Some(id);
                }
                Ok(status(st, provider))
            }
            "chatgpt_sign_in_cancel" => {
                if let Some(c) = self.signin_cancel.lock().unwrap().take() {
                    c.cancel();
                }
                self.signin.lock().unwrap().take();
                Ok(Value::Null)
            }
            "chatgpt_sign_out" => {
                let revoked = auth.sign_out().await.map_err(auth_err)?;
                for id in self.engine.chatgpt_provider_ids() {
                    if self.engine.delete_provider(&id).is_ok() {
                        (self.sink)(config_event("deleted", Some(&id), None));
                    }
                }
                Ok(json!({ "revoked": revoked }))
            }
            "chatgpt_welcomed" => {
                auth.mark_welcomed().map_err(auth_err)?;
                Ok(Value::Null)
            }
            _ => Err(format!("unknown command '{cmd}'")),
        }
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    /// Register a running thread and spawn its event forwarder.
    fn attach(&self, handle: ThreadHandle) -> String {
        attach_to(&self.engine, &self.threads, &self.sink, handle)
    }

    async fn ensure_running(
        &self,
        thread_id: &str,
    ) -> Result<mpsc::UnboundedSender<Submission>, String> {
        running(&self.engine, &self.threads, &self.sink, thread_id).await
    }
}

#[cfg(feature = "engine")]
#[async_trait]
impl Handler for Bridge {
    async fn shutdown(&self) {
        // Bounded: a stuck server must not keep the app from quitting.
        let bg = self.engine.background().clone();
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(4),
            async move { bg.stop_all(std::time::Duration::from_secs(3)).await },
        )
        .await;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), self.engine.mcp_shutdown()).await;
        let ssh = self.engine.ssh().clone();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async move { ssh.shutdown().await }).await;
    }

    async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        if let Some(r) = hosts::call(&self.engine, &self.sink, cmd, &args).await {
            return r;
        }
        match cmd {
            "get_config" => Ok(config_for_ui_with(
                &self.engine.config(),
                self.engine.key_store(),
            )),
            "save_config" => {
                let next = merge_config_from_ui(&self.engine.config(), &args)?;
                let (warnings, changed) = self.engine.save_config(next).map_err(info_err)?;
                for id in &changed {
                    (self.sink)(config_event(
                        "saved",
                        Some(id),
                        self.engine.provider_generation(id),
                    ));
                }
                if changed.is_empty() {
                    (self.sink)(config_event("saved", None, None));
                }
                Ok(json!({ "warnings": warnings, "changed": changed }))
            }
            "git_head" => {
                let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or_default();
                if cwd.is_empty() {
                    return Ok(Value::Null);
                }
                Ok(serde_json::to_value(prism_engine::repo::git_head(std::path::Path::new(cwd))).map_err(err)?)
            }
            "list_skills" => {
                let cwd = args.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
                let cwd = cwd.or_else(dirs::home_dir).unwrap_or_default();
                let set = self.engine.skills(&cwd);
                let mut v = serde_json::to_value(&set).map_err(err)?;
                v["user_dir"] = json!(self.engine.home().join("skills"));
                Ok(v)
            }
            "list_agents" => {
                let cwd = args.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
                let cwd = cwd.or_else(dirs::home_dir).unwrap_or_default();
                Ok(json!({
                    "agents": self.engine.agents(&cwd),
                    "user_dir": self.engine.home().join("agents"),
                    "project_dir": cwd.join(".prism").join("agents"),
                }))
            }
            "mcp_list" => {
                let status = self.engine.mcp_status();
                let servers: Vec<Value> = self
                    .engine
                    .config()
                    .mcp_servers
                    .iter()
                    .map(|(name, cfg)| {
                        let mut cfg = serde_json::to_value(cfg).unwrap_or_default();
                        hide_token(&mut cfg);
                        cfg["has_client_secret"] = json!(self.engine.mcp_auth().has_client_secret(name));
                        json!({ "name": name, "config": cfg, "status": status.iter().find(|s| &s.name == name) })
                    })
                    .collect();
                Ok(json!({ "servers": servers, "callback": self.engine.mcp_auth().callback() }))
            }
            "mcp_save" => {
                let server: prism_config::McpServerConfig =
                    serde_json::from_value(args.get("server").cloned().unwrap_or_default()).map_err(err)?;
                let old = args.get("old_name").and_then(Value::as_str);
                let token = args.get("token").and_then(Value::as_str);
                let name = str_arg(&args, "name")?.trim();
                self.engine.save_mcp_server(name, old, server, token)?;
                if let Some(secret) = args.get("client_secret").and_then(Value::as_str) {
                    self.engine.set_mcp_client_secret(name, secret)?;
                }
                Ok(Value::Null)
            }
            "mcp_delete" => {
                self.engine.delete_mcp_server(str_arg(&args, "name")?.trim())?;
                Ok(Value::Null)
            }
            // Servers other apps on this computer have. Their secrets stay here.
            "mcp_found" => {
                let mine = self.engine.config().mcp_servers;
                let list: Vec<Value> = mcp_found()
                    .into_iter()
                    .filter(|f| !mine.values().any(|s| prism_config::mcp_import::same_target(s, &f.server)))
                    .map(|f| {
                        json!({ "app": f.app, "name": f.name, "command": f.server.command, "args": f.server.args, "url": f.server.url })
                    })
                    .collect();
                Ok(json!({ "servers": list }))
            }
            "mcp_add_found" => {
                let (app, name) = (str_arg(&args, "app")?, str_arg(&args, "name")?);
                let f = mcp_found()
                    .into_iter()
                    .find(|f| f.app == app && f.name == name)
                    .ok_or_else(|| format!("{app} no longer has a server named {name}"))?;
                let mine = self.engine.config().mcp_servers;
                let free = (1..).map(|i| if i == 1 { f.name.clone() } else { format!("{}-{i}", &f.name[..f.name.len().min(28)]) }).find(|n| !mine.contains_key(n)).expect("unbounded");
                self.engine.save_mcp_server(&free, None, f.server, None)?;
                Ok(json!({ "name": free }))
            }
            "mcp_parse_toml" => {
                let servers = prism_config::mcp_import::servers_from_toml(str_arg(&args, "text")?)?;
                Ok(serde_json::to_value(servers).map_err(err)?)
            }
            "mcp_set_enabled" | "mcp_set_tool_enabled" => {
                let name = str_arg(&args, "name")?.trim().to_string();
                let mut next = self.engine.config();
                let on = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let s = next.mcp_servers.get_mut(&name).ok_or_else(|| format!("no MCP server named {name}"))?;
                if cmd == "mcp_set_enabled" {
                    s.enabled = on;
                } else {
                    let tool = str_arg(&args, "tool")?.to_string();
                    s.disabled_tools.retain(|t| t != &tool);
                    if !on {
                        s.disabled_tools.push(tool);
                    } else if let Some(allow) = s.enabled_tools.as_mut() {
                        if !allow.contains(&tool) {
                            allow.push(tool);
                        }
                    }
                }
                // save_config validates and restarts what changed.
                let (_warnings, _changed) = self.engine.save_config(next).map_err(|e| e.message)?;
                Ok(Value::Null)
            }
            "mcp_restart" => {
                self.engine.mcp_restart(str_arg(&args, "name")?);
                Ok(Value::Null)
            }
            "set_skill_enabled" => {
                let name = str_arg(&args, "name")?;
                let enabled = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                self.engine.set_skill_enabled(name, enabled).map_err(err)?;
                Ok(Value::Null)
            }
            "allow_outside_sandbox" => {
                let kinds: Vec<String> = serde_json::from_value(args["kinds"].clone()).map_err(err)?;
                self.engine.allow_outside(&kinds).map_err(err)?;
                (self.sink)(config_event("saved", None, None));
                Ok(Value::Null)
            }
            "create_skill" => {
                let name = str_arg(&args, "name")?;
                let description = args.get("description").and_then(Value::as_str).unwrap_or("");
                let instructions = args.get("instructions").and_then(Value::as_str).unwrap_or("");
                let path = self.engine.create_skill(name, description, instructions).map_err(|e| format!("{e:#}"))?;
                Ok(json!({ "path": path }))
            }
            "import_skill" => {
                let src = std::path::PathBuf::from(str_arg(&args, "path")?);
                let dest = self.engine.home().join("skills");
                let names = tokio::task::spawn_blocking(move || skill_files::import(&src, &dest)).await.map_err(err)??;
                Ok(json!({ "names": names }))
            }
            "found_skills" => Ok(json!({ "skills": dirs::home_dir().map(|h| skill_files::found(&h)).unwrap_or_default() })),
            "delete_skill" => {
                let cwd = args.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
                let set = self.engine.skills(&cwd.or_else(dirs::home_dir).unwrap_or_default());
                let known: Vec<_> = set.skills.iter().map(|s| s.path.clone()).chain(set.problems.iter().map(|p| p.path.clone())).collect();
                let file = std::path::PathBuf::from(str_arg(&args, "path")?);
                skill_files::removable(&file, &known)?;
                tokio::task::spawn_blocking(move || skill_files::remove(file.parent().unwrap_or(&file))).await.map_err(err)??;
                Ok(Value::Null)
            }
            "set_api_key" => {
                let id = str_arg(&args, "provider_id")?;
                let key = str_arg(&args, "api_key")?;
                let gen = self.engine.set_api_key(id, key).map_err(info_err)?;
                (self.sink)(config_event("key", Some(id), Some(gen)));
                Ok(Value::Null)
            }
            "set_default_model" => {
                let provider = str_arg(&args, "provider")?;
                let model = str_arg(&args, "model")?;
                self.engine
                    .set_default_model(provider, model)
                    .map_err(info_err)?;
                (self.sink)(config_event("default", Some(provider), None));
                Ok(Value::Null)
            }
            "provider_presets" => {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .filter(|q| !q.trim().is_empty());
                let hidden = args
                    .get("include_hidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Ok(serde_json::to_value(self.engine.presets(query, hidden)).map_err(err)?)
            }
            "resolve_url" => resolve_url_call(&args),
            "check_endpoint" => {
                let req: prism_engine::CheckRequest = serde_json::from_value(args.clone())
                    .map_err(|e| {
                        info_err(
                            prism_protocol::ProviderErrorInfo::new(
                                prism_protocol::ErrorCode::InvalidConfig,
                            )
                            .with_detail(format!("invalid arguments: {e}")),
                        )
                    })?;
                let pid = args.get("provider_id").and_then(Value::as_str);
                Ok(
                    serde_json::to_value(self.engine.check_endpoint(req, pid).await)
                        .map_err(err)?,
                )
            }
            "upsert_provider" => {
                let req: prism_engine::UpsertRequest =
                    serde_json::from_value(args).map_err(|e| {
                        info_err(
                            prism_protocol::ProviderErrorInfo::new(
                                prism_protocol::ErrorCode::InvalidConfig,
                            )
                            .with_detail(format!("invalid arguments: {e}")),
                        )
                    })?;
                let res = self.engine.upsert_provider(req).map_err(info_err)?;
                (self.sink)(config_event(
                    "upserted",
                    Some(&res.id),
                    Some(res.generation),
                ));
                let mut v = serde_json::to_value(&res).map_err(err)?;
                if let Some(p) = v.get_mut("provider").and_then(Value::as_object_mut) {
                    p.remove("api_key");
                }
                v["key_source"] = json!(self.engine.key_source(&res.id));
                Ok(v)
            }
            "delete_provider" => {
                let id = str_arg(&args, "provider_id")?;
                let res = self.engine.delete_provider(id).map_err(info_err)?;
                (self.sink)(config_event("deleted", Some(id), None));
                Ok(serde_json::to_value(res).map_err(err)?)
            }
            "verify_provider" => {
                let id = str_arg(&args, "provider_id")?;
                let level = match args.get("level").and_then(Value::as_str) {
                    Some("full") => prism_engine::VerifyLevel::Full,
                    _ => prism_engine::VerifyLevel::Quick,
                };
                let model = args
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|m| !m.is_empty());
                Ok(
                    serde_json::to_value(self.engine.verify_provider(id, level, model).await)
                        .map_err(err)?,
                )
            }
            "sync_models" => {
                let id = str_arg(&args, "provider_id")?;
                Ok(
                    serde_json::to_value(self.engine.sync_models(id).await.map_err(info_err)?)
                        .map_err(err)?,
                )
            }
            "list_models" => {
                let id = str_arg(&args, "provider_id")?;
                let refresh = args
                    .get("refresh")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let models = self
                    .engine
                    .list_models_info(id, refresh)
                    .await
                    .map_err(info_err)?;
                Ok(serde_json::to_value(models).map_err(err)?)
            }
            "model_info" => {
                let id = str_arg(&args, "provider_id")?;
                let model = str_arg(&args, "model")?;
                Ok(serde_json::to_value(self.engine.model_info(id, model).await).map_err(err)?)
            }
            "test_provider" => {
                let id = str_arg(&args, "provider_id")?;
                Ok(serde_json::to_value(self.engine.test_provider(id).await).map_err(err)?)
            }
            "create_thread" => {
                let mut args = args;
                let scratch = take_scratch(&mut args, true)?;
                let mut opts: ThreadOptions = serde_json::from_value(args)
                    .map_err(|e| format!("invalid thread options: {e}"))?;
                if opts.cwd.as_os_str().is_empty() {
                    opts.cwd = PathBuf::from(default_cwd());
                }
                if scratch.is_none() {
                    store_last_cwd(&opts.cwd.to_string_lossy());
                }
                let cwd = opts.cwd.to_string_lossy().into_owned();
                let handle = self.engine.spawn_thread(opts).await.map_err(err)?;
                let id = self.attach(handle);
                Ok(json!({ "thread_id": id, "cwd": cwd }))
            }
            "resume_thread" => {
                let id = str_arg(&args, "thread_id")?;
                self.ensure_running(id).await?;
                Ok(json!({ "thread_id": id }))
            }
            "submit" => {
                let id = str_arg(&args, "thread_id")?;
                let op: Op = serde_json::from_value(args.get("op").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("invalid op: {e}"))?;
                let tx = self.ensure_running(id).await?;
                tx.send(Submission {
                    id: uuid::Uuid::new_v4().to_string(),
                    op,
                })
                .map_err(|_| "thread is not running".to_string())?;
                Ok(Value::Null)
            }
            "list_threads" => {
                Ok(serde_json::to_value(self.engine.list_threads().map_err(err)?).map_err(err)?)
            }
            "list_pins" => Ok(json!(load_pins())),
            "set_pinned" => pin_call(&args),
            "search_threads" => {
                let query = str_arg(&args, "query")?.to_string();
                let limit = search_limit(&args);
                // Off the async workers: it may read thread files.
                let engine = self.engine.clone();
                let hits = tokio::task::spawn_blocking(move || engine.search_threads(&query, limit)).await.map_err(err)?;
                Ok(serde_json::to_value(hits).map_err(err)?)
            }
            "get_thread" => {
                let id = str_arg(&args, "thread_id")?.to_string();
                // Off the async workers: checking its checkpoints runs git.
                let engine = self.engine.clone();
                let rec = tokio::task::spawn_blocking(move || engine.get_thread_checked(&id))
                    .await
                    .map_err(err)?
                    .map_err(err)?;
                Ok(serde_json::to_value(rec).map_err(err)?)
            }
            "checkpoint_usage" => {
                let engine = self.engine.clone();
                let usage = tokio::task::spawn_blocking(move || engine.checkpoint_usage()).await.map_err(err)?;
                Ok(serde_json::to_value(usage).map_err(err)?)
            }
            "clear_checkpoints" => {
                let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
                let engine = self.engine.clone();
                let (removed, usage) = tokio::task::spawn_blocking(move || {
                    let removed = engine.clear_checkpoints(all);
                    (removed, engine.checkpoint_usage())
                })
                .await
                .map_err(err)?;
                Ok(json!({ "removed": removed, "usage": usage }))
            }
            "rename_thread" => {
                let id = str_arg(&args, "thread_id")?;
                let title = prism_engine::context::plain_links(&title_arg(&args)?);
                let live = self.threads.lock().unwrap().get(id).filter(|s| !s.is_closed()).cloned();
                let op = Op::SetTitle { title: title.clone(), by: prism_protocol::TitleBy::User, usage: None };
                let sent = live.is_some_and(|tx| tx.send(Submission { id: uuid::Uuid::new_v4().to_string(), op }).is_ok());
                if !sent {
                    self.engine.rename_thread(id, &title).map_err(err)?;
                    (self.sink)(event_payload(id, &Event::TitleChanged { title }));
                }
                Ok(Value::Null)
            }
            "delete_thread" => {
                let id = str_arg(&args, "thread_id")?;
                if let Some(tx) = self.threads.lock().unwrap().remove(id) {
                    let _ = tx.send(Submission {
                        id: uuid::Uuid::new_v4().to_string(),
                        op: Op::Shutdown,
                    });
                }
                let cwd = self.engine.get_thread(id).ok().map(|r| PathBuf::from(r.cwd));
                self.engine.delete_thread(id).map_err(err)?;
                unpin_deleted(id);
                if let Some(dir) = cwd {
                    tokio::task::spawn_blocking(move || scratch::remove(&dir));
                }
                Ok(Value::Null)
            }
            "translate" => {
                let text = str_arg(&args, "text")?;
                let lang = args
                    .get("target_language")
                    .and_then(Value::as_str)
                    .unwrap_or("zh-TW");
                Ok(Value::String(
                    self.engine.translate(text, lang).await.map_err(err)?,
                ))
            }
            "default_cwd" => Ok(Value::String(default_cwd())),
            "app_paths" => Ok(app_paths()),
            "sandbox_status" => Ok(sandbox_status()),
            "note_ai_start" => {
                let ask: prism_engine::note_ai::Ask = serde_json::from_value(args.clone()).map_err(err)?;
                let (engine, provider, model) = (self.engine.clone(), str_arg(&args, "provider")?.to_string(), str_arg(&args, "model")?.to_string());
                Ok(self.note_ai.start(&self.sink, |send| async move {
                    match engine.note_ai(&provider, &model, &ask, |r| send(json!({ "t": "text", "say": r.say, "text": r.text, "kind": r.kind, "edits": r.edits }))).await {
                        Ok((r, cut, usage)) => json!({ "t": "done", "say": r.say, "text": r.text, "kind": r.kind, "edits": r.edits, "cut": cut, "usage": usage }),
                        Err(e) => json!({ "t": "error", "error": e }),
                    }
                }))
            }
            "note_ai_stop" => Ok(self.note_ai.stop(&args)),
            c if dictation::handles(c) => self.dictation.call(&self.sink, c, &args).await,
            // ── Background processes ─────────────────────────────────────────
            "background_list" => {
                let conv = args.get("thread_id").and_then(Value::as_str).filter(|s| !s.is_empty());
                Ok(serde_json::to_value(self.engine.background().list(conv)).map_err(err)?)
            }
            "background_output" => {
                let id = str_arg(&args, "id")?;
                let from = args.get("from").and_then(Value::as_u64).unwrap_or(0);
                Ok(serde_json::to_value(self.engine.background().output(id, from, 64 * 1024)).map_err(err)?)
            }
            "background_stop" => {
                let id = str_arg(&args, "id")?;
                Ok(serde_json::to_value(self.engine.background().stop(id).await).map_err(err)?)
            }
            // ── Image generation ─────────────────────────────────────────────
            "image_models" => {
                let found = self.image_hosts(|host, listed| async move { prism_engine::images::models(&host, &listed).await }).await;
                Ok(found.into_iter().flat_map(|(pid, _, models)| models.into_iter().map(move |m| json!({ "provider": pid, "id": m.id, "name": m.name, "maker": m.maker, "caps": m.caps }))).collect())
            }
            "image_generate" => {
                let cfg = self.engine.config();
                let pid = str_arg(&args, "provider")?;
                let pc = cfg.provider(pid).map_err(|e| info_err(e.info()))?.clone();
                if prism_engine::images::host::of(&pc).is_none() {
                    return Err(info_err(
                        prism_protocol::ProviderErrorInfo::new(
                            prism_protocol::ErrorCode::Unsupported,
                        )
                        .with_message(prism_engine::images::UNSUPPORTED_MESSAGE)
                        .with_provider(pid),
                    ));
                }
                let key = self.engine.resolve_api_key(pid);
                let text = |k: &str| args.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
                let references: Vec<String> = match args.get("references") {
                    Some(v) if !v.is_null() => strings_arg(v),
                    _ => text("reference").map(str::to_string).into_iter().collect(),
                };
                let (session, generation) =
                    prism_engine::images::generate(prism_engine::images::GenerateRequest {
                        session_id: text("session_id"),
                        provider_id: pid,
                        provider: &pc,
                        api_key: key,
                        model: str_arg(&args, "model")?,
                        prompt: str_arg(&args, "prompt")?,
                        // (Some models have shapes but no tiers.)
                        size: match (text("tier"), text("ratio")) {
                            (None, None) => prism_engine::images::Size::Exact(text("size").unwrap_or("1024*1024")),
                            (tier, ratio) => prism_engine::images::Size::Of { tier: tier.unwrap_or(""), ratio: ratio.unwrap_or("1:1") },
                        },
                        n: args.get("n").and_then(Value::as_u64).unwrap_or(1) as u32,
                        references: &references,
                        seed: args.get("seed").and_then(Value::as_i64),
                        negative: text("negative"),
                        quality: text("quality"),
                        trusted_references: false,
                        icon: None,
                    })
                    .await
                    .map_err(err)?;
                Ok(json!({"session": session, "generation": generation}))
            }
            // A group's icon: drawn in its room (`/icon`), told by `group_icon` events.
            "group_icons" => Ok(serde_json::to_value(self.engine.icons().of(str_arg(&args, "id")?)).map_err(err)?),
            "group_icon_draw" => {
                let id = str_arg(&args, "id")?;
                let group = prism_config::groups::load_groups().into_iter().find(|g| g.id == id).ok_or_else(|| format!("no group {id}"))?;
                let text = |k: &str| args.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
                let model = text("provider").zip(text("model")).map(|(p, m)| (p.to_string(), m.to_string()));
                let drawn = self.engine.draw_group_icon(&group, text("text").unwrap_or(""), text("style").unwrap_or(""), model).await.map_err(err)?;
                Ok(serde_json::to_value(drawn).map_err(err)?)
            }
            // ── Video generation ─────────────────────────────────────────────
            "video_models" => {
                let found = self.image_hosts(|host, listed| async move { prism_engine::images::video_models(&host, &listed).await }).await;
                Ok(found
                    .into_iter()
                    .flat_map(|(pid, priced, models)| {
                        let price = match priced { Some(true) => "listed", Some(false) => "plan", None => "unknown" };
                        models.into_iter().map(move |m| json!({ "provider": pid, "id": m.id, "name": m.name, "maker": m.maker, "caps": m.caps, "price": price }))
                    })
                    .collect())
            }
            "video_generate" => {
                let text = |k: &str| args.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
                let (session, generation) = self
                    .videos
                    .start(prism_engine::images::video::Request {
                        session_id: text("session_id"),
                        provider: str_arg(&args, "provider")?.into(),
                        model: str_arg(&args, "model")?.into(),
                        prompt: str_arg(&args, "prompt")?.into(),
                        tier: str_arg(&args, "tier")?.into(),
                        ratio: text("ratio").unwrap_or_else(|| "auto".into()),
                        seconds: args.get("seconds").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).ok_or("missing number argument 'seconds'")?,
                        audio: args.get("audio").and_then(Value::as_bool).unwrap_or(true),
                        frames: strings_arg(&args["frames"]),
                        seed: args.get("seed").and_then(Value::as_i64),
                    })
                    .await
                    .map_err(err)?;
                Ok(json!({ "session": session, "generation": generation }))
            }
            "video_cancel" => {
                let g = self.videos.cancel(str_arg(&args, "session_id")?, str_arg(&args, "generation_id")?).await.map_err(err)?;
                Ok(serde_json::to_value(g).map_err(err)?)
            }
            "video_poster" => {
                use base64::Engine as _;
                let path = str_arg(&args, "path")?.to_string();
                let bytes = base64::engine::general_purpose::STANDARD.decode(str_arg(&args, "data")?).map_err(err)?;
                blocking(move || prism_engine::images::files::set_poster(&path, &bytes)).await.map(|()| Value::Null)
            }
            "image_sessions" => {
                Ok(serde_json::to_value(prism_engine::images::list()).map_err(err)?)
            }
            "image_session" => Ok(serde_json::to_value(
                prism_engine::images::load(str_arg(&args, "id")?).map_err(err)?,
            )
            .map_err(err)?),
            "delete_image_session" => {
                prism_engine::images::delete(str_arg(&args, "id")?).map_err(err)?;
                Ok(Value::Null)
            }
            // Pictures are read and scaled off the async threads, a few at a time.
            "image_data" => {
                static BUSY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
                let _permit = BUSY.acquire().await.map_err(err)?;
                let path = str_arg(&args, "path")?.to_string();
                let edge = args.get("edge").and_then(Value::as_u64).map(|e| e as u32);
                match blocking(move || prism_engine::images::files::data_url(&path, edge)).await {
                    // A video without its picture yet: the page makes one.
                    Err(e) if e == "no_poster" => Ok(Value::Null),
                    r => r.map(Value::String),
                }
            }
            "image_library" => blocking(|| Ok(prism_engine::images::library())).await.and_then(|v| serde_json::to_value(v).map_err(err)),
            "image_star" => {
                let paths = strings_arg(&args["paths"]);
                let on = args.get("on").and_then(Value::as_bool).unwrap_or(true);
                blocking(move || prism_engine::images::star(&paths, on)).await.map(|n| json!(n))
            }
            "image_delete" => {
                let paths = strings_arg(&args["paths"]);
                blocking(move || prism_engine::images::remove(&paths)).await.map(|n| json!(n))
            }
            "image_add_reference" => {
                use base64::Engine as _;
                let bytes = base64::engine::general_purpose::STANDARD.decode(str_arg(&args, "data")?).map_err(err)?;
                let (path, width, height) = blocking(move || prism_engine::images::files::add_reference(&bytes)).await?;
                Ok(json!({"path": path, "width": width, "height": height}))
            }
            "image_download" => {
                let p = prism_engine::images::download(
                    str_arg(&args, "path")?,
                    args.get("name").and_then(Value::as_str),
                )
                .map_err(err)?;
                Ok(Value::String(p.to_string_lossy().into_owned()))
            }
            "image_copy" => {
                prism_engine::images::copy_to_clipboard(str_arg(&args, "path")?).map_err(err)?;
                Ok(Value::Null)
            }
            "image_export" => {
                // An empty cwd (no project picked) must not resolve against the
                // GUI process's cwd ("/"), which is read-only.
                let cwd = args
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(default_cwd);
                let dest = std::path::Path::new(&cwd).join("assets").join("generated");
                let p =
                    prism_engine::images::export(str_arg(&args, "path")?, &dest).map_err(err)?;
                Ok(Value::String(p.to_string_lossy().into_owned()))
            }
            "ping" => Ok(ping_payload(false)),
            // ── Keep working ─────────────────────────────────────────────────
            "persistent_list" => Ok(self.engine.persistent().summary()),
            "persistent_pause_all" => self.persistent_all(true),
            "persistent_resume_all" => self.persistent_all(false),
            "set_presence" => {
                let present = args.get("present").and_then(Value::as_bool).unwrap_or(true);
                self.engine.persistent().set_presence(present);
                Ok(Value::Null)
            }
            "set_on_battery" => {
                self.engine.persistent().set_on_battery(args.get("on").and_then(Value::as_bool).unwrap_or(false));
                Ok(Value::Null)
            }
            "persistent_settings" => Ok(persistent_settings(&self.engine.config(), false)),
            c if c.starts_with("mcp_sign_") => self.mcp_sign_in_call(c, &args).await,
            c if c.starts_with("chatgpt_") => self.chatgpt_call(c, &args).await,
            "extract_document" | "read_attachment" => {
                documents::call(cmd, &args).await.unwrap_or(Ok(Value::Null))
            }
            "file_read" | "file_write" | "file_stat" | "file_list" | "file_preview" => {
                let (cmd, args) = (cmd.to_string(), args.clone());
                tokio::task::spawn_blocking(move || files::call(&cmd, &args).unwrap_or(Ok(Value::Null)))
                    .await
                    .map_err(|e| e.to_string())?
            }
            // Asked for with a click on the picture's place; the page itself reaches no other site.
            "docs_web_picture" => {
                let bytes = prism_engine::tools::web_fetch::fetch_picture(str_arg(&args, "url")?, docs::PICTURE_LIMIT).await?;
                docs::picture_url(&bytes)
            }
            c if c.starts_with("docs_") => {
                let (cmd, args) = (cmd.to_string(), args.clone());
                tokio::task::spawn_blocking(move || docs::call(&cmd, &args).unwrap_or_else(|| Err(format!("unknown command '{cmd}'"))))
                    .await
                    .map_err(|e| e.to_string())?
            }
            "create_group_thread" => {
                let mut args = args;
                let group = group_for_thread(&args)?;
                take_scratch(&mut args, false)?;
                let cwd = args.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(default_cwd);
                let handle = self.engine.spawn_group_thread(PathBuf::from(&cwd), group).await.map_err(err)?;
                let id = self.attach(handle);
                Ok(json!({ "thread_id": id, "cwd": cwd }))
            }
            other => projects_call(other, &args)
                .or_else(|| groups_call(other, &args))
                .unwrap_or_else(|| Err(format!("unknown command '{other}'"))),
        }
    }
}

#[cfg(feature = "engine")]
impl Drop for Bridge {
    fn drop(&mut self) {
        for tx in self.threads.lock().unwrap().values() {
            let _ = tx.send(Submission {
                id: "shutdown".into(),
                op: Op::Shutdown,
            });
        }
    }
}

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

pub mod mock;

#[cfg(feature = "engine")]
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
#[cfg(feature = "engine")]
use std::sync::Mutex;

use async_trait::async_trait;
use prism_config::Config;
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
fn str_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| format!("missing string argument '{key}'"))
}

/// Blank plaintext keys and add `has_key: {provider_id: bool}` (shared by real + mock).
pub fn config_for_ui(config: &Config) -> Value {
    let mut has_key = serde_json::Map::new();
    for id in config.providers.keys() {
        let ok = matches!(config.resolve_api_key(id), Ok(Some(_)));
        has_key.insert(id.clone(), Value::Bool(ok));
    }
    let mut v = serde_json::to_value(config).unwrap_or(Value::Null);
    if let Some(providers) = v.get_mut("providers").and_then(Value::as_object_mut) {
        for p in providers.values_mut() {
            if let Some(obj) = p.as_object_mut() {
                obj.remove("api_key");
            }
        }
    }
    if let Some(obj) = v.as_object_mut() {
        obj.insert("has_key".into(), Value::Object(has_key));
    }
    v
}

/// Parse a config sent by the UI, keeping existing plaintext keys when blank.
pub fn merge_config_from_ui(current: &Config, args: &Value) -> Result<Config, String> {
    let raw = args.get("config").cloned().unwrap_or_else(|| args.clone());
    let mut raw = raw;
    if let Some(obj) = raw.as_object_mut() {
        obj.remove("has_key");
    }
    let mut next: Config = serde_json::from_value(raw).map_err(|e| format!("invalid config: {e}"))?;
    for (id, p) in next.providers.iter_mut() {
        let blank = p.api_key.as_deref().map(str::is_empty).unwrap_or(true);
        if blank {
            p.api_key = current.providers.get(id).and_then(|old| old.api_key.clone());
        }
    }
    Ok(next)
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
    let path = app_state_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, json!({ "last_cwd": cwd }).to_string());
}

/// `list_projects` / `save_project` / `delete_project` (shared by real + mock).
pub fn projects_call(cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    use prism_config::projects::{load_projects, save_projects, Project};
    let res = match cmd {
        "list_projects" => serde_json::to_value(load_projects()).map_err(|e| e.to_string()),
        "save_project" => (|| {
            let raw = args.get("project").cloned().unwrap_or_else(|| args.clone());
            let mut p: Project = serde_json::from_value(raw).map_err(|e| format!("invalid project: {e}"))?;
            p.name = p.name.trim().to_string();
            p.cwd = p.cwd.trim().to_string();
            if p.name.is_empty() || p.cwd.is_empty() {
                return Err("project needs a name and a folder".to_string());
            }
            if !std::path::Path::new(&p.cwd).is_dir() {
                return Err(format!("folder does not exist: {}", p.cwd));
            }
            let mut list = load_projects();
            if list.iter().any(|x| x.id != p.id && prism_config::projects::project_for_cwd(std::slice::from_ref(x), &p.cwd).is_some()) {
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
            let id = args.get("id").and_then(Value::as_str).ok_or("missing 'id'")?;
            let mut list = load_projects();
            list.retain(|x| x.id != id);
            save_projects(&list).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        })(),
        _ => return None,
    };
    Some(res)
}

pub fn default_cwd() -> String {
    load_last_cwd()
        .or_else(|| dirs::home_dir().map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_else(|| ".".into())
}

/// Real bridge over [`Engine`].
#[cfg(feature = "engine")]
pub struct Bridge {
    engine: Engine,
    threads: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Submission>>>>,
    sink: EventSink,
}

#[cfg(feature = "engine")]
impl Bridge {
    /// Load config from disk (`$PRISM_HOME/config.toml`) and create the engine.
    pub fn from_disk(sink: EventSink) -> anyhow::Result<Self> {
        let config = Config::load()?;
        Ok(Self::new(Engine::new(config), sink))
    }

    pub fn new(engine: Engine, sink: EventSink) -> Self {
        Self { engine, threads: Arc::new(Mutex::new(HashMap::new())), sink }
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    /// Register a running thread and spawn its event forwarder.
    fn attach(&self, handle: ThreadHandle) -> String {
        let ThreadHandle { id, ops, mut events } = handle;
        self.threads.lock().unwrap().insert(id.clone(), ops.clone());
        let sink = self.sink.clone();
        let threads = self.threads.clone();
        let tid = id.clone();
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                let done = matches!(ev, Event::ShutdownComplete);
                sink(event_payload(&tid, &ev));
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

    fn sender(&self, thread_id: &str) -> Option<mpsc::UnboundedSender<Submission>> {
        let map = self.threads.lock().unwrap();
        map.get(thread_id).filter(|s| !s.is_closed()).cloned()
    }

    async fn ensure_running(&self, thread_id: &str) -> Result<mpsc::UnboundedSender<Submission>, String> {
        if let Some(s) = self.sender(thread_id) {
            return Ok(s);
        }
        let handle = self.engine.resume_thread(thread_id).await.map_err(err)?;
        self.attach(handle);
        self.sender(thread_id).ok_or_else(|| "thread stopped".to_string())
    }
}

#[cfg(feature = "engine")]
#[async_trait]
impl Handler for Bridge {
    async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        match cmd {
            "get_config" => Ok(config_for_ui(&self.engine.config())),
            "save_config" => {
                let next = merge_config_from_ui(&self.engine.config(), &args)?;
                self.engine.set_config(next).map_err(err)?;
                Ok(Value::Null)
            }
            "set_api_key" => {
                let id = str_arg(&args, "provider_id")?;
                let key = str_arg(&args, "api_key")?;
                let mut cfg = self.engine.config();
                if !cfg.providers.contains_key(id) {
                    return Err(format!("unknown provider '{id}'"));
                }
                if std::env::var("PRISM_NO_KEYRING").is_ok() {
                    // Dev/CI fallback: keyring disabled, keep the key in the config file.
                    if let Some(p) = cfg.providers.get_mut(id) {
                        p.api_key = (!key.is_empty()).then(|| key.to_string());
                    }
                    self.engine.set_config(cfg).map_err(err)?;
                } else if key.is_empty() {
                    prism_config::delete_keyring_key(id).map_err(err)?;
                    self.engine.invalidate_providers();
                } else {
                    prism_config::set_keyring_key(id, key).map_err(err)?;
                    // Cached provider adapters hold the old key.
                    self.engine.invalidate_providers();
                    // Drop any plaintext copy once the key is in the keyring.
                    if let Some(p) = cfg.providers.get_mut(id) {
                        if p.api_key.is_some() {
                            p.api_key = None;
                            self.engine.set_config(cfg).map_err(err)?;
                        }
                    }
                }
                Ok(Value::Null)
            }
            "list_models" => {
                let id = str_arg(&args, "provider_id")?;
                let models = self.engine.list_models(id).await.map_err(err)?;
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
                let mut opts: ThreadOptions =
                    serde_json::from_value(args).map_err(|e| format!("invalid thread options: {e}"))?;
                if opts.cwd.as_os_str().is_empty() {
                    opts.cwd = PathBuf::from(default_cwd());
                }
                store_last_cwd(&opts.cwd.to_string_lossy());
                let handle = self.engine.spawn_thread(opts).await.map_err(err)?;
                let id = self.attach(handle);
                Ok(json!({ "thread_id": id }))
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
                tx.send(Submission { id: uuid::Uuid::new_v4().to_string(), op })
                    .map_err(|_| "thread is not running".to_string())?;
                Ok(Value::Null)
            }
            "list_threads" => Ok(serde_json::to_value(self.engine.list_threads().map_err(err)?).map_err(err)?),
            "get_thread" => {
                let id = str_arg(&args, "thread_id")?;
                Ok(serde_json::to_value(self.engine.get_thread(id).map_err(err)?).map_err(err)?)
            }
            "delete_thread" => {
                let id = str_arg(&args, "thread_id")?;
                if let Some(tx) = self.threads.lock().unwrap().remove(id) {
                    let _ = tx.send(Submission { id: uuid::Uuid::new_v4().to_string(), op: Op::Shutdown });
                }
                self.engine.delete_thread(id).map_err(err)?;
                Ok(Value::Null)
            }
            "translate" => {
                let text = str_arg(&args, "text")?;
                let lang = args.get("target_language").and_then(Value::as_str).unwrap_or("zh-TW");
                Ok(Value::String(self.engine.translate(text, lang).await.map_err(err)?))
            }
            "default_cwd" => Ok(Value::String(default_cwd())),
            // ── Image generation ─────────────────────────────────────────────
            "image_models" => {
                let cfg = self.engine.config();
                let mut out = Vec::new();
                for (pid, pc) in &cfg.providers {
                    if prism_engine::images::dashscope_origin(&pc.base_url).is_none() {
                        continue;
                    }
                    if let Ok(models) = self.engine.list_models(pid).await {
                        for m in models.into_iter().filter(|m| m.outputs_image == Some(true)) {
                            out.push(json!({"provider": pid, "id": m.id, "name": m.name}));
                        }
                    }
                }
                Ok(Value::Array(out))
            }
            "image_generate" => {
                let cfg = self.engine.config();
                let pid = str_arg(&args, "provider")?;
                let pc = cfg.provider(pid).map_err(err)?.clone();
                let key = cfg.resolve_api_key(pid).map_err(err)?;
                let (session, generation) = prism_engine::images::generate(prism_engine::images::GenerateRequest {
                    session_id: args.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()),
                    provider_id: pid,
                    provider: &pc,
                    api_key: key,
                    model: str_arg(&args, "model")?,
                    prompt: str_arg(&args, "prompt")?,
                    size: args.get("size").and_then(Value::as_str).unwrap_or("1024*1024"),
                    n: args.get("n").and_then(Value::as_u64).unwrap_or(1) as u32,
                    reference: args.get("reference").and_then(Value::as_str).filter(|s| !s.is_empty()),
                })
                .await
                .map_err(err)?;
                Ok(json!({"session": session, "generation": generation}))
            }
            "image_sessions" => Ok(serde_json::to_value(prism_engine::images::list()).map_err(err)?),
            "image_session" => Ok(serde_json::to_value(prism_engine::images::load(str_arg(&args, "id")?).map_err(err)?).map_err(err)?),
            "delete_image_session" => {
                prism_engine::images::delete(str_arg(&args, "id")?).map_err(err)?;
                Ok(Value::Null)
            }
            "image_data" => Ok(Value::String(prism_engine::images::data_url(str_arg(&args, "path")?).map_err(err)?)),
            "image_download" => {
                let p = prism_engine::images::download(str_arg(&args, "path")?, args.get("name").and_then(Value::as_str)).map_err(err)?;
                Ok(Value::String(p.to_string_lossy().into_owned()))
            }
            "image_copy" => {
                prism_engine::images::copy_to_clipboard(str_arg(&args, "path")?).map_err(err)?;
                Ok(Value::Null)
            }
            "image_export" => {
                // An empty cwd (no project picked) must not resolve against the
                // GUI process's cwd ("/"), which is read-only.
                let cwd = args.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(default_cwd);
                let dest = std::path::Path::new(&cwd).join("assets").join("generated");
                let p = prism_engine::images::export(str_arg(&args, "path")?, &dest).map_err(err)?;
                Ok(Value::String(p.to_string_lossy().into_owned()))
            }
            "ping" => Ok(json!({ "mock": false })),
            other => projects_call(other, &args).unwrap_or_else(|| Err(format!("unknown command '{other}'"))),
        }
    }
}

#[cfg(feature = "engine")]
impl Drop for Bridge {
    fn drop(&mut self) {
        for tx in self.threads.lock().unwrap().values() {
            let _ = tx.send(Submission { id: "shutdown".into(), op: Op::Shutdown });
        }
    }
}

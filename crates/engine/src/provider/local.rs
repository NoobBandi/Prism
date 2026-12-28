//! Self-hosted servers (Ollama, LM Studio, llama.cpp, vLLM, …): the
//! "test connection" check before saving, server fingerprinting (appendix A of
//! the v0.2.0 plan) and native metadata readers for the model table.
//!
//! No auto-discovery and no port scanning: every request goes to the host the
//! user typed. Chat always uses the OpenAI-compatible endpoint; native APIs
//! (`/api/show`, `/api/v1/models`, `/props` …) are only read for metadata.
//!
//! Model data rules: models on this computer / the LAN cost 0 and are never
//! matched against cloud resellers; the context shown is what the server
//! actually runs with (`context_window`), the training maximum goes to
//! `context_max`. Ollama Cloud is a subscription: no per-token price.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use futures::StreamExt;
use prism_config::{endpoint, servers, ConfigWarning, Location, ProviderConfig, ProviderKind};
use prism_protocol::{Effort, ErrorCode, ModelInfo, ModelKind, ProviderErrorInfo, ReasoningCaps};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::common::{self, send_checked, LIST_TIMEOUT};
use super::ProviderError;

/// Timeout of each fingerprint probe.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// Default context Ollama / LM Studio use for a model that is not loaded and
/// has no explicit setting (VRAM < 24 GB on Ollama).
pub const SERVER_DEFAULT_CONTEXT: u64 = 4096;
/// At most this many `/api/show` calls per listing.
const MAX_SHOW: usize = 64;

/// Arguments of `check_endpoint`.
#[derive(Debug, Clone, Deserialize)]
pub struct CheckRequest {
    /// Server type (`ollama`, `lmstudio` …) — from the preset.
    pub server: String,
    pub location: Location,
    /// What the user typed (`192.168.1.20`, `studio.local:11434`, `http://…/v1`).
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Result of `check_endpoint`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CheckResult {
    /// Normalised base URL that would be stored.
    pub base_url: String,
    /// Full chat URL (shown under the host field).
    pub url: String,
    pub models_url: String,
    pub reachable: bool,
    /// Server type recognised from its responses (appendix A fingerprints).
    pub server_guess: Option<String>,
    /// `server_guess` differs from the chosen server type.
    pub server_mismatch: bool,
    /// The server answered 401/403: show the key field.
    pub needs_key: bool,
    pub model_count: Option<usize>,
    /// First 50 model ids.
    pub models: Vec<String>,
    pub latency_ms: Option<u64>,
    pub warnings: Vec<ConfigWarning>,
    pub error: Option<ProviderErrorInfo>,
}

fn warning(code: &str, message: impl Into<String>) -> ConfigWarning {
    ConfigWarning {
        code: code.into(),
        message: message.into(),
        provider: None,
        field: Some("host".into()),
    }
}

fn bearer(rb: reqwest::RequestBuilder, key: Option<&str>) -> reqwest::RequestBuilder {
    match key.filter(|k| !k.is_empty()) {
        Some(k) => rb.bearer_auth(k),
        None => rb,
    }
}

/// Test a self-hosted endpoint before saving: normalise the host, fetch the
/// model list (latency, count), recognise the server type, report 401/403 as
/// `needs_key`. Never writes config.
pub async fn check_endpoint(req: &CheckRequest) -> CheckResult {
    let mut res = CheckResult {
        base_url: String::new(),
        url: String::new(),
        models_url: String::new(),
        reachable: false,
        server_guess: None,
        server_mismatch: false,
        needs_key: false,
        model_count: None,
        models: vec![],
        latency_ms: None,
        warnings: vec![],
        error: None,
    };
    let base = match endpoint::self_hosted_base(&req.server, req.location, &req.host) {
        Ok(b) => b,
        Err(mut e) => {
            e.server = Some(req.server.clone());
            e.location = Some(req.location.as_str().into());
            res.error = Some(e);
            return res;
        }
    };
    let spec = endpoint::EndpointSpec {
        kind: ProviderKind::OpenaiCompat,
        server: Some(&req.server),
        location: Some(req.location),
        api_path: None,
    };
    let resolved = match endpoint::resolve(&base, spec) {
        Ok(r) => r,
        Err(e) => {
            res.error = Some(e);
            return res;
        }
    };
    res.base_url = resolved.base_url.clone();
    res.url = resolved.chat_url.clone();
    res.models_url = resolved.models_url.clone();
    res.warnings = resolved.warnings.clone();
    let ctx = |mut i: ProviderErrorInfo| {
        i.server = Some(req.server.clone());
        i.location = Some(req.location.as_str().into());
        i
    };

    let client = common::meta_client();
    let key = req.api_key.as_deref();
    let start = Instant::now();
    let rb = bearer(client.get(&resolved.models_url), key).timeout(LIST_TIMEOUT);
    let models_json = match send_checked(rb).await {
        Ok(resp) => {
            res.reachable = true;
            res.latency_ms = Some(start.elapsed().as_millis() as u64);
            match resp.json::<Value>().await {
                Ok(v) => Some(v),
                Err(e) => {
                    res.error = Some(ctx(ProviderError::Decode(e.to_string()).info()));
                    None
                }
            }
        }
        Err(ProviderError::Auth { status, body }) => {
            res.reachable = true;
            res.latency_ms = Some(start.elapsed().as_millis() as u64);
            if key.is_none_or(str::is_empty) {
                res.needs_key = true;
                res.error = Some(ctx(ProviderErrorInfo::new(ErrorCode::NeedsKey)
                    .with_status(status)
                    .with_detail(body)));
            } else {
                res.error = Some(ctx(ProviderError::Auth { status, body }.info()));
            }
            None
        }
        Err(e @ ProviderError::Network(_)) => {
            res.error = Some(ctx(e.info()));
            return res;
        }
        Err(e) => {
            // The server answered, just not with a model list (wrong path / server type).
            res.reachable = true;
            res.latency_ms = Some(start.elapsed().as_millis() as u64);
            res.error = Some(ctx(e.info()));
            None
        }
    };
    if let Some(v) = &models_json {
        let ids: Vec<String> = v
            .get("data")
            .or_else(|| v.get("models"))
            .and_then(|d| d.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|m| {
                        m.get("id")
                            .or_else(|| m.get("name"))
                            .and_then(|x| x.as_str())
                            .map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();
        res.model_count = Some(ids.len());
        res.models = ids.into_iter().take(50).collect();
        if res.model_count == Some(0) {
            res.warnings.push(warning(
                "no_models",
                "The server is running but has no models; download or load one first.",
            ));
        }
    }
    if res.reachable && req.location != Location::Cloud {
        let root = resolved
            .native_url
            .clone()
            .unwrap_or_else(|| resolved.base_url.clone());
        res.server_guess = fingerprint(&client, &root, models_json.as_ref(), key).await;
        match res.server_guess.as_deref() {
            Some(g) if g != req.server => {
                if req.server != "openai-compatible" {
                    res.server_mismatch = true;
                }
                let name = servers::spec(g).map(|s| s.name).unwrap_or(g);
                res.warnings.push(warning(
                    "server_mismatch",
                    format!("This address looks like {name}."),
                ));
            }
            None if has_fingerprint(&req.server) => {
                let name = servers::spec(&req.server)
                    .map(|s| s.name)
                    .unwrap_or(&req.server);
                res.warnings.push(warning("server_unconfirmed", format!("The server answers like an OpenAI-compatible server, but it does not identify as {name}.")));
            }
            _ => {}
        }
    }
    if req.location == Location::Lan && req.server == "ollama" && !res.reachable {
        res.warnings.push(warning("ollama_host_hint", "On the other computer set OLLAMA_HOST=0.0.0.0:11434 so Ollama accepts network connections."));
    }
    res
}

/// Server types with a positive fingerprint.
fn has_fingerprint(server: &str) -> bool {
    matches!(
        server,
        "ollama"
            | "lmstudio"
            | "koboldcpp"
            | "localai"
            | "lemonade"
            | "docker"
            | "llamacpp"
            | "vllm"
            | "sglang"
            | "textgen"
    )
}

async fn probe(client: &reqwest::Client, url: String, key: Option<&str>) -> Option<(u16, String)> {
    let rb = bearer(client.get(&url), key).timeout(PROBE_TIMEOUT);
    let resp = rb.send().await.ok()?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    Some((status, body))
}

fn ok_json(p: &Option<(u16, String)>) -> Option<Value> {
    match p {
        Some((200..=299, body)) => serde_json::from_str(body).ok(),
        _ => None,
    }
}

/// Recognise the server type from its responses (appendix A).
pub async fn fingerprint(
    client: &reqwest::Client,
    root: &str,
    models: Option<&Value>,
    key: Option<&str>,
) -> Option<String> {
    let root = root.trim_end_matches('/');
    let u = |p: &str| format!("{root}{p}");
    let (r_root, r_lms, r_kobold, r_localai, r_lemonade, r_docker, r_health, r_textgen) = futures::join!(
        probe(client, u("/"), key),
        probe(client, u("/api/v1/models"), key),
        probe(client, u("/api/extra/version"), key),
        probe(client, u("/.well-known/localai.json"), key),
        probe(client, u("/api/v1/health"), key),
        probe(client, u("/engines/v1/models"), key),
        probe(client, u("/health"), key),
        probe(client, u("/v1/internal/model/info"), key),
    );
    if matches!(&r_root, Some((200, b)) if b.contains("Ollama is running")) {
        return Some("ollama".into());
    }
    let lms_items = ok_json(&r_lms).and_then(|v| {
        v.get("models")
            .or_else(|| v.get("data"))
            .and_then(|m| m.as_array())
            .cloned()
    });
    if lms_items
        .as_ref()
        .is_some_and(|a| a.iter().any(|m| m.get("max_context_length").is_some()))
    {
        return Some("lmstudio".into());
    }
    if ok_json(&r_kobold).is_some_and(|v| v.get("result").is_some()) {
        return Some("koboldcpp".into());
    }
    if ok_json(&r_localai).is_some() {
        return Some("localai".into());
    }
    if ok_json(&r_lemonade).is_some_and(|v| v.get("model_loaded").is_some()) {
        return Some("lemonade".into());
    }
    if ok_json(&r_docker).is_some_and(|v| v.get("data").is_some()) {
        return Some("docker".into());
    }
    let owned: Vec<String> = models
        .and_then(|v| v.get("data"))
        .and_then(|d| d.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    m.get("owned_by")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_ascii_lowercase())
                })
                .collect()
        })
        .unwrap_or_default();
    for (needle, id) in [
        ("llamacpp", "llamacpp"),
        ("vllm", "vllm"),
        ("sglang", "sglang"),
    ] {
        if owned.iter().any(|o| o == needle) {
            return Some(id.into());
        }
    }
    if ok_json(&r_textgen).is_some() {
        return Some("textgen".into());
    }
    let listed = models
        .and_then(|v| v.get("data"))
        .and_then(|d| d.as_array());
    let health_ok = matches!(&r_health, Some((200, _)));
    if health_ok
        && listed.is_some_and(|a| !a.is_empty() && a.iter().all(|m| m.get("owned_by").is_none()))
    {
        return Some("mlx-lm".into());
    }
    None
}

// ───────────────────────────────────────────────────────── native metadata

/// Fill `models` (from `/v1/models`) with what the server's native API says:
/// configured vs maximum context, loaded state, capabilities. Prices are 0
/// on this computer / the LAN and unknown (`None`) on Ollama Cloud.
pub async fn enrich_native(cfg: &ProviderConfig, api_key: Option<&str>, models: &mut [ModelInfo]) {
    let Some(server) = cfg.server.as_deref() else {
        return;
    };
    let spec = endpoint::EndpointSpec::for_provider(cfg);
    let Some(root) = endpoint::native_root(&cfg.base_url, spec) else {
        return;
    };
    let client = common::meta_client();
    let cloud = cfg.location == Some(Location::Cloud);
    let read = async {
        match server {
            "ollama" => ollama(&client, &root, api_key, cloud, models).await,
            "lmstudio" => lmstudio(&client, &root, api_key, models).await,
            "llamacpp" => llamacpp(&client, &root, api_key, models).await,
            "lemonade" => lemonade(&client, &root, api_key, models).await,
            "koboldcpp" => koboldcpp(&client, &root, api_key, models).await,
            _ => {}
        }
    };
    if tokio::time::timeout(LIST_TIMEOUT, read).await.is_err() {
        tracing::info!(server, "native model metadata timed out");
    }
    for m in models.iter_mut() {
        if cloud {
            m.input_price_per_mtok = None;
            m.output_price_per_mtok = None;
        } else {
            m.input_price_per_mtok = Some(0.0);
            m.output_price_per_mtok = Some(0.0);
        }
        if m.verified.is_none() {
            m.verified = Some(m.supports_tools.is_some());
        }
    }
}

async fn get_json(client: &reqwest::Client, url: String, key: Option<&str>) -> Option<Value> {
    let resp = send_checked(bearer(client.get(url), key).timeout(LIST_TIMEOUT))
        .await
        .ok()?;
    resp.json().await.ok()
}

/// Ollama `/api/show` + `/api/ps`.
async fn ollama(
    client: &reqwest::Client,
    root: &str,
    key: Option<&str>,
    cloud: bool,
    models: &mut [ModelInfo],
) {
    let ps = if cloud {
        None
    } else {
        get_json(client, format!("{root}/api/ps"), key).await
    };
    let mut running: HashMap<String, Option<u64>> = HashMap::new();
    for m in ps
        .as_ref()
        .and_then(|v| v.get("models"))
        .and_then(|m| m.as_array())
        .into_iter()
        .flatten()
    {
        let ctx = m.get("context_length").and_then(|x| x.as_u64());
        for k in ["name", "model"] {
            if let Some(n) = m.get(k).and_then(|x| x.as_str()) {
                running.insert(n.to_string(), ctx);
            }
        }
    }
    let names: Vec<String> = models.iter().take(MAX_SHOW).map(|m| m.id.clone()).collect();
    let shows: HashMap<String, Value> = futures::stream::iter(names)
        .map(|name| async move {
            let rb = bearer(client.post(format!("{root}/api/show")), key)
                .json(&json!({"model": name}))
                .timeout(LIST_TIMEOUT);
            let v = match send_checked(rb).await {
                Ok(r) => r.json::<Value>().await.ok(),
                Err(_) => None,
            };
            (name, v)
        })
        .buffer_unordered(6)
        .filter_map(|(n, v)| async move { v.map(|v| (n, v)) })
        .collect()
        .await;
    for m in models.iter_mut() {
        if let Some(show) = shows.get(&m.id) {
            apply_ollama_show(m, show, cloud);
        }
        if let Some(ctx) = running.get(&m.id).copied() {
            m.loaded = Some(true);
            if let Some(c) = ctx {
                m.context_window = Some(c);
                m.context_source = Some("loaded".into());
            }
        } else if !cloud && shows.contains_key(&m.id) {
            m.loaded = Some(false);
        }
    }
}

/// Apply one `/api/show` answer.
pub fn apply_ollama_show(m: &mut ModelInfo, show: &Value, cloud: bool) {
    let caps: Vec<&str> = show
        .get("capabilities")
        .and_then(|c| c.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
        .unwrap_or_default();
    if caps.contains(&"embedding") && !caps.contains(&"completion") {
        m.kind = Some(ModelKind::Embedding);
    }
    if !caps.is_empty() {
        m.supports_tools = Some(caps.contains(&"tools"));
        m.supports_images = Some(caps.contains(&"vision"));
        let thinking = caps.contains(&"thinking");
        m.supports_reasoning = Some(thinking);
        m.reasoning = Some(if !thinking {
            ReasoningCaps::default()
        } else if m.id.to_ascii_lowercase().contains("gpt-oss") {
            // gpt-oss: graded effort, cannot be switched off.
            ReasoningCaps {
                levels: vec![Effort::Low, Effort::Medium, Effort::High],
                ..Default::default()
            }
        } else {
            ReasoningCaps {
                levels: vec![Effort::Off, Effort::Medium],
                ..Default::default()
            }
        });
        m.verified = Some(true);
    }
    let train = show
        .get("model_info")
        .and_then(|i| i.as_object())
        .and_then(|o| {
            o.iter()
                .find(|(k, _)| k.ends_with(".context_length"))
                .and_then(|(_, v)| v.as_u64())
        });
    let num_ctx = show
        .get("parameters")
        .and_then(|p| p.as_str())
        .and_then(|p| {
            p.lines().find_map(|l| {
                let mut it = l.split_whitespace();
                (it.next() == Some("num_ctx"))
                    .then(|| it.next().and_then(|n| n.parse::<u64>().ok()))
                    .flatten()
            })
        });
    m.context_max = train;
    if let Some(n) = num_ctx {
        m.context_window = Some(n);
        m.context_source = Some("configured".into());
    } else if cloud {
        m.context_window = train;
        m.context_source = train.map(|_| "server".into());
    } else {
        m.context_window =
            Some(train.map_or(SERVER_DEFAULT_CONTEXT, |t| t.min(SERVER_DEFAULT_CONTEXT)));
        m.context_source = Some("server_default".into());
    }
    if let Some(d) = show.get("details") {
        if m.name.is_none() {
            if let Some(ps) = d.get("parameter_size").and_then(|x| x.as_str()) {
                m.name = Some(format!("{} ({ps})", m.id));
            }
        }
    }
}

/// LM Studio `/api/v1/models` (0.4+) or `/api/v0/models`.
async fn lmstudio(
    client: &reqwest::Client,
    root: &str,
    key: Option<&str>,
    models: &mut [ModelInfo],
) {
    let v = match get_json(client, format!("{root}/api/v1/models"), key).await {
        Some(v) => v,
        None => match get_json(client, format!("{root}/api/v0/models"), key).await {
            Some(v) => v,
            None => return,
        },
    };
    let items = v
        .get("models")
        .or_else(|| v.get("data"))
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default();
    for m in models.iter_mut() {
        let Some(it) = items.iter().find(|x| {
            ["key", "id", "model_key"]
                .iter()
                .any(|k| x.get(*k).and_then(|v| v.as_str()) == Some(m.id.as_str()))
        }) else {
            continue;
        };
        apply_lmstudio(m, it);
    }
}

pub fn apply_lmstudio(m: &mut ModelInfo, it: &Value) {
    let max = it.get("max_context_length").and_then(|x| x.as_u64());
    let loaded_ctx = it
        .get("loaded_instances")
        .and_then(|l| l.as_array())
        .and_then(|a| a.first())
        .and_then(|i| i.pointer("/config/context_length"))
        .and_then(|x| x.as_u64())
        .or_else(|| it.get("loaded_context_length").and_then(|x| x.as_u64()));
    let loaded = it
        .get("loaded_instances")
        .and_then(|l| l.as_array())
        .map(|a| !a.is_empty())
        .or_else(|| {
            it.get("state")
                .and_then(|s| s.as_str())
                .map(|s| s == "loaded")
        });
    m.context_max = max;
    m.loaded = loaded;
    if let Some(c) = loaded_ctx {
        m.context_window = Some(c);
        m.context_source = Some("loaded".into());
    } else {
        m.context_window =
            Some(max.map_or(SERVER_DEFAULT_CONTEXT, |x| x.min(SERVER_DEFAULT_CONTEXT)));
        m.context_source = Some("server_default".into());
    }
    if let Some(n) = it.get("display_name").and_then(|x| x.as_str()) {
        m.name = Some(n.to_string());
    }
    // "embedding" (0.4+) or "embeddings" (v0).
    if it.get("type").and_then(|t| t.as_str()).is_some_and(|t| t.starts_with("embedding")) {
        m.kind = Some(ModelKind::Embedding);
    }
    match it.get("capabilities") {
        Some(Value::Object(c)) => {
            m.supports_images = c.get("vision").and_then(|x| x.as_bool());
            m.supports_tools = c.get("trained_for_tool_use").and_then(|x| x.as_bool());
            let reasoning = c.get("reasoning").cloned().unwrap_or(Value::Null);
            let opts: Vec<Effort> = reasoning
                .pointer("/allowed_options")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().and_then(Effort::from_api_str))
                        .collect()
                })
                .unwrap_or_default();
            if c.get("reasoning").is_some_and(|r| !r.is_null()) {
                m.supports_reasoning = Some(true);
                let mut levels = opts;
                levels.sort();
                levels.dedup();
                m.reasoning = Some(ReasoningCaps {
                    levels,
                    default: reasoning
                        .pointer("/default")
                        .and_then(|x| x.as_str())
                        .and_then(Effort::from_api_str),
                    ..Default::default()
                });
            } else {
                m.supports_reasoning = Some(false);
                m.reasoning = Some(ReasoningCaps::default());
            }
            m.verified = Some(true);
        }
        Some(Value::Array(a)) => {
            let caps: Vec<&str> = a.iter().filter_map(|x| x.as_str()).collect();
            m.supports_tools = Some(caps.contains(&"tool_use"));
            m.supports_images = Some(it.get("type").and_then(|t| t.as_str()) == Some("vlm"));
            m.verified = Some(true);
        }
        _ => {}
    }
}

/// llama.cpp `/props` (+ `/v1/models` `meta.n_ctx_train`).
async fn llamacpp(
    client: &reqwest::Client,
    root: &str,
    key: Option<&str>,
    models: &mut [ModelInfo],
) {
    let (props, list) = futures::join!(
        get_json(client, format!("{root}/props"), key),
        get_json(client, format!("{root}/v1/models"), key)
    );
    let Some(props) = props else { return };
    let train_of = |id: &str| -> Option<u64> {
        list.as_ref()?
            .get("data")?
            .as_array()?
            .iter()
            .find(|m| m.get("id").and_then(|x| x.as_str()) == Some(id))?
            .pointer("/meta/n_ctx_train")?
            .as_u64()
    };
    for m in models.iter_mut() {
        let train = train_of(&m.id);
        apply_llamacpp_props(m, &props, train);
    }
}

pub fn apply_llamacpp_props(m: &mut ModelInfo, props: &Value, n_ctx_train: Option<u64>) {
    let n_ctx = props.get("n_ctx").and_then(|x| x.as_u64()).or_else(|| {
        props
            .pointer("/default_generation_settings/n_ctx")
            .and_then(|x| x.as_u64())
    });
    if let Some(c) = n_ctx {
        m.context_window = Some(c);
        m.context_source = Some("configured".into());
    }
    m.context_max = n_ctx_train.or_else(|| props.get("n_ctx_train").and_then(|x| x.as_u64()));
    if let Some(v) = props
        .pointer("/modalities/vision")
        .and_then(|x| x.as_bool())
    {
        m.supports_images = Some(v);
    }
    if let Some(t) = props
        .pointer("/chat_template_caps/supports_tools")
        .and_then(|x| x.as_bool())
    {
        m.supports_tools = Some(t);
        m.verified = Some(true);
    }
    let levels: Vec<Effort> = props
        .get("reasoning_effort_levels")
        .or_else(|| props.pointer("/chat_template_caps/reasoning_effort_levels"))
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().and_then(Effort::from_api_str))
                .collect()
        })
        .unwrap_or_default();
    if !levels.is_empty() {
        let mut levels = levels;
        levels.sort();
        levels.dedup();
        m.supports_reasoning = Some(true);
        m.reasoning = Some(ReasoningCaps {
            levels,
            ..Default::default()
        });
    }
}

/// Lemonade `/api/v1/models`: `context_length`, `max_context_window`, `labels[]`.
async fn lemonade(
    client: &reqwest::Client,
    root: &str,
    key: Option<&str>,
    models: &mut [ModelInfo],
) {
    let Some(v) = get_json(client, format!("{root}/api/v1/models"), key).await else {
        return;
    };
    let items = v
        .get("data")
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();
    for m in models.iter_mut() {
        if let Some(it) = items
            .iter()
            .find(|x| x.get("id").and_then(|v| v.as_str()) == Some(m.id.as_str()))
        {
            apply_lemonade(m, it);
        }
    }
}

pub fn apply_lemonade(m: &mut ModelInfo, it: &Value) {
    if let Some(c) = it.get("context_length").and_then(|x| x.as_u64()) {
        m.context_window = Some(c);
        m.context_source = Some("configured".into());
    }
    m.context_max = it.get("max_context_window").and_then(|x| x.as_u64());
    if let Some(labels) = it.get("labels").and_then(|l| l.as_array()) {
        let l: Vec<&str> = labels.iter().filter_map(|x| x.as_str()).collect();
        m.kind = l.iter().find_map(|x| match *x {
            "embeddings" => Some(ModelKind::Embedding),
            "reranking" => Some(ModelKind::Rerank),
            "transcription" => Some(ModelKind::Transcription),
            "tts" => Some(ModelKind::Speech),
            "image" => Some(ModelKind::Image),
            _ => None,
        });
        m.supports_tools = Some(l.iter().any(|x| x.contains("tool")));
        m.supports_images = Some(l.contains(&"vision"));
        let r = l.contains(&"reasoning");
        m.supports_reasoning = Some(r);
        m.verified = Some(true);
    }
}

/// KoboldCpp `/api/extra/true_max_context_length`.
async fn koboldcpp(
    client: &reqwest::Client,
    root: &str,
    key: Option<&str>,
    models: &mut [ModelInfo],
) {
    let Some(v) = get_json(
        client,
        format!("{root}/api/extra/true_max_context_length"),
        key,
    )
    .await
    else {
        return;
    };
    if let Some(n) = v.get("value").and_then(|x| x.as_u64()) {
        for m in models.iter_mut() {
            m.context_window = Some(n);
            m.context_source = Some("configured".into());
        }
    }
}

//! Models.dev model catalog: context window, output limit, capabilities, prices.
//!
//! ## Usage (agent core / `Engine`)
//! ```ignore
//! use prism_engine::provider::ModelCatalog;
//!
//! // Process-wide, loaded once (fetch → cache → stale cache → built-in table).
//! let catalog = ModelCatalog::shared().await;
//!
//! // `Engine::model_info(provider_id, model)`:
//! let info = catalog.lookup_for(provider_id, &provider_cfg, model);   // applies cfg.context_windows
//!
//! // `Engine::list_models(provider_id)`: enrich what the endpoint returned.
//! let models = catalog.enrich(provider_id, &provider_cfg, provider.list_models().await?);
//!
//! // Lower level: hint can be a models.dev provider id ("alibaba"), an alias
//! // ("qwen", "dashscope", "claude"...) or None (search every provider).
//! let info = catalog.lookup(Some("qwen"), "qwen4-max");
//! ```
//!
//! Data source: `https://models.dev/api.json`, cached at
//! `$PRISM_HOME/cache/models-dev.json` with a 24h TTL. When offline, a stale
//! cache is used; when there is no cache at all, only the small built-in table
//! (common Qwen / DeepSeek / GLM / Kimi models) is available.
//!
//! Lookup order: hinted provider exact id → any provider with the same id
//! (preferring the model's first-party provider, else the most common context
//! size) → same with date/`:variant` suffix stripped → built-in table (longest
//! prefix). The returned `ModelInfo.id` is the requested id, and `provider_id`
//! is the hint when given.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use prism_config::ProviderConfig;
use prism_protocol::{Effort, ModelInfo, ReasoningCaps};
use serde_json::Value;


use super::common::host_of;

pub const MODELS_DEV_URL: &str = "https://models.dev/api.json";
pub const CACHE_TTL: Duration = Duration::from_secs(24 * 3600);
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Default, Clone)]
pub struct ModelCatalog {
    /// models.dev provider id → model id → info
    providers: HashMap<String, HashMap<String, ModelInfo>>,
    /// normalized model id → [(provider id, info)]
    by_model: HashMap<String, Vec<(String, ModelInfo)>>,
    /// Where the data came from (for diagnostics).
    source: CatalogSource,
    /// Normalised API base URL → models.dev provider id (exact endpoint match,
    /// e.g. DashScope's Token Plan URL → "alibaba-token-plan").
    api_urls: HashMap<String, String>,
}

/// `https://Host/Path/` → `host/path` (scheme, case and trailing slash ignored).
fn norm_url(u: &str) -> String {
    let u = u.trim().trim_end_matches('/');
    let u = u.split_once("://").map_or(u, |(_, r)| r);
    u.to_ascii_lowercase()
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum CatalogSource {
    /// Built-in table only.
    #[default]
    Builtin,
    /// Fresh download.
    Network,
    /// Cache within TTL.
    Cache,
    /// Expired cache used because the download failed.
    StaleCache,
}

static SHARED: tokio::sync::OnceCell<Arc<ModelCatalog>> = tokio::sync::OnceCell::const_new();

impl ModelCatalog {
    /// Process-wide catalog, loaded on first use.
    pub async fn shared() -> Arc<ModelCatalog> {
        SHARED.get_or_init(|| async { Arc::new(ModelCatalog::load().await) }).await.clone()
    }

    /// Default cache file: `$PRISM_HOME/cache/models-dev.json`.
    pub fn cache_path() -> PathBuf {
        prism_config::prism_home().join("cache").join("models-dev.json")
    }

    /// Load using the default cache path (never fails; falls back to built-ins).
    pub async fn load() -> Self {
        Self::load_with(&Self::cache_path(), MODELS_DEV_URL).await
    }

    /// Load with explicit cache path and URL (tests).
    pub async fn load_with(cache: &Path, url: &str) -> Self {
        let fresh = std::fs::metadata(cache)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .map(|age| age < CACHE_TTL)
            .unwrap_or(false);
        if fresh {
            if let Some(c) = Self::from_cache_file(cache, CatalogSource::Cache) {
                return c;
            }
        }
        match fetch(url).await {
            Ok(text) => match Self::from_json(&text) {
                Ok(mut c) => {
                    c.source = CatalogSource::Network;
                    if let Err(e) = write_atomic(cache, &text) {
                        tracing::warn!(error = %e, path = %cache.display(), "could not write models.dev cache");
                    }
                    return c;
                }
                Err(e) => tracing::warn!(error = %e, "models.dev response did not parse"),
            },
            Err(e) => tracing::info!(error = %e, "models.dev fetch failed; trying cache"),
        }
        Self::from_cache_file(cache, CatalogSource::StaleCache).unwrap_or_else(Self::builtin)
    }

    fn from_cache_file(path: &Path, source: CatalogSource) -> Option<Self> {
        let text = std::fs::read_to_string(path).ok()?;
        match Self::from_json(&text) {
            Ok(mut c) => {
                c.source = source;
                Some(c)
            }
            Err(e) => {
                tracing::warn!(error = %e, "corrupt models.dev cache");
                None
            }
        }
    }

    /// Catalog with only the built-in table.
    pub fn builtin() -> Self {
        Self::default()
    }

    /// Parse a models.dev `api.json` document.
    pub fn from_json(text: &str) -> Result<Self, serde_json::Error> {
        let doc: Value = serde_json::from_str(text)?;
        let mut cat = ModelCatalog::default();
        let Some(obj) = doc.as_object() else { return Ok(cat) };
        for (pid, p) in obj {
            if let Some(api) = p.get("api").and_then(|a| a.as_str()).filter(|a| !a.is_empty()) {
                cat.api_urls.insert(norm_url(api), pid.clone());
            }
            let Some(models) = p.get("models").and_then(|m| m.as_object()) else { continue };
            let mut map = HashMap::with_capacity(models.len());
            for (mid, m) in models {
                let info = parse_model(pid, mid, m);
                cat.by_model.entry(normalize(mid)).or_default().push((pid.clone(), info.clone()));
                map.insert(mid.clone(), info);
            }
            cat.providers.insert(pid.clone(), map);
        }
        for v in cat.by_model.values_mut() {
            v.sort_by(|a, b| a.0.cmp(&b.0));
        }
        Ok(cat)
    }

    pub fn source(&self) -> CatalogSource {
        self.source
    }

    pub fn is_empty(&self) -> bool {
        self.providers.is_empty()
    }

    /// Look up a model. `provider_hint` may be a models.dev provider id, an alias
    /// (e.g. "qwen", "dashscope", "claude") or None.
    pub fn lookup(&self, provider_hint: Option<&str>, model_id: &str) -> Option<ModelInfo> {
        let hinted = provider_hint.map(|h| self.resolve_hint(h)).unwrap_or_default();
        let found = self.lookup_inner(&hinted, model_id).or_else(|| builtin_lookup(model_id));
        found.map(|mut info| {
            info.id = model_id.to_string();
            if let Some(h) = provider_hint {
                info.provider_id = Some(h.to_string());
            }
            info
        })
    }

    /// Lookup for a configured provider: derives hints from the provider id and
    /// base URL host, and applies `cfg.context_windows` overrides (which also
    /// yields a result for models unknown to the catalog).
    pub fn lookup_for(&self, provider_id: &str, cfg: &ProviderConfig, model_id: &str) -> Option<ModelInfo> {
        // The catalog entry for exactly this endpoint comes first: the same model
        // is offered with different limits and reasoning controls by each host.
        let mut hints: Vec<String> = self.api_urls.get(&norm_url(&cfg.base_url)).cloned().into_iter().collect();
        for h in self.resolve_hint(provider_id) {
            if !hints.contains(&h) {
                hints.push(h);
            }
        }
        for h in host_hints(&cfg.base_url) {
            if !hints.iter().any(|x| x == h) {
                hints.push(h.to_string());
            }
        }
        let mut info = self.lookup_inner(&hints, model_id).or_else(|| builtin_lookup(model_id));
        if let Some(i) = info.as_mut() {
            if i.reasoning.is_none() && i.supports_reasoning != Some(false) {
                i.reasoning = builtin_reasoning(model_id);
            }
        }
        if let Some(ctx) = cfg.context_windows.get(model_id) {
            let i = info.get_or_insert_with(ModelInfo::default);
            i.context_window = Some(*ctx);
        }
        info.map(|mut i| {
            i.id = model_id.to_string();
            i.provider_id = Some(provider_id.to_string());
            i
        })
    }

    /// Fill missing fields of models returned by an endpoint from the catalog.
    pub fn enrich(&self, provider_id: &str, cfg: &ProviderConfig, models: Vec<ModelInfo>) -> Vec<ModelInfo> {
        models
            .into_iter()
            .map(|m| match self.lookup_for(provider_id, cfg, &m.id) {
                Some(c) => {
                    let override_ctx = cfg.context_windows.get(&m.id).copied();
                    ModelInfo {
                        id: m.id,
                        name: m.name.or(c.name),
                        provider_id: Some(provider_id.to_string()),
                        context_window: override_ctx.or(m.context_window).or(c.context_window),
                        max_output_tokens: m.max_output_tokens.or(c.max_output_tokens),
                        supports_tools: m.supports_tools.or(c.supports_tools),
                        supports_reasoning: m.supports_reasoning.or(c.supports_reasoning),
                        supports_images: m.supports_images.or(c.supports_images),
                        input_price_per_mtok: m.input_price_per_mtok.or(c.input_price_per_mtok),
                        output_price_per_mtok: m.output_price_per_mtok.or(c.output_price_per_mtok),
                        reasoning: m.reasoning.or(c.reasoning),
                        outputs_image: m.outputs_image.or(c.outputs_image),
                    }
                }
                None => m,
            })
            .collect()
    }

    fn resolve_hint(&self, hint: &str) -> Vec<String> {
        let h = hint.to_ascii_lowercase();
        let mut out = Vec::new();
        if self.providers.contains_key(&h) {
            out.push(h.clone());
        }
        for (alias, targets) in PROVIDER_ALIASES {
            if h.contains(alias) {
                for t in *targets {
                    if !out.iter().any(|x| x == t) {
                        out.push(t.to_string());
                    }
                }
            }
        }
        out
    }

    fn lookup_inner(&self, hints: &[String], model_id: &str) -> Option<ModelInfo> {
        for h in hints {
            if let Some(m) = self.providers.get(h).and_then(|p| p.get(model_id)) {
                return Some(m.clone());
            }
        }
        let n = normalize(model_id);
        for key in [n.clone(), strip_suffixes(&n)] {
            if let Some(cands) = self.by_model.get(&key) {
                if let Some(c) = pick(cands, hints, &key) {
                    return Some(c);
                }
            }
        }
        None
    }
}

/// Hint substring → models.dev provider ids.
const PROVIDER_ALIASES: &[(&str, &[&str])] = &[
    ("qwen", &["alibaba", "alibaba-cn"]),
    ("dashscope", &["alibaba", "alibaba-cn"]),
    ("aliyun", &["alibaba", "alibaba-cn"]),
    ("alibaba", &["alibaba", "alibaba-cn"]),
    ("bailian", &["alibaba", "alibaba-cn"]),
    ("openai", &["openai"]),
    ("anthropic", &["anthropic"]),
    ("claude", &["anthropic"]),
    ("gemini", &["google"]),
    ("google", &["google"]),
    ("deepseek", &["deepseek"]),
    ("zhipu", &["zhipuai", "zai"]),
    ("glm", &["zhipuai", "zai"]),
    ("bigmodel", &["zhipuai"]),
    ("moonshot", &["moonshotai", "moonshotai-cn"]),
    ("kimi", &["moonshotai", "moonshotai-cn"]),
    ("openrouter", &["openrouter"]),
    ("xai", &["xai"]),
    ("grok", &["xai"]),
    ("mistral", &["mistral"]),
    ("groq", &["groq"]),
];

fn host_hints(base_url: &str) -> Vec<&'static str> {
    let h = host_of(base_url);
    let mut v = Vec::new();
    let mut add = |cond: bool, ids: &[&'static str]| {
        if cond {
            v.extend_from_slice(ids);
        }
    };
    add(h.contains("aliyuncs") || h.contains("dashscope"), &["alibaba", "alibaba-cn"]);
    add(h.ends_with("openai.com"), &["openai"]);
    add(h.ends_with("anthropic.com"), &["anthropic"]);
    add(h.contains("googleapis"), &["google"]);
    add(h.ends_with("deepseek.com"), &["deepseek"]);
    add(h.contains("bigmodel.cn"), &["zhipuai"]);
    add(h.ends_with("z.ai"), &["zai"]);
    add(h.contains("moonshot"), &["moonshotai"]);
    add(h.ends_with("openrouter.ai"), &["openrouter"]);
    add(h.ends_with("x.ai"), &["xai"]);
    v
}

/// First-party provider for a model family (preferred when many resellers list it).
fn canonical_providers(model: &str) -> &'static [&'static str] {
    let m = model;
    if m.starts_with("qwen") || m.starts_with("qwq") {
        &["alibaba", "alibaba-cn"]
    } else if m.starts_with("deepseek") {
        &["deepseek"]
    } else if m.starts_with("glm") {
        &["zhipuai", "zai"]
    } else if m.starts_with("claude") {
        &["anthropic"]
    } else if m.starts_with("gpt-") || m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4") {
        &["openai"]
    } else if m.starts_with("gemini") {
        &["google"]
    } else if m.starts_with("kimi") {
        &["moonshotai"]
    } else if m.starts_with("grok") {
        &["xai"]
    } else if m.starts_with("mistral") || m.starts_with("codestral") || m.starts_with("devstral") {
        &["mistral"]
    } else {
        &[]
    }
}

fn pick(cands: &[(String, ModelInfo)], hints: &[String], model: &str) -> Option<ModelInfo> {
    for h in hints.iter().map(|s| s.as_str()).chain(canonical_providers(model).iter().copied()) {
        if let Some((_, m)) = cands.iter().find(|(p, _)| p == h) {
            return Some(m.clone());
        }
    }
    // Most common context window among resellers (ties → larger), first provider by id.
    let mut counts: HashMap<u64, usize> = HashMap::new();
    for (_, m) in cands {
        if let Some(c) = m.context_window {
            *counts.entry(c).or_default() += 1;
        }
    }
    let best_ctx = counts.into_iter().max_by(|a, b| a.1.cmp(&b.1).then(a.0.cmp(&b.0))).map(|(c, _)| c);
    cands
        .iter()
        .find(|(_, m)| best_ctx.is_none() || m.context_window == best_ctx)
        .map(|(_, m)| m.clone())
}

/// Lowercase, drop `vendor/` path prefixes.
fn normalize(id: &str) -> String {
    id.rsplit('/').next().unwrap_or(id).to_ascii_lowercase()
}

/// Drop `:variant` and trailing date stamps (`-20250929`, `-2025-09-29`, `-0731`, `-latest`).
fn strip_suffixes(id: &str) -> String {
    let mut s = id.split(':').next().unwrap_or(id).to_string();
    loop {
        let before = s.clone();
        if let Some(stripped) = s.strip_suffix("-latest") {
            s = stripped.to_string();
        }
        if let Some(pos) = s.rfind('-') {
            let tail = &s[pos + 1..];
            if (tail.len() == 8 || tail.len() == 4 || tail.len() == 6) && tail.chars().all(|c| c.is_ascii_digit()) {
                s.truncate(pos);
            }
        }
        // -YYYY-MM-DD
        if s.len() > 11 {
            let tail = &s[s.len() - 11..];
            let b = tail.as_bytes();
            if b[0] == b'-' && b[5] == b'-' && b[8] == b'-' && tail.chars().filter(|c| c.is_ascii_digit()).count() == 8 {
                s.truncate(s.len() - 11);
            }
        }
        if s == before {
            return s;
        }
    }
}

fn parse_model(provider_id: &str, model_id: &str, m: &Value) -> ModelInfo {
    let limit = m.get("limit");
    let cost = m.get("cost");
    let images = m
        .get("modalities")
        .and_then(|x| x.get("input"))
        .and_then(|x| x.as_array())
        .map(|a| a.iter().any(|v| v.as_str() == Some("image")));
    ModelInfo {
        id: model_id.to_string(),
        name: m.get("name").and_then(|x| x.as_str()).map(|s| s.to_string()),
        provider_id: Some(provider_id.to_string()),
        context_window: limit.and_then(|l| l.get("context")).and_then(|x| x.as_u64()).filter(|c| *c > 0),
        max_output_tokens: limit.and_then(|l| l.get("output")).and_then(|x| x.as_u64()).filter(|c| *c > 0),
        supports_tools: m.get("tool_call").and_then(|x| x.as_bool()),
        supports_reasoning: m.get("reasoning").and_then(|x| x.as_bool()),
        supports_images: images.or_else(|| m.get("attachment").and_then(|x| x.as_bool())),
        input_price_per_mtok: cost.and_then(|c| c.get("input")).and_then(|x| x.as_f64()),
        output_price_per_mtok: cost.and_then(|c| c.get("output")).and_then(|x| x.as_f64()),
        reasoning: parse_reasoning(m),
        outputs_image: m
            .get("modalities")
            .and_then(|x| x.get("output"))
            .and_then(|x| x.as_array())
            .map(|a| a.iter().any(|v| v.as_str() == Some("image"))),
    }
}

/// models.dev `reasoning_options` → [`ReasoningCaps`]:
/// `{"type":"effort","values":[…]}` gives the levels, `{"type":"toggle"}` (or a
/// "none" value) adds Off, `{"type":"budget_tokens","min","max"}` marks a budget
/// API (graded levels are derived from it when no effort list is given).
/// A model marked `reasoning: false` gets empty levels; no options → `None`.
pub fn parse_reasoning(m: &Value) -> Option<ReasoningCaps> {
    if m.get("reasoning").and_then(|x| x.as_bool()) == Some(false) {
        return Some(ReasoningCaps::default());
    }
    let opts = m.get("reasoning_options")?.as_array()?;
    if opts.is_empty() {
        return None;
    }
    let mut caps = ReasoningCaps::default();
    let mut toggle = false;
    let mut levels: Vec<Effort> = Vec::new();
    for o in opts {
        match o.get("type").and_then(|t| t.as_str()) {
            Some("toggle") => toggle = true,
            Some("effort") => {
                for v in o.get("values").and_then(|v| v.as_array()).into_iter().flatten() {
                    if let Some(e) = v.as_str().and_then(Effort::from_api_str) {
                        if !levels.contains(&e) {
                            levels.push(e);
                        }
                    }
                }
            }
            Some("budget_tokens") => {
                caps.budget = true;
                caps.budget_min = o.get("min").and_then(|x| x.as_u64()).map(|x| x as u32);
                caps.budget_max = o.get("max").and_then(|x| x.as_u64()).map(|x| x as u32);
            }
            _ => {}
        }
    }
    if levels.is_empty() {
        if caps.budget {
            // Graded levels whose default budget fits the model's ceiling.
            levels = [Effort::Low, Effort::Medium, Effort::High, Effort::XHigh, Effort::Max]
                .into_iter()
                .filter(|e| caps.budget_max.is_none_or(|max| e.budget_tokens().unwrap_or(0) <= max))
                .collect();
        } else if toggle {
            levels = vec![Effort::Medium]; // plain on/off
        }
    }
    if toggle && !levels.contains(&Effort::Off) {
        levels.push(Effort::Off);
    }
    levels.sort();
    caps.levels = levels;
    Some(caps)
}

/// Built-in reasoning controls for well-known families when the catalog has no
/// `reasoning_options` (or the model is only in the built-in table).
pub fn builtin_reasoning(model_id: &str) -> Option<ReasoningCaps> {
    use super::anthropic::{thinking_style, ThinkingStyle};
    use Effort::*;
    let id = model_id.to_ascii_lowercase();
    let caps = |levels: &[Effort]| Some(ReasoningCaps { levels: levels.to_vec(), ..Default::default() });
    if id.contains("claude-") {
        return match thinking_style(&id) {
            ThinkingStyle::Adaptive { can_disable: true, .. } => caps(&[Off, Low, Medium, High, XHigh, Max]),
            ThinkingStyle::Adaptive { can_disable: false, .. } => caps(&[Low, Medium, High, XHigh, Max]),
            ThinkingStyle::Budget => Some(ReasoningCaps { levels: vec![Off, Low, Medium, High, XHigh], budget: true, budget_min: Some(1024), ..Default::default() }),
        };
    }
    if id.starts_with("gpt-5.") {
        return caps(&[Off, Low, Medium, High, XHigh]);
    }
    if id.starts_with("gpt-5") {
        return caps(&[Minimal, Low, Medium, High]);
    }
    if id.starts_with("o1") || id.starts_with("o3") || id.starts_with("o4") || id.contains("gpt-oss") {
        return caps(&[Low, Medium, High]);
    }
    if id.starts_with("gemini-3") {
        return caps(&[Low, High]);
    }
    if id.starts_with("gemini-2.5") {
        return if id.contains("pro") { caps(&[Low, Medium, High]) } else { caps(&[Off, Low, Medium, High]) };
    }
    if id.contains("qwen") || id.contains("qwq") {
        return caps(&[Off, Minimal, Low, Medium, High, XHigh, Max]);
    }
    None
}

/// (id prefix, context, max output, reasoning, images)
const BUILTIN: &[(&str, u64, u64, bool, bool)] = &[
    ("qwen4-max", 1_000_000, 131_072, true, true),
    ("qwen3.8-max", 1_000_000, 131_072, true, true),
    ("qwen3.8-flash", 1_000_000, 131_072, true, true),
    ("qwen3.7-max", 1_000_000, 65_536, true, true),
    ("qwen3.7-plus", 1_000_000, 65_536, true, true),
    ("qwen3.7-flash", 1_000_000, 65_536, true, true),
    ("qwen3.6-flash", 1_000_000, 65_536, true, true),
    ("qwen3-max", 262_144, 65_536, true, false),
    ("qwen3-coder-plus", 1_000_000, 65_536, false, false),
    ("qwen3-coder", 262_144, 65_536, false, false),
    ("qwen-plus", 1_000_000, 32_768, true, false),
    ("qwen-flash", 1_000_000, 32_768, true, false),
    ("qwen-turbo", 1_000_000, 16_384, true, false),
    ("qwen-max", 32_768, 8_192, false, false),
    ("deepseek-v4.1", 1_000_000, 384_000, true, false),
    ("deepseek-v4", 1_000_000, 384_000, true, false),
    ("deepseek-chat", 128_000, 8_192, false, false),
    ("deepseek-reasoner", 128_000, 65_536, true, false),
    ("glm-5.3", 1_000_000, 131_072, true, false),
    ("glm-5.2", 1_000_000, 131_072, true, false),
    ("glm-5", 200_000, 131_072, true, false),
    ("glm-4.6", 200_000, 128_000, true, false),
    ("glm-4.5", 128_000, 96_000, true, false),
    ("kimi-k3", 1_048_576, 262_144, true, true),
    ("kimi-k2", 262_144, 32_768, false, false),
];

fn builtin_lookup(model_id: &str) -> Option<ModelInfo> {
    let n = strip_suffixes(&normalize(model_id));
    BUILTIN
        .iter()
        .filter(|(p, ..)| n.starts_with(p))
        .max_by_key(|(p, ..)| p.len())
        .map(|(_, ctx, out, reasoning, images)| ModelInfo {
            id: model_id.to_string(),
            name: None,
            provider_id: None,
            context_window: Some(*ctx),
            max_output_tokens: Some(*out),
            supports_tools: Some(true),
            supports_reasoning: Some(*reasoning),
            supports_images: Some(*images),
            input_price_per_mtok: None,
            output_price_per_mtok: None,
            reasoning: None,
            outputs_image: None,
        })
}

async fn fetch(url: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .user_agent(concat!("prism/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("http {}", resp.status()));
    }
    resp.text().await.map_err(|e| e.to_string())
}

fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = r#"{
      "alibaba": {"id":"alibaba","models":{
        "qwen3.8-max":{"id":"qwen3.8-max","name":"Qwen3.8 Max","reasoning":true,"tool_call":true,
          "modalities":{"input":["text","image"]},"limit":{"context":1000000,"output":65536},"cost":{"input":1.2,"output":6}}}},
      "resellerA": {"id":"resellerA","models":{
        "qwen/qwen4-max":{"id":"qwen/qwen4-max","limit":{"context":1000000,"output":131072}},
        "claude-sonnet-4-5-20250929":{"id":"claude-sonnet-4-5-20250929","limit":{"context":200000,"output":64000}}}},
      "resellerB": {"id":"resellerB","models":{"qwen4-max":{"id":"qwen4-max","limit":{"context":262144,"output":262144}}}},
      "resellerC": {"id":"resellerC","models":{"qwen4-max":{"id":"qwen4-max","limit":{"context":1000000,"output":65536}}}},
      "anthropic": {"id":"anthropic","models":{"claude-sonnet-4-5":{"id":"claude-sonnet-4-5","limit":{"context":1000000,"output":64000},"cost":{"input":3,"output":15}}}}
    }"#;

    #[test]
    fn lookup_paths() {
        let c = ModelCatalog::from_json(DOC).unwrap();
        // alias hint → alibaba
        let m = c.lookup(Some("qwen"), "qwen3.8-max").unwrap();
        assert_eq!(m.context_window, Some(1_000_000));
        assert_eq!(m.input_price_per_mtok, Some(1.2));
        assert_eq!(m.supports_images, Some(true));
        assert_eq!(m.provider_id.as_deref(), Some("qwen"));
        // cross-provider fuzzy: most common context wins (1M ×2 vs 262144 ×1)
        let m = c.lookup(None, "qwen4-max").unwrap();
        assert_eq!(m.context_window, Some(1_000_000));
        assert_eq!(m.id, "qwen4-max");
        // date suffix stripped, canonical provider preferred
        let m = c.lookup(None, "claude-sonnet-4-5-20991231").unwrap();
        assert_eq!(m.input_price_per_mtok, Some(3.0));
        // built-in fallback
        let m = c.lookup(Some("qwen"), "glm-5.3").unwrap();
        assert_eq!(m.context_window, Some(1_000_000));
        let m = ModelCatalog::builtin().lookup(None, "deepseek-v4-pro").unwrap();
        assert_eq!(m.max_output_tokens, Some(384_000));
        assert!(c.lookup(None, "totally-unknown-model").is_none());
    }

    #[test]
    fn suffixes() {
        assert_eq!(strip_suffixes("claude-sonnet-4-5-20250929"), "claude-sonnet-4-5");
        assert_eq!(strip_suffixes("gpt-4o-2024-08-06"), "gpt-4o");
        assert_eq!(strip_suffixes("deepseek-v4-flash-0731"), "deepseek-v4-flash");
        assert_eq!(strip_suffixes("qwen4-max:thinking"), "qwen4-max");
        assert_eq!(strip_suffixes("qwen-plus-latest"), "qwen-plus");
        assert_eq!(strip_suffixes("gpt-5"), "gpt-5");
    }

    #[test]
    fn config_overrides_and_enrich() {
        let c = ModelCatalog::from_json(DOC).unwrap();
        let mut cfg = ProviderConfig {
            base_url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1".into(),
            ..Default::default()
        };
        cfg.context_windows.insert("my-local-model".into(), 32768);
        let m = c.lookup_for("myqwen", &cfg, "qwen3.8-max").unwrap();
        assert_eq!(m.context_window, Some(1_000_000));
        assert_eq!(m.provider_id.as_deref(), Some("myqwen"));
        let m = c.lookup_for("myqwen", &cfg, "my-local-model").unwrap();
        assert_eq!(m.context_window, Some(32768));
        let list = c.enrich(
            "myqwen",
            &cfg,
            vec![ModelInfo { id: "qwen3.8-max".into(), ..Default::default() }, ModelInfo { id: "zzz".into(), ..Default::default() }],
        );
        assert_eq!(list[0].output_price_per_mtok, Some(6.0));
        assert_eq!(list[1].context_window, None);
    }

    #[tokio::test]
    async fn cache_and_offline_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache/models-dev.json");
        // No cache, unreachable URL → built-in only.
        let c = ModelCatalog::load_with(&cache, "http://127.0.0.1:9/api.json").await;
        assert_eq!(c.source(), CatalogSource::Builtin);
        assert!(c.lookup(None, "qwen4-max").is_some());
        // Fresh cache is used without network.
        write_atomic(&cache, DOC).unwrap();
        let c = ModelCatalog::load_with(&cache, "http://127.0.0.1:9/api.json").await;
        assert_eq!(c.source(), CatalogSource::Cache);
        assert_eq!(c.lookup(None, "qwen3.8-max").unwrap().input_price_per_mtok, Some(1.2));
        // Expired cache + offline → stale cache.
        let old = std::fs::File::options().write(true).open(&cache).unwrap();
        old.set_modified(SystemTime::now() - Duration::from_secs(48 * 3600)).unwrap();
        let c = ModelCatalog::load_with(&cache, "http://127.0.0.1:9/api.json").await;
        assert_eq!(c.source(), CatalogSource::StaleCache);
    }
}

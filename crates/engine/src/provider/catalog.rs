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
//! `$PRISM_HOME/cache/models-dev.json` with a 24h TTL. [`ModelCatalog::shared`]
//! never blocks on the network: it starts from the cache (any age) or the
//! small built-in table and refreshes in the background — failed downloads
//! are retried with backoff (30 s doubling to 1 h), successful ones every 24 h
//! (issue #11: an app that starts offline picks the catalog up later).
//!
//! models.dev **v2** provider shards (`experimental/v2.0/providers/<id>.json`)
//! add per-model reasoning capabilities (`capabilities.reasoning`) and wire
//! quirks (`api.chat-completions.compatibility`). They are fetched lazily for
//! the models.dev ids of configured presets ([`ensure_v2`]) and cached under
//! `$PRISM_HOME/cache/models-dev-v2/`.
//!
//! Self-hosted providers on this computer / the LAN are **never** matched
//! against the catalog (no reseller prices or context sizes for a local
//! `deepseek-r1:14b`): their data comes from the server itself.
//!
//! Lookup order: hinted provider exact id → any provider with the same id
//! (preferring the model's first-party provider, else the most common context
//! size) → same with date/`:variant` suffix stripped → built-in table (longest
//! prefix). The returned `ModelInfo.id` is the requested id, and `provider_id`
//! is the hint when given.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::OnceLock;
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
    /// Provider list for the preset "more" group (live models.dev data).
    providers_meta: Vec<prism_config::presets::ModelsDevProvider>,
    /// Normalised model id → newest release date seen (`YYYY-MM-DD`).
    release: HashMap<String, String>,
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

/// The process-wide catalog slot (swapped by the background refresher).
pub type CatalogSlot = Arc<std::sync::RwLock<Arc<ModelCatalog>>>;

/// `PRISM_OFFLINE_CATALOG` set: never download models.dev data (tests, CI,
/// air-gapped installs); the cache / built-in snapshot is used as is.
pub fn offline() -> bool {
    std::env::var_os("PRISM_OFFLINE_CATALOG").is_some()
}

fn shared_slot() -> &'static CatalogSlot {
    static SLOT: OnceLock<CatalogSlot> = OnceLock::new();
    SLOT.get_or_init(|| {
        let cache = ModelCatalog::cache_path();
        let initial = ModelCatalog::from_cache_file(&cache, CatalogSource::StaleCache)
            .unwrap_or_else(ModelCatalog::builtin);
        let slot: CatalogSlot = Arc::new(std::sync::RwLock::new(Arc::new(initial)));
        if offline() {
            return slot;
        }
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let updater = CatalogUpdater::new(cache, MODELS_DEV_URL.to_string());
            rt.spawn(updater.run(slot.clone()));
        }
        slot
    })
}

/// Background refresh with exponential backoff.
#[derive(Debug, Clone)]
pub struct CatalogUpdater {
    pub cache: PathBuf,
    pub url: String,
    pub ttl: Duration,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
}

impl CatalogUpdater {
    pub fn new(cache: PathBuf, url: String) -> Self {
        Self {
            cache,
            url,
            ttl: CACHE_TTL,
            initial_backoff: Duration::from_secs(30),
            max_backoff: Duration::from_secs(3600),
        }
    }

    fn cache_age(&self) -> Option<Duration> {
        std::fs::metadata(&self.cache)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
    }

    /// One download attempt; on success the cache file is rewritten.
    pub async fn fetch_once(&self) -> Result<ModelCatalog, String> {
        let text = fetch(&self.url).await?;
        let mut c = ModelCatalog::from_json(&text)
            .map_err(|e| format!("models.dev response did not parse: {e}"))?;
        if c.is_empty() {
            return Err("models.dev response was empty".into());
        }
        c.source = CatalogSource::Network;
        if let Err(e) = write_atomic(&self.cache, &text) {
            tracing::warn!(error = %e, path = %self.cache.display(), "could not write models.dev cache");
        }
        Ok(c)
    }

    /// Refresh forever: when the cache is missing or older than the TTL,
    /// download; on failure retry after a doubling backoff; after success
    /// wait for the TTL.
    pub async fn run(self, slot: CatalogSlot) {
        let mut backoff = self.initial_backoff;
        loop {
            let wait = match self.cache_age() {
                Some(age) if age < self.ttl => {
                    let mut cur = slot.read().map(|c| c.source).unwrap_or_default();
                    if cur == CatalogSource::Builtin || cur == CatalogSource::StaleCache {
                        if let Some(c) =
                            ModelCatalog::from_cache_file(&self.cache, CatalogSource::Cache)
                        {
                            if let Ok(mut w) = slot.write() {
                                *w = Arc::new(c);
                            }
                            cur = CatalogSource::Cache;
                        }
                    }
                    let _ = cur;
                    self.ttl - age
                }
                _ => match self.fetch_once().await {
                    Ok(c) => {
                        tracing::info!("models.dev catalog refreshed");
                        if let Ok(mut w) = slot.write() {
                            *w = Arc::new(c);
                        }
                        backoff = self.initial_backoff;
                        self.ttl
                    }
                    Err(e) => {
                        tracing::info!(error = %e, retry_in = ?backoff, "models.dev refresh failed");
                        let w = backoff;
                        backoff = (backoff * 2).min(self.max_backoff);
                        w
                    }
                },
            };
            tokio::time::sleep(wait.max(Duration::from_millis(10))).await;
        }
    }
}

impl ModelCatalog {
    /// Process-wide catalog. Returns immediately (cache or built-in table) and
    /// keeps itself fresh in the background.
    pub async fn shared() -> Arc<ModelCatalog> {
        Self::current()
    }

    /// Synchronous access to the current process-wide catalog.
    pub fn current() -> Arc<ModelCatalog> {
        shared_slot()
            .read()
            .map(|c| c.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    /// Default cache file: `$PRISM_HOME/cache/models-dev.json`.
    pub fn cache_path() -> PathBuf {
        prism_config::prism_home()
            .join("cache")
            .join("models-dev.json")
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

    pub fn from_cache_file(path: &Path, source: CatalogSource) -> Option<Self> {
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
        let Some(obj) = doc.as_object() else {
            return Ok(cat);
        };
        for (pid, p) in obj {
            if let Some(api) = p
                .get("api")
                .and_then(|a| a.as_str())
                .filter(|a| !a.is_empty())
            {
                cat.api_urls.insert(norm_url(api), pid.clone());
            }
            let Some(models) = p.get("models").and_then(|m| m.as_object()) else {
                continue;
            };
            if let Some(meta) = provider_meta(pid, p, models.len()) {
                cat.providers_meta.push(meta);
            }
            let mut map = HashMap::with_capacity(models.len());
            for (mid, m) in models {
                if let Some(d) = m.get("release_date").and_then(|x| x.as_str()) {
                    let e = cat.release.entry(normalize(mid)).or_default();
                    if d > e.as_str() {
                        *e = d.to_string();
                    }
                }
                let info = parse_model(pid, mid, m);
                cat.by_model
                    .entry(normalize(mid))
                    .or_default()
                    .push((pid.clone(), info.clone()));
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

    /// models.dev providers (for presets) from this catalog's data.
    pub fn providers_meta(&self) -> &[prism_config::presets::ModelsDevProvider] {
        &self.providers_meta
    }

    /// Newest known release date of a model id (`YYYY-MM-DD`).
    pub fn release_date(&self, model_id: &str) -> Option<&str> {
        let n = normalize(model_id);
        self.release
            .get(&n)
            .or_else(|| self.release.get(&strip_suffixes(&n)))
            .map(|s| s.as_str())
    }

    pub fn is_empty(&self) -> bool {
        self.providers.is_empty()
    }

    /// Look up a model. `provider_hint` may be a models.dev provider id, an alias
    /// (e.g. "qwen", "dashscope", "claude") or None.
    pub fn lookup(&self, provider_hint: Option<&str>, model_id: &str) -> Option<ModelInfo> {
        let hinted = provider_hint
            .map(|h| self.resolve_hint(h))
            .unwrap_or_default();
        let found = self
            .lookup_inner(&hinted, model_id)
            .or_else(|| builtin_lookup(model_id));
        found.map(|mut info| {
            info.id = model_id.to_string();
            if let Some(h) = provider_hint {
                info.provider_id = Some(h.to_string());
            }
            info
        })
    }

    /// Lookup for a configured provider: derives hints from the preset's
    /// models.dev id, the provider id and base URL host, overlays models.dev v2
    /// data (reasoning capabilities, wire quirks) and applies the user's
    /// `model_overrides` (which also yields a result for unknown models).
    /// Self-hosted providers on this computer / the LAN only get overrides.
    pub fn lookup_for(
        &self,
        provider_id: &str,
        cfg: &ProviderConfig,
        model_id: &str,
    ) -> Option<ModelInfo> {
        let mut info = if cfg.is_self_hosted_local() {
            None
        } else {
            self.catalog_info(provider_id, cfg, model_id)
        };
        if cfg.server.is_some() {
            if let Some(i) = info.as_mut() {
                // Ollama Cloud: subscription, no per-token price.
                i.input_price_per_mtok = None;
                i.output_price_per_mtok = None;
            }
        }
        if let Some(o) = cfg.model_override(model_id) {
            let i = info.get_or_insert_with(ModelInfo::default);
            apply_override(i, &o);
        }
        info.map(|mut i| {
            i.id = model_id.to_string();
            i.provider_id = Some(provider_id.to_string());
            i
        })
    }

    fn catalog_info(
        &self,
        provider_id: &str,
        cfg: &ProviderConfig,
        model_id: &str,
    ) -> Option<ModelInfo> {
        // The catalog entry for exactly this endpoint comes first: the same model
        // is offered with different limits and reasoning controls by each host.
        let mut hints: Vec<String> = cfg.models_dev_id().into_iter().collect();
        if let Some(h) = self.api_urls.get(&norm_url(&cfg.base_url)) {
            if !hints.contains(h) {
                hints.push(h.clone());
            }
        }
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
        let v2 = hints.iter().find_map(|h| v2_lookup(h, model_id));
        let mut info = self
            .lookup_inner(&hints, model_id)
            .or_else(|| builtin_lookup(model_id));
        if let Some(v) = v2 {
            let i = info.get_or_insert_with(ModelInfo::default);
            v.apply(i);
        }
        if let Some(i) = info.as_mut() {
            if i.reasoning.is_none() && i.supports_reasoning != Some(false) {
                i.reasoning = builtin_reasoning(model_id);
            }
            if i.verified.is_none() {
                i.verified = Some(true);
            }
            if i.context_window.is_some() && i.context_source.is_none() {
                i.context_source = Some("catalog".into());
            }
        }
        info
    }

    /// Fill missing fields of models returned by an endpoint from the catalog
    /// (endpoint data wins, user overrides win over both).
    pub fn enrich(
        &self,
        provider_id: &str,
        cfg: &ProviderConfig,
        models: Vec<ModelInfo>,
    ) -> Vec<ModelInfo> {
        models
            .into_iter()
            .map(|m| {
                let mut out = match self.lookup_for(provider_id, cfg, &m.id) {
                    Some(c) => ModelInfo {
                        id: m.id,
                        name: m.name.or(c.name),
                        provider_id: Some(provider_id.to_string()),
                        context_source: if m.context_window.is_some() {
                            m.context_source.clone()
                        } else {
                            c.context_source.clone()
                        },
                        kind: m.kind.or(c.kind),
                        context_window: m.context_window.or(c.context_window),
                        context_max: m.context_max.or(c.context_max),
                        max_output_tokens: m.max_output_tokens.or(c.max_output_tokens),
                        supports_tools: m.supports_tools.or(c.supports_tools),
                        supports_reasoning: m.supports_reasoning.or(c.supports_reasoning),
                        supports_images: m.supports_images.or(c.supports_images),
                        input_price_per_mtok: m.input_price_per_mtok.or(c.input_price_per_mtok),
                        output_price_per_mtok: m.output_price_per_mtok.or(c.output_price_per_mtok),
                        // Cache prices go with the input price they belong to.
                        cache_read_price_per_mtok: if m.input_price_per_mtok.is_some() { m.cache_read_price_per_mtok } else { c.cache_read_price_per_mtok },
                        cache_write_price_per_mtok: if m.input_price_per_mtok.is_some() { m.cache_write_price_per_mtok } else { c.cache_write_price_per_mtok },
                        reasoning: m.reasoning.or(c.reasoning),
                        outputs_image: m.outputs_image.or(c.outputs_image),
                        loaded: m.loaded.or(c.loaded),
                        verified: m.verified.or(c.verified),
                        compat: m.compat.or(c.compat),
                    },
                    None => {
                        let mut m = m;
                        if m.provider_id.is_none() {
                            m.provider_id = Some(provider_id.to_string());
                        }
                        m
                    }
                };
                // User overrides beat endpoint data too.
                if let Some(o) = cfg.model_override(&out.id) {
                    apply_override(&mut out, &o);
                }
                if out.kind.is_none() {
                    out.kind = super::kinds::by_name(&out.id);
                }
                if out.verified.is_none() {
                    out.verified = Some(out.supports_tools.is_some());
                }
                out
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
    add(
        h.contains("aliyuncs") || h.contains("dashscope"),
        &["alibaba", "alibaba-cn"],
    );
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
    } else if m.starts_with("gpt-")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
    {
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
    for h in hints
        .iter()
        .map(|s| s.as_str())
        .chain(canonical_providers(model).iter().copied())
    {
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
    let best_ctx = counts
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then(a.0.cmp(&b.0)))
        .map(|(c, _)| c);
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
            if (tail.len() == 8 || tail.len() == 4 || tail.len() == 6)
                && tail.chars().all(|c| c.is_ascii_digit())
            {
                s.truncate(pos);
            }
        }
        // -YYYY-MM-DD
        if s.len() > 11 {
            let tail = &s[s.len() - 11..];
            let b = tail.as_bytes();
            if b[0] == b'-'
                && b[5] == b'-'
                && b[8] == b'-'
                && tail.chars().filter(|c| c.is_ascii_digit()).count() == 8
            {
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
    let list = |way: &str| -> Option<Vec<&str>> { Some(m.get("modalities")?.get(way)?.as_array()?.iter().filter_map(|v| v.as_str()).collect()) };
    let (input, output) = (list("input"), list("output"));
    let tools = m.get("tool_call").and_then(|x| x.as_bool());
    let images = input.as_ref().map(|a| a.contains(&"image"));
    ModelInfo {
        id: model_id.to_string(),
        kind: super::kinds::by_modalities(model_id, input.as_deref().unwrap_or_default(), output.as_deref().unwrap_or_default(), tools),
        name: m
            .get("name")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string()),
        provider_id: Some(provider_id.to_string()),
        context_window: limit
            .and_then(|l| l.get("context"))
            .and_then(|x| x.as_u64())
            .filter(|c| *c > 0),
        max_output_tokens: limit
            .and_then(|l| l.get("output"))
            .and_then(|x| x.as_u64())
            .filter(|c| *c > 0),
        supports_tools: tools,
        supports_reasoning: m.get("reasoning").and_then(|x| x.as_bool()),
        supports_images: images.or_else(|| m.get("attachment").and_then(|x| x.as_bool())),
        input_price_per_mtok: cost.and_then(|c| c.get("input")).and_then(|x| x.as_f64()),
        output_price_per_mtok: cost.and_then(|c| c.get("output")).and_then(|x| x.as_f64()),
        cache_read_price_per_mtok: cost.and_then(|c| c.get("cache_read")).and_then(|x| x.as_f64()),
        cache_write_price_per_mtok: cost.and_then(|c| c.get("cache_write")).and_then(|x| x.as_f64()),
        reasoning: parse_reasoning(m),
        outputs_image: output.map(|a| a.contains(&"image")),
        ..Default::default()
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
                for v in o
                    .get("values")
                    .and_then(|v| v.as_array())
                    .into_iter()
                    .flatten()
                {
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
            levels = [
                Effort::Low,
                Effort::Medium,
                Effort::High,
                Effort::XHigh,
                Effort::Max,
            ]
            .into_iter()
            .filter(|e| {
                caps.budget_max
                    .is_none_or(|max| e.budget_tokens().unwrap_or(0) <= max)
            })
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
    let caps = |levels: &[Effort]| {
        Some(ReasoningCaps {
            levels: levels.to_vec(),
            ..Default::default()
        })
    };
    if id.contains("claude-") {
        return match thinking_style(&id) {
            ThinkingStyle::Adaptive {
                can_disable: true, ..
            } => caps(&[Off, Low, Medium, High, XHigh, Max]),
            ThinkingStyle::Adaptive {
                can_disable: false, ..
            } => caps(&[Low, Medium, High, XHigh, Max]),
            ThinkingStyle::Budget => Some(ReasoningCaps {
                levels: vec![Off, Low, Medium, High, XHigh],
                budget: true,
                budget_min: Some(1024),
                ..Default::default()
            }),
        };
    }
    if id.starts_with("gpt-5.") {
        return caps(&[Off, Low, Medium, High, XHigh]);
    }
    if id.starts_with("gpt-5") {
        return caps(&[Minimal, Low, Medium, High]);
    }
    if id.starts_with("o1")
        || id.starts_with("o3")
        || id.starts_with("o4")
        || id.contains("gpt-oss")
    {
        return caps(&[Low, Medium, High]);
    }
    if id.starts_with("gemini-3") {
        return caps(&[Low, High]);
    }
    if id.starts_with("gemini-2.5") {
        return if id.contains("pro") {
            caps(&[Low, Medium, High])
        } else {
            caps(&[Off, Low, Medium, High])
        };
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
            context_window: Some(*ctx),
            max_output_tokens: Some(*out),
            supports_tools: Some(true),
            supports_reasoning: Some(*reasoning),
            supports_images: Some(*images),
            ..Default::default()
        })
}

/// Apply a user's capability override to `info`.
pub fn apply_override(info: &mut ModelInfo, o: &prism_config::ModelOverride) {
    if let Some(n) = &o.name {
        info.name = Some(n.clone());
    }
    if o.kind.is_some() {
        info.kind = o.kind;
    }
    if let Some(t) = o.tools {
        info.supports_tools = Some(t);
        info.verified = Some(true);
    }
    if let Some(v) = o.vision {
        info.supports_images = Some(v);
    }
    if let Some(r) = o.reasoning {
        info.supports_reasoning = Some(r);
        if !r {
            info.reasoning = Some(ReasoningCaps::default());
        }
    }
    if let Some(c) = o.context {
        info.context_window = Some(c);
        info.context_source = Some("override".into());
    }
    if let Some(m) = o.max_output {
        info.max_output_tokens = Some(m);
    }
}

/// v1 `api.json` provider → preset metadata (kind from the AI-SDK package).
fn provider_meta(
    pid: &str,
    p: &Value,
    model_count: usize,
) -> Option<prism_config::presets::ModelsDevProvider> {
    let api = p
        .get("api")
        .and_then(|a| a.as_str())
        .filter(|a| !a.is_empty())?;
    let npm = p.get("npm").and_then(|a| a.as_str()).unwrap_or("");
    let kind = if npm.contains("anthropic") {
        "anthropic"
    } else if npm.contains("google") && !npm.contains("vertex") {
        "gemini"
    } else {
        "openai_compat"
    };
    let mut apis = std::collections::BTreeMap::new();
    apis.insert(kind.to_string(), api.to_string());
    Some(prism_config::presets::ModelsDevProvider {
        id: pid.to_string(),
        name: p
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or(pid)
            .to_string(),
        doc: p.get("doc").and_then(|x| x.as_str()).map(str::to_string),
        env: p
            .get("env")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        models: model_count,
        api: apis,
        recommended: kind.to_string(),
    })
}

// ───────────────────────────────────────────────────────── models.dev v2 shards

pub const MODELS_DEV_V2_URL: &str = "https://models.dev/experimental/v2.0";

/// What Prism uses from a models.dev v2 model entry.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct V2Model {
    pub name: Option<String>,
    pub context: Option<u64>,
    pub output: Option<u64>,
    pub tools: Option<bool>,
    pub vision: Option<bool>,
    pub reasoning: Option<ReasoningCaps>,
    pub supports_reasoning: Option<bool>,
    pub compat: Option<prism_protocol::ModelCompat>,
    pub input_price: Option<f64>,
    pub output_price: Option<f64>,
    pub outputs_image: Option<bool>,
    pub kind: Option<prism_protocol::ModelKind>,
}

impl V2Model {
    /// Overlay onto catalog info (v2 wins for capabilities and quirks).
    pub fn apply(&self, i: &mut ModelInfo) {
        if i.name.is_none() {
            i.name = self.name.clone();
        }
        if self.context.is_some() {
            i.context_window = self.context;
        }
        if self.output.is_some() {
            i.max_output_tokens = self.output;
        }
        if self.tools.is_some() {
            i.supports_tools = self.tools;
        }
        if self.vision.is_some() {
            i.supports_images = self.vision;
        }
        if self.reasoning.is_some() {
            i.reasoning = self.reasoning.clone();
        }
        if self.supports_reasoning.is_some() {
            i.supports_reasoning = self.supports_reasoning;
        }
        if self.compat.is_some() {
            i.compat = self.compat.clone();
        }
        if self.input_price.is_some() {
            i.input_price_per_mtok = self.input_price;
        }
        if self.output_price.is_some() {
            i.output_price_per_mtok = self.output_price;
        }
        if self.outputs_image.is_some() {
            i.outputs_image = self.outputs_image;
        }
        if self.kind.is_some() {
            i.kind = self.kind;
        }
    }
}

/// v2 `capabilities.reasoning` → [`ReasoningCaps`]: `effort` lists the levels,
/// `toggle` adds Off, `budget {min,max}` marks a budget API, `supported:false`
/// gives empty levels.
pub fn parse_v2_reasoning(r: &Value) -> Option<ReasoningCaps> {
    let supported = r.get("supported").and_then(|x| x.as_bool())?;
    if !supported {
        return Some(ReasoningCaps::default());
    }
    let mut caps = ReasoningCaps::default();
    let mut levels: Vec<Effort> = r
        .get("effort")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().and_then(Effort::from_api_str))
                .collect()
        })
        .unwrap_or_default();
    if let Some(b) = r.get("budget").filter(|b| b.is_object()) {
        caps.budget = true;
        caps.budget_min = b.get("min").and_then(|x| x.as_u64()).map(|x| x as u32);
        caps.budget_max = b.get("max").and_then(|x| x.as_u64()).map(|x| x as u32);
    }
    let toggle = r.get("toggle").and_then(|x| x.as_bool()).unwrap_or(false);
    if levels.is_empty() {
        if caps.budget {
            levels = [
                Effort::Low,
                Effort::Medium,
                Effort::High,
                Effort::XHigh,
                Effort::Max,
            ]
            .into_iter()
            .filter(|e| {
                caps.budget_max
                    .is_none_or(|max| e.budget_tokens().unwrap_or(0) <= max)
            })
            .collect();
        } else if toggle {
            levels = vec![Effort::Medium];
        } else {
            // Reasoning always on, no controls.
            return Some(ReasoningCaps {
                default: None,
                ..caps
            });
        }
    }
    if toggle && !levels.contains(&Effort::Off) {
        levels.push(Effort::Off);
    }
    levels.sort();
    levels.dedup();
    caps.levels = levels;
    caps.default = r
        .pointer("/default/value")
        .and_then(|v| v.as_str())
        .and_then(Effort::from_api_str);
    Some(caps)
}

/// Parse one v2 provider shard into model id → [`V2Model`].
pub fn parse_v2_shard(text: &str) -> Result<HashMap<String, V2Model>, serde_json::Error> {
    let doc: Value = serde_json::from_str(text)?;
    let mut out = HashMap::new();
    let Some(models) = doc.get("models").and_then(|m| m.as_object()) else {
        return Ok(out);
    };
    for (id, m) in models {
        let caps = m.get("capabilities");
        let input: Vec<&str> = m
            .pointer("/modalities/input")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        let output: Vec<&str> = m
            .pointer("/modalities/output")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        let api = m.get("api");
        let compat = api
            .and_then(|a| a.get("chat-completions"))
            .and_then(|c| c.get("compatibility"))
            .map(|c| prism_protocol::ModelCompat {
                reasoning_field: c
                    .get("reasoning_field")
                    .and_then(|x| x.as_str())
                    .map(str::to_string),
                max_tokens_field: c
                    .get("max_tokens_field")
                    .and_then(|x| x.as_str())
                    .map(str::to_string),
            })
            .filter(|c| !c.is_empty());
        let tools = caps.and_then(|c| c.pointer("/tools/supported")).and_then(|x| x.as_bool());
        let reasoning = caps
            .and_then(|c| c.get("reasoning"))
            .and_then(parse_v2_reasoning);
        out.insert(
            id.clone(),
            V2Model {
                name: m.get("name").and_then(|x| x.as_str()).map(str::to_string),
                context: m
                    .pointer("/limit/context")
                    .and_then(|x| x.as_u64())
                    .filter(|c| *c > 0),
                output: m
                    .pointer("/limit/output")
                    .and_then(|x| x.as_u64())
                    .filter(|c| *c > 0),
                tools,
                kind: super::kinds::by_modalities(id, &input, &output, tools),
                vision: (!input.is_empty()).then(|| input.iter().any(|x| x.starts_with("image"))),
                supports_reasoning: reasoning.as_ref().map(|r| {
                    !r.levels.is_empty()
                        || caps
                            .and_then(|c| c.pointer("/reasoning/supported"))
                            .and_then(|x| x.as_bool())
                            == Some(true)
                }),
                reasoning,
                compat,
                input_price: m.pointer("/cost/text/input/price").and_then(|x| x.as_f64()),
                output_price: m
                    .pointer("/cost/text/output/price")
                    .and_then(|x| x.as_f64()),
                outputs_image: (!output.is_empty())
                    .then(|| output.iter().any(|x| x.starts_with("image"))),
            },
        );
    }
    Ok(out)
}

type V2Map = Arc<HashMap<String, V2Model>>;

fn v2_store() -> &'static std::sync::RwLock<HashMap<String, (V2Map, SystemTime)>> {
    static CELL: OnceLock<std::sync::RwLock<HashMap<String, (V2Map, SystemTime)>>> =
        OnceLock::new();
    CELL.get_or_init(Default::default)
}

/// Install parsed v2 data for a models.dev provider id (tests / preloading).
pub fn install_v2(provider: &str, models: HashMap<String, V2Model>) {
    if let Ok(mut s) = v2_store().write() {
        s.insert(provider.to_string(), (Arc::new(models), SystemTime::now()));
    }
}

/// v2 data for `model` of models.dev provider `provider`, when loaded.
pub fn v2_lookup(provider: &str, model: &str) -> Option<V2Model> {
    let s = v2_store().read().ok()?;
    let (map, _) = s.get(provider)?;
    map.get(model).cloned()
}

/// Make sure the v2 shard of `provider` is loaded: fresh cache → download
/// (12 s timeout) → stale cache. Failures are remembered for 10 minutes.
pub async fn ensure_v2(provider: &str) {
    if offline() {
        return;
    }
    ensure_v2_with(
        provider,
        &prism_config::prism_home()
            .join("cache")
            .join("models-dev-v2"),
        MODELS_DEV_V2_URL,
    )
    .await
}

pub async fn ensure_v2_with(provider: &str, cache_dir: &Path, base_url: &str) {
    if provider.is_empty()
        || !provider
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return;
    }
    if let Ok(s) = v2_store().read() {
        if let Some((map, at)) = s.get(provider) {
            let age = SystemTime::now().duration_since(*at).unwrap_or_default();
            if !map.is_empty() || age < Duration::from_secs(600) {
                return;
            }
        }
    }
    let path = cache_dir.join(format!("{provider}.json"));
    let fresh = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < CACHE_TTL);
    let from_file = |p: &Path| {
        std::fs::read_to_string(p)
            .ok()
            .and_then(|t| parse_v2_shard(&t).ok())
    };
    let mut map = if fresh { from_file(&path) } else { None };
    if map.is_none() {
        let url = format!(
            "{}/providers/{provider}.json",
            base_url.trim_end_matches('/')
        );
        match tokio::time::timeout(super::common::LIST_TIMEOUT, fetch(&url)).await {
            Ok(Ok(text)) => {
                if let Ok(m) = parse_v2_shard(&text) {
                    let _ = write_atomic(&path, &text);
                    map = Some(m);
                }
            }
            _ => tracing::debug!(provider, "models.dev v2 shard unavailable"),
        }
    }
    let map = map.or_else(|| from_file(&path)).unwrap_or_default();
    install_v2(provider, map);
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
        let m = ModelCatalog::builtin()
            .lookup(None, "deepseek-v4-pro")
            .unwrap();
        assert_eq!(m.max_output_tokens, Some(384_000));
        assert!(c.lookup(None, "totally-unknown-model").is_none());
    }

    #[test]
    fn suffixes() {
        assert_eq!(
            strip_suffixes("claude-sonnet-4-5-20250929"),
            "claude-sonnet-4-5"
        );
        assert_eq!(strip_suffixes("gpt-4o-2024-08-06"), "gpt-4o");
        assert_eq!(
            strip_suffixes("deepseek-v4-flash-0731"),
            "deepseek-v4-flash"
        );
        assert_eq!(strip_suffixes("qwen4-max:thinking"), "qwen4-max");
        assert_eq!(strip_suffixes("qwen-plus-latest"), "qwen-plus");
        assert_eq!(strip_suffixes("gpt-5"), "gpt-5");
    }

    #[test]
    fn config_overrides_and_enrich() {
        let c = ModelCatalog::from_json(DOC).unwrap();
        let mut cfg = ProviderConfig {
            base_url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
                .into(),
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
            vec![
                ModelInfo {
                    id: "qwen3.8-max".into(),
                    ..Default::default()
                },
                ModelInfo {
                    id: "zzz".into(),
                    ..Default::default()
                },
            ],
        );
        assert_eq!(list[0].output_price_per_mtok, Some(6.0));
        assert_eq!(list[1].context_window, None);
    }

    /// What a model is for: your word, then the server's, the catalog's, the name's.
    #[test]
    fn kinds_in_order() {
        use prism_config::ModelOverride;
        use prism_protocol::ModelKind::*;
        let doc = r#"{"x":{"id":"x","models":{
          "voice-1":{"id":"voice-1","tool_call":false,"modalities":{"input":["text"],"output":["audio"]}},
          "tts-chat":{"id":"tts-chat","tool_call":true,"modalities":{"input":["text"],"output":["text"]}}}}}"#;
        let c = ModelCatalog::from_json(doc).unwrap();
        let mut cfg = ProviderConfig { base_url: "http://127.0.0.1:1/v1".into(), ..Default::default() };
        cfg.model_overrides.insert("kokoro".into(), ModelOverride { kind: Some(Chat), ..Default::default() });
        cfg.model_overrides.insert("house-voice".into(), ModelOverride { kind: Some(Speech), ..Default::default() });
        let m = |id: &str, kind| ModelInfo { id: id.into(), kind, ..Default::default() };
        let list = c.enrich("x", &cfg, vec![m("voice-1", None), m("tts-chat", None), m("kokoro", None), m("house-voice", None), m("whisper-1", Some(Embedding)), m("qwen3-tts", None), m("zzz", None)]);
        let kinds: Vec<_> = list.iter().map(|m| m.kind).collect();
        assert_eq!(kinds, [Some(Speech), Some(Chat), Some(Chat), Some(Speech), Some(Embedding), Some(Speech), None]);
        assert_eq!(list.iter().map(|m| m.chats()).collect::<Vec<_>>(), [false, true, true, false, false, false, true]);
    }

    /// Prints what the names alone would make of a whole catalog. Run by hand:
    /// `MODELS_DEV=…/models-dev.json cargo test -p prism-engine kinds_of_a_catalog -- --ignored --nocapture`
    #[test]
    #[ignore = "needs a downloaded catalog"]
    fn kinds_of_a_catalog() {
        let c = ModelCatalog::from_json(&std::fs::read_to_string(std::env::var("MODELS_DEV").unwrap()).unwrap()).unwrap();
        let mut n = std::collections::BTreeMap::<String, Vec<String>>::new();
        for (p, models) in &c.providers {
            for (id, m) in models {
                let name = super::super::kinds::by_name(id);
                if m.kind == Some(prism_protocol::ModelKind::Chat) && name.is_some() {
                    n.entry(format!("CHAT BY CATALOG, {name:?} BY NAME")).or_default().push(format!("{p}/{id}"));
                }
                n.entry(format!("{:?}", m.kind.or(name))).or_default().push(format!("{p}/{id}"));
            }
        }
        for (k, l) in n {
            println!("{k}: {} {:?}", l.len(), l.iter().step_by((l.len() / 14).max(1)).collect::<Vec<_>>());
        }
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
        assert_eq!(
            c.lookup(None, "qwen3.8-max").unwrap().input_price_per_mtok,
            Some(1.2)
        );
        // Expired cache + offline → stale cache.
        let old = std::fs::File::options().write(true).open(&cache).unwrap();
        old.set_modified(SystemTime::now() - Duration::from_secs(48 * 3600))
            .unwrap();
        let c = ModelCatalog::load_with(&cache, "http://127.0.0.1:9/api.json").await;
        assert_eq!(c.source(), CatalogSource::StaleCache);
    }
}

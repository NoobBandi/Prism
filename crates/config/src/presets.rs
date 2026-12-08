//! Provider presets: three layers merged, later ones win:
//!
//! 1. **models.dev v2** provider list — a built-in snapshot
//!    (`crates/engine/models-dev-providers.json`, generated from
//!    `https://models.dev/experimental/v2.0`), optionally refreshed with live
//!    data by the engine ([`merge`] takes extra entries).
//! 2. **`crates/engine/presets.toml`** — curated entries (auth type, key URL,
//!    intl/China and Coding Plan variants, template variables, quirks,
//!    featured/hidden flags, self-hosted servers).
//! 3. **`config.toml`** — what the user configured (`configured` ids).
//!
//! The data files live next to the engine (the engine owns them) but are
//! parsed here so the CLI and the mock bridge share one implementation.

use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::{servers, AuthType, Config, Location, ProviderKind, Quirks};

const PRESETS_TOML: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../engine/presets.toml"
));
const MODELS_DEV_SNAPSHOT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../engine/models-dev-providers.json"
));

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Default,
)]
#[serde(rename_all = "snake_case")]
pub enum PresetGroup {
    /// Popular cloud providers.
    #[default]
    Popular,
    /// Azure, gateways, NIM ...
    Advanced,
    /// Ollama, LM Studio, llama.cpp ...
    SelfHosted,
    /// models.dev providers (and curated long tail).
    More,
    /// Custom OpenAI / Anthropic / Gemini / Responses endpoint.
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PresetSource {
    #[default]
    Builtin,
    ModelsDev,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TemplateVar {
    pub name: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<String>,
}

/// One endpoint flavour of a vendor card (international / China, pay-as-you-go / Coding Plan).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PresetVariant {
    pub id: String,
    pub label: String,
    /// `intl` | `cn`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// `payg` | `coding`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    #[serde(default)]
    pub default: bool,
    /// A key of this variant does not work on the others (Coding Plan keys).
    #[serde(default)]
    pub separate_key: bool,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models_dev: Option<String>,
    /// Other API formats of this variant: kind → base URL.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub endpoints: BTreeMap<String, String>,
}

/// Hosted flavour of a self-hosted server (Ollama Cloud).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloudSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub auth: AuthType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models_dev: Option<String>,
}

/// A preset as returned by `provider_presets`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: PresetGroup,
    #[serde(default)]
    pub featured: bool,
    #[serde(default)]
    pub hidden: bool,
    /// Planned for a later version (Bedrock, Vertex, Copilot): shown disabled.
    #[serde(default)]
    pub deferred: bool,
    /// Never offered (retired service); suppresses the models.dev entry.
    #[serde(default, skip_serializing)]
    pub excluded: bool,
    /// Custom endpoint: the user picks the API format.
    #[serde(default)]
    pub custom: bool,
    #[serde(default)]
    pub order: i32,
    /// Logo key for `app/ui/js/logos.js` (falls back to models.dev logos by `models_dev`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    pub kind: ProviderKind,
    #[serde(default)]
    pub base_url: String,
    /// Implied API path for an empty base path (default `/v1`; `""` = none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_path: Option<String>,
    #[serde(default)]
    pub auth: AuthType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_url: Option<String>,
    /// models.dev provider id (catalog data, logo).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models_dev: Option<String>,
    /// UI hint code: `model_is_deployment`, `needs_sigv4`, `needs_oauth` ...
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    /// Registrable domains of the vendor (only used to recognise legacy configs).
    #[serde(default, skip_serializing)]
    pub domains: Vec<String>,
    /// Other API formats: kind → base URL.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub endpoints: BTreeMap<String, String>,
    /// URL template variables (`{resource}`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub vars: Vec<TemplateVar>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variants: Vec<PresetVariant>,
    #[serde(default, skip_serializing_if = "Quirks::is_empty")]
    pub quirks: Quirks,
    /// Image generation API (`dashscope`), declared instead of sniffed from the host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_generation: Option<String>,
    // ── self-hosted ────────────────────────────────────────────────
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub locations: Vec<Location>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<CloudSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub legacy_ports: Vec<u16>,
    /// Host field default per location (`local` → `127.0.0.1:11434`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub location_defaults: BTreeMap<String, String>,
    // ── computed ───────────────────────────────────────────────────
    #[serde(default)]
    pub source: PresetSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_count: Option<usize>,
    /// Provider ids in the user's config created from this preset.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub configured: Vec<String>,
}

#[derive(Deserialize)]
struct PresetFile {
    #[allow(dead_code)]
    version: u32,
    presets: Vec<Preset>,
}

/// One provider of the models.dev snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelsDevProvider {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub doc: Option<String>,
    #[serde(default)]
    pub env: Vec<String>,
    /// Number of chat models.
    #[serde(default)]
    pub models: usize,
    /// Prism kind → base URL.
    #[serde(default)]
    pub api: BTreeMap<String, String>,
    pub recommended: String,
}

#[derive(Deserialize)]
struct SnapshotFile {
    providers: Vec<ModelsDevProvider>,
}

fn finish(mut p: Preset) -> Preset {
    if let Some(s) = p.server.as_deref().and_then(servers::spec) {
        p.default_port = Some(s.default_port);
        p.legacy_ports = s.legacy_ports.to_vec();
        for loc in &p.locations {
            let v = match loc {
                Location::Local => format!("127.0.0.1:{}", s.default_port),
                Location::Lan => String::new(),
                Location::Cloud => p
                    .cloud
                    .as_ref()
                    .map(|c| c.base_url.clone())
                    .unwrap_or_default(),
            };
            p.location_defaults.insert(loc.as_str().to_string(), v);
        }
        if p.base_url.is_empty() {
            p.base_url = format!("http://127.0.0.1:{}", s.default_port);
        }
    }
    p
}

/// Curated presets from `presets.toml` (parsed once).
pub fn builtin() -> &'static [Preset] {
    static CELL: OnceLock<Vec<Preset>> = OnceLock::new();
    CELL.get_or_init(|| {
        let file: PresetFile =
            toml::from_str(PRESETS_TOML).expect("presets.toml is valid (covered by tests)");
        file.presets.into_iter().map(finish).collect()
    })
}

/// models.dev providers from the built-in snapshot.
pub fn models_dev_snapshot() -> &'static [ModelsDevProvider] {
    static CELL: OnceLock<Vec<ModelsDevProvider>> = OnceLock::new();
    CELL.get_or_init(|| {
        serde_json::from_str::<SnapshotFile>(MODELS_DEV_SNAPSHOT)
            .map(|f| f.providers)
            .unwrap_or_default()
    })
}

/// A curated preset by id.
pub fn find_builtin(id: &str) -> Option<&'static Preset> {
    builtin().iter().find(|p| p.id == id)
}

/// Any preset (curated or models.dev) by id.
pub fn find(id: &str) -> Option<Preset> {
    if let Some(p) = find_builtin(id) {
        return Some(p.clone());
    }
    merge(&[]).into_iter().find(|p| p.id == id)
}

/// models.dev ids covered by curated presets (incl. variants and cloud flavours).
fn covered_ids() -> HashSet<String> {
    let mut s = HashSet::new();
    for p in builtin() {
        s.extend(p.models_dev.clone());
        for v in &p.variants {
            s.extend(v.models_dev.clone());
        }
        if let Some(c) = &p.cloud {
            s.extend(c.models_dev.clone());
        }
    }
    s
}

fn kind_from_str(s: &str) -> Option<ProviderKind> {
    Some(match s {
        "openai_compat" => ProviderKind::OpenaiCompat,
        "anthropic" => ProviderKind::Anthropic,
        "gemini" => ProviderKind::Gemini,
        "openai_responses" => ProviderKind::OpenaiResponses,
        _ => return None,
    })
}

/// `${AZURE_RESOURCE_NAME}` → `{azure_resource_name}` and the variable list.
fn convert_template(url: &str) -> (String, Vec<TemplateVar>) {
    let mut out = String::new();
    let mut vars = Vec::new();
    let mut rest = url;
    while let Some(i) = rest.find("${") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        let Some(end) = after.find('}') else { break };
        let name = after[..end].to_ascii_lowercase();
        out.push('{');
        out.push_str(&name);
        out.push('}');
        if !vars.iter().any(|v: &TemplateVar| v.name == name) {
            vars.push(TemplateVar {
                name: name.clone(),
                label: name.replace('_', " "),
                example: None,
            });
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    (out, vars)
}

/// Preset for a models.dev provider that has no curated entry.
pub fn from_models_dev(md: &ModelsDevProvider) -> Option<Preset> {
    let kind = kind_from_str(&md.recommended)
        .filter(|k| md.api.contains_key(kind_name(*k)))
        .or_else(|| md.api.keys().find_map(|k| kind_from_str(k)))?;
    let raw = md.api.get(kind_name(kind))?;
    let (url, vars) = convert_template(raw);
    let base_url = store_form(kind, &url);
    let endpoints = md
        .api
        .iter()
        .filter(|(k, _)| k.as_str() != kind_name(kind))
        .filter_map(|(k, u)| {
            kind_from_str(k).map(|kk| (k.clone(), store_form(kk, &convert_template(u).0)))
        })
        .collect();
    Some(Preset {
        id: md.id.clone(),
        name: md.name.clone(),
        group: PresetGroup::More,
        featured: false,
        hidden: false,
        deferred: false,
        excluded: false,
        custom: false,
        order: 2000,
        logo: None,
        kind,
        base_url,
        api_path: None,
        auth: AuthType::default_for(kind),
        env: md.env.first().cloned(),
        key_url: None,
        docs_url: md.doc.clone(),
        models_dev: Some(md.id.clone()),
        note: None,
        aliases: vec![],
        domains: vec![],
        endpoints,
        vars,
        variants: vec![],
        quirks: Quirks::default(),
        image_generation: None,
        server: None,
        locations: vec![],
        cloud: None,
        default_port: None,
        legacy_ports: vec![],
        location_defaults: BTreeMap::new(),
        source: PresetSource::ModelsDev,
        model_count: Some(md.models),
        configured: vec![],
    })
}

pub fn kind_name(k: ProviderKind) -> &'static str {
    match k {
        ProviderKind::OpenaiCompat => "openai_compat",
        ProviderKind::Anthropic => "anthropic",
        ProviderKind::Gemini => "gemini",
        ProviderKind::OpenaiResponses => "openai_responses",
    }
}

/// Root-convention form of a models.dev URL (`…/v1` dropped where implied).
fn store_form(kind: ProviderKind, url: &str) -> String {
    let spec = crate::endpoint::EndpointSpec {
        kind,
        server: None,
        location: None,
        api_path: None,
    };
    crate::endpoint::normalize(url, spec)
        .map(|(u, _)| u)
        .unwrap_or_else(|_| url.to_string())
}

/// All presets: curated + models.dev snapshot + `live` models.dev entries
/// (live data replaces snapshot entries with the same id). Excluded presets
/// are dropped; hidden ones are kept (filter with [`list`]).
pub fn merge(live: &[ModelsDevProvider]) -> Vec<Preset> {
    let covered = covered_ids();
    let mut out: Vec<Preset> = builtin().iter().filter(|p| !p.excluded).cloned().collect();
    let builtin_ids: HashSet<String> = builtin().iter().map(|p| p.id.clone()).collect();
    let mut md: BTreeMap<String, ModelsDevProvider> = models_dev_snapshot()
        .iter()
        .map(|p| (p.id.clone(), p.clone()))
        .collect();
    for p in live {
        md.insert(p.id.clone(), p.clone());
    }
    for p in md.values() {
        if covered.contains(&p.id) {
            continue;
        }
        if let Some(mut preset) = from_models_dev(p) {
            if builtin_ids.contains(&preset.id) {
                preset.id = format!("md-{}", preset.id);
            }
            out.push(preset);
        }
    }
    // Model counts for curated presets from the models.dev data.
    for p in out.iter_mut().filter(|p| p.source == PresetSource::Builtin) {
        if let Some(n) = p
            .models_dev
            .as_ref()
            .and_then(|id| md.get(id))
            .map(|m| m.models)
        {
            p.model_count = Some(n);
        }
    }
    out.sort_by(|a, b| {
        a.group
            .cmp(&b.group)
            .then(a.order.cmp(&b.order))
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

/// Presets for the UI: hidden ones dropped unless `include_hidden`, filtered
/// by `query` (id, name, aliases, variant labels; case-insensitive), with
/// `configured` filled from `config`.
pub fn list(
    config: Option<&Config>,
    live: &[ModelsDevProvider],
    query: Option<&str>,
    include_hidden: bool,
) -> Vec<Preset> {
    let q = query
        .map(|q| q.trim().to_lowercase())
        .filter(|q| !q.is_empty());
    let mut out: Vec<Preset> = merge(live)
        .into_iter()
        .filter(|p| include_hidden || !p.hidden)
        .filter(|p| match &q {
            None => true,
            Some(q) => {
                p.id.to_lowercase().contains(q)
                    || p.name.to_lowercase().contains(q)
                    || p.aliases.iter().any(|a| a.to_lowercase().contains(q))
                    || p.variants
                        .iter()
                        .any(|v| v.label.to_lowercase().contains(q))
            }
        })
        .collect();
    if let Some(cfg) = config {
        for p in &mut out {
            p.configured = cfg
                .providers
                .iter()
                .filter(|(_, pc)| pc.preset.as_deref() == Some(p.id.as_str()))
                .map(|(id, _)| id.clone())
                .collect();
        }
    }
    out
}

/// Guess the curated preset (and variant) of a legacy provider from its base
/// URL. Used only when migrating configs written before presets existed.
pub fn infer(
    base_url: &str,
    kind: ProviderKind,
) -> Option<(String, Option<String>, Option<String>)> {
    let u = crate::endpoint::parse_loose(base_url).ok()?;
    let host = u.host.clone();
    let class = crate::endpoint::classify_host(&host);
    // Self-hosted servers by their distinctive default port.
    if class != crate::endpoint::HostClass::Public && kind == ProviderKind::OpenaiCompat {
        let port = u.port;
        for (server, preset) in [("ollama", "ollama"), ("lmstudio", "lmstudio")] {
            if port == servers::spec(server).map(|s| s.default_port) {
                return Some((preset.into(), None, Some(server.into())));
            }
        }
        return None;
    }
    if host == "ollama.com" {
        return Some(("ollama".into(), None, Some("ollama".into())));
    }
    let host_of = |url: &str| crate::endpoint::parse_loose(url).ok().map(|x| x.host);
    for p in builtin().iter().filter(|p| !p.custom && p.server.is_none()) {
        for v in &p.variants {
            let mut urls = vec![v.base_url.clone()];
            urls.extend(v.endpoints.values().cloned());
            if urls
                .iter()
                .any(|x| host_of(x).as_deref() == Some(host.as_str()))
            {
                // Several variants share a host (Coding Plan on the same domain):
                // prefer the one whose path matches too.
                let path_match = p.variants.iter().find(|w| {
                    crate::endpoint::parse_loose(&w.base_url)
                        .map(|x| {
                            x.host == host && !x.path.is_empty() && u.path.starts_with(&x.path)
                        })
                        .unwrap_or(false)
                });
                let vid = path_match
                    .map(|w| w.id.clone())
                    .unwrap_or_else(|| v.id.clone());
                return Some((p.id.clone(), Some(vid), None));
            }
        }
        let mut urls = vec![p.base_url.clone()];
        urls.extend(p.endpoints.values().cloned());
        if urls
            .iter()
            .any(|x| !x.contains('{') && host_of(x).as_deref() == Some(host.as_str()))
        {
            return Some((p.id.clone(), None, None));
        }
    }
    // Same vendor, endpoint not in the table (older regional hosts).
    for p in builtin().iter().filter(|p| !p.custom && p.server.is_none()) {
        if p.domains
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
        {
            return Some((p.id.clone(), None, None));
        }
    }
    None
}

//! Prism configuration: `~/.prism/config.toml` (or `$PRISM_HOME/config.toml`),
//! provider definitions and API-key storage in the OS keyring.
//!
//! API key resolution order for a provider:
//! 1. env var named by `api_key_env` (if set and non-empty)
//! 2. OS keyring entry (service `prism`, account `provider:<id>`)
//! 3. plaintext `api_key` in the TOML (discouraged; for dev/CI only)
//!
//! ## Compatibility
//! Configs written by v0.1 keep loading: `default_provider` / `default_model`
//! become `default = { provider, model }`, `models` (pinned) is read as
//! `enabled_models`, `context_windows` become `model_overrides.<m>.context`,
//! and providers get a `preset` (and `server` for Ollama / LM Studio) when
//! their URL matches one. See [`Config::migrate`].

// Provider errors are structured for the UI (code + help fields), so the
// Err variant is intentionally wide: it is returned, never passed around.
#![allow(clippy::result_large_err)]

pub mod edit;
pub mod endpoint;
pub mod groups;
pub mod mcp;
pub mod mcp_import;
pub mod presets;
pub mod projects;
pub mod servers;
pub mod ssh;
pub use mcp::McpServerConfig;
pub use ssh::{HostAccess, SshConfig, SshHost};
pub use projects::Project;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use prism_protocol::{AgentMode, ApprovalPolicy, Effort, ErrorCode, ProviderErrorInfo};
use serde::{Deserialize, Serialize};

pub const KEYRING_SERVICE: &str = "prism";

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("io error at {path}: {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("invalid config toml: {0}")]
    Parse(#[from] toml::de::Error),
    #[error("serialize config: {0}")]
    Serialize(#[from] toml::ser::Error),
    #[error("keyring: {0}")]
    Keyring(String),
    #[error("unknown provider '{0}'")]
    UnknownProvider(String),
    #[error("{0}")]
    Invalid(ProviderErrorInfo),
}

impl ConfigError {
    /// Plain-language form for the UI.
    pub fn info(&self) -> ProviderErrorInfo {
        match self {
            ConfigError::Invalid(i) => i.clone(),
            ConfigError::UnknownProvider(id) => {
                ProviderErrorInfo::new(ErrorCode::UnknownProvider).with_provider(id.clone())
            }
            ConfigError::Keyring(e) => {
                ProviderErrorInfo::new(ErrorCode::KeyringFailed).with_detail(e.clone())
            }
            other => {
                ProviderErrorInfo::new(ErrorCode::InvalidConfig).with_detail(other.to_string())
            }
        }
    }
}

pub type Result<T> = std::result::Result<T, ConfigError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    /// OpenAI Chat Completions compatible (OpenAI, DeepSeek, OpenRouter, Ollama,
    /// LM Studio, vLLM, DashScope compatible-mode ...).
    #[default]
    OpenaiCompat,
    /// Anthropic Messages API (or compatible, e.g. DashScope /apps/anthropic).
    Anthropic,
    /// Google Gemini generateContent API.
    Gemini,
    /// OpenAI Responses API.
    OpenaiResponses,
}

/// How the API key is sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AuthType {
    /// `Authorization: Bearer <key>`.
    #[default]
    Bearer,
    /// `x-api-key: <key>` (Anthropic).
    XApiKey,
    /// `api-key: <key>` (Azure OpenAI).
    ApiKey,
    /// `x-goog-api-key: <key>` (Gemini).
    XGoogApiKey,
    /// No key (self-hosted servers). A key the user still enters is sent as Bearer.
    None,
    /// Sign in with ChatGPT: the user's ChatGPT plan, `Authorization: Bearer
    /// <OAuth access token>` (managed by the engine, never stored in config).
    Chatgpt,
}

impl AuthType {
    pub fn default_for(kind: ProviderKind) -> AuthType {
        match kind {
            ProviderKind::Anthropic => AuthType::XApiKey,
            ProviderKind::Gemini => AuthType::XGoogApiKey,
            _ => AuthType::Bearer,
        }
    }
}

/// Where a self-hosted server runs (chosen by the user, never detected).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Location {
    /// This computer.
    Local,
    /// Another computer on the network.
    Lan,
    /// The vendor's hosted service (Ollama Cloud).
    Cloud,
}

impl Location {
    pub fn as_str(self) -> &'static str {
        match self {
            Location::Local => "local",
            Location::Lan => "lan",
            Location::Cloud => "cloud",
        }
    }
}

/// Request field used for reasoning effort on Chat Completions endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningParam {
    /// `reasoning_effort: "low" | …` (OpenAI, xAI, Groq, Ollama, LM Studio, llama.cpp, vLLM).
    ReasoningEffort,
    /// `reasoning: {effort}` / `{enabled:false}` (OpenRouter).
    ReasoningObject,
    /// `thinking: {type: "enabled" | "disabled"}` (DeepSeek, GLM, Doubao).
    ThinkingType,
    /// `enable_thinking` + `thinking_budget` / `reasoning_effort` (DashScope, SiliconFlow).
    EnableThinking,
    /// Never send reasoning parameters.
    None,
}

/// Provider wire quirks (from the preset; `[providers.x.quirks]` overrides).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Quirks {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_param: Option<ReasoningParam>,
    /// `max_tokens` (default) or `max_completion_tokens`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens_field: Option<String>,
    /// Send reasoning back on assistant messages: `reasoning_content` | `reasoning_details`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_echo: Option<String>,
    /// `false`: never send `stream_options.include_usage`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_usage: Option<bool>,
    /// Which sampling fields a Chat Completions endpoint takes (see
    /// [`SamplingQuirks`]); replaced as a whole by an override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sampling: Option<SamplingQuirks>,
}

/// Sampling fields of a Chat Completions endpoint beyond OpenAI's standard
/// ones (`temperature`, `top_p`, `presence_penalty`, `frequency_penalty`,
/// `seed`, max tokens).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SamplingQuirks {
    /// Extra fields it takes: any of `top_k`, `min_p`, `repetition_penalty`.
    /// Unset: a self-hosted server or a custom endpoint takes all three, any
    /// other preset none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extras: Option<Vec<String>>,
    /// Standard fields it rejects (never sent).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub drop: Vec<String>,
    /// Name of the seed field (`random_seed` on Mistral).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_field: Option<String>,
    /// Name of the repetition-penalty field (`repeat_penalty` on Ollama,
    /// LM Studio and llama.cpp).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repetition_field: Option<String>,
}

impl Quirks {
    pub fn is_empty(&self) -> bool {
        *self == Quirks::default()
    }
    /// `self` with every field set in `over` replaced.
    pub fn merged(&self, over: &Quirks) -> Quirks {
        Quirks {
            reasoning_param: over.reasoning_param.or(self.reasoning_param),
            max_tokens_field: over
                .max_tokens_field
                .clone()
                .or_else(|| self.max_tokens_field.clone()),
            reasoning_echo: over
                .reasoning_echo
                .clone()
                .or_else(|| self.reasoning_echo.clone()),
            stream_usage: over.stream_usage.or(self.stream_usage),
            sampling: over.sampling.clone().or_else(|| self.sampling.clone()),
        }
    }
}

/// Manual corrections of a model's capabilities (`/models` rarely reports
/// them), plus the user's per-model request settings: sampling parameters and
/// an extra system prompt.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ModelOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// What the model is for, when Prism has it wrong.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<prism_protocol::ModelKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    /// Context window in tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output: Option<u64>,
    /// Sampling parameters (each unset = the model's / server's default).
    #[serde(default, skip_serializing_if = "prism_protocol::Sampling::is_empty")]
    pub sampling: prism_protocol::Sampling,
    /// 「額外系統提示詞」: added after Prism's own system prompt (never
    /// replacing it) in conversations that don't pick another one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
}

impl ModelOverride {
    pub fn is_empty(&self) -> bool {
        *self == ModelOverride::default()
    }

    /// Trim the extra prompt (blank = none) and bring sampling values into
    /// the ranges every API accepts (adapters narrow them further).
    pub fn normalize(&mut self) {
        self.system_prompt = self
            .system_prompt
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        normalize_sampling(&mut self.sampling);
    }
}

/// Clamp sampling values to the widest ranges APIs accept; drop values that
/// are not numbers or mean "off" (`top_k` 0, `max_tokens` 0).
pub fn normalize_sampling(s: &mut prism_protocol::Sampling) {
    fn clamp(v: &mut Option<f64>, lo: f64, hi: f64) {
        *v = v.filter(|x| x.is_finite()).map(|x| x.clamp(lo, hi));
    }
    clamp(&mut s.temperature, 0.0, 2.0);
    clamp(&mut s.top_p, 0.0, 1.0);
    clamp(&mut s.min_p, 0.0, 1.0);
    clamp(&mut s.repetition_penalty, 0.01, 10.0);
    clamp(&mut s.presence_penalty, -2.0, 2.0);
    clamp(&mut s.frequency_penalty, -2.0, 2.0);
    s.top_k = s.top_k.filter(|k| *k > 0);
    s.max_tokens = s.max_tokens.filter(|n| *n > 0);
    s.seed = s.seed.map(|n| n.min(i64::MAX as u64));
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ProviderConfig {
    /// Preset this provider was created from (`deepseek`, `ollama` ...). Custom providers have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    /// Preset variant (`intl`, `cn`, `coding-intl` ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    pub kind: ProviderKind,
    /// Display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// API root (see [`endpoint`] for the convention).
    #[serde(default)]
    pub base_url: String,
    /// How the key is sent (default: the preset's, else by kind).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<AuthType>,
    /// Self-hosted: where the server runs (user's choice).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    /// Self-hosted server type (`ollama`, `lmstudio` ...); selects native metadata readers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// URL template variables (`resource` for Azure).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub vars: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    /// Plaintext key (discouraged). Prefer keyring.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Models offered in the model picker (replaces v0.1 "pinned" `models`).
    #[serde(default, alias = "models", skip_serializing_if = "Vec::is_empty")]
    pub enabled_models: Vec<String>,
    /// Manual capability corrections per model id.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_overrides: BTreeMap<String, ModelOverride>,
    /// Extra HTTP headers.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// v0.1: per-model context windows (migrated into `model_overrides`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub context_windows: BTreeMap<String, u64>,
    /// Image generation API this provider offers (`dashscope`, `openrouter`,
    /// `openai`, `gemini`); default from the preset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_generation: Option<String>,
    /// Chat Completions servers that search the web themselves: the `type`s
    /// of the tools they run (`ts_web_search`), sent as they are. Used while
    /// `[web] native_search` is on.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub web_tools: Vec<String>,
    /// Wire quirk overrides (merged over the preset's).
    #[serde(default, skip_serializing_if = "Quirks::is_empty")]
    pub quirks: Quirks,
}

impl ProviderConfig {
    /// The curated preset, if any.
    pub fn preset_def(&self) -> Option<&'static presets::Preset> {
        self.preset.as_deref().and_then(presets::find_builtin)
    }

    /// Auth header style: explicit → preset (cloud flavour for Ollama Cloud) → none (legacy behaviour).
    pub fn effective_auth(&self) -> Option<AuthType> {
        if self.auth.is_some() {
            return self.auth;
        }
        let p = self.preset_def()?;
        if self.location == Some(Location::Cloud) {
            if let Some(c) = &p.cloud {
                return Some(c.auth);
            }
        }
        Some(p.auth)
    }

    /// Preset quirks merged with this provider's overrides.
    pub fn effective_quirks(&self) -> Quirks {
        let base = self
            .preset_def()
            .map(|p| p.quirks.clone())
            .unwrap_or_default();
        base.merged(&self.quirks)
    }

    /// Image generation API (explicit, else the preset's).
    /// The user's override for `model` (legacy `context_windows` included,
    /// for configs that were not migrated).
    pub fn model_override(&self, model: &str) -> Option<ModelOverride> {
        let mut o = self.model_overrides.get(model).cloned();
        if let Some(ctx) = self.context_windows.get(model) {
            o.get_or_insert_with(ModelOverride::default)
                .context
                .get_or_insert(*ctx);
        }
        o.filter(|o| !o.is_empty())
    }

    pub fn effective_image_generation(&self) -> Option<String> {
        self.image_generation
            .clone()
            .or_else(|| self.preset_def().and_then(|p| p.image_generation.clone()))
    }

    /// models.dev provider id for catalog lookups (variant → cloud → preset).
    pub fn models_dev_id(&self) -> Option<String> {
        let p = self.preset_def()?;
        if self.location == Some(Location::Cloud) {
            if let Some(id) = p.cloud.as_ref().and_then(|c| c.models_dev.clone()) {
                return Some(id);
            }
        }
        if let Some(v) = self
            .variant
            .as_deref()
            .and_then(|v| p.variants.iter().find(|x| x.id == v))
        {
            if v.models_dev.is_some() {
                return v.models_dev.clone();
            }
        }
        p.models_dev.clone()
    }

    /// Self-hosted on this computer or the LAN (prices are 0, no catalog pricing).
    pub fn is_self_hosted_local(&self) -> bool {
        self.server.is_some() && self.location != Some(Location::Cloud)
    }

    /// Served from this computer, the LAN or a tailnet (self-hosted, or any
    /// provider at such an address): nothing to pay per token. Keep working
    /// bounds such a model's runs by time, not money or tokens.
    pub fn runs_locally(&self) -> bool {
        self.is_self_hosted_local() || endpoint::is_local_url(&self.base_url)
    }

    /// Key URL for auth errors.
    pub fn key_url(&self) -> Option<String> {
        let p = self.preset_def()?;
        if self.location == Some(Location::Cloud) {
            if let Some(u) = p.cloud.as_ref().and_then(|c| c.key_url.clone()) {
                return Some(u);
            }
        }
        if let Some(v) = self
            .variant
            .as_deref()
            .and_then(|v| p.variants.iter().find(|x| x.id == v))
        {
            if v.key_url.is_some() {
                return v.key_url.clone();
            }
        }
        p.key_url.clone()
    }

    /// The base URL requests go to (implied API path added).
    pub fn request_base(&self) -> String {
        endpoint::request_base(&self.base_url, endpoint::EndpointSpec::for_provider(self))
    }

    /// Display name or id.
    pub fn display_name<'a>(&'a self, id: &'a str) -> &'a str {
        self.name.as_deref().filter(|n| !n.is_empty()).unwrap_or(id)
    }
}

/// A validation / normalisation note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigWarning {
    /// Stable code: `url_normalized`, `kind_mismatch`, `insecure_http`,
    /// `unencrypted_lan`, `default_cleared`, `translator_cleared`, `server_mismatch` …
    pub code: String,
    /// Short English text (UI localises by code).
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

/// `{ provider, model }` reference (default model, translator).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRef {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShellRules {
    /// Command prefixes that never need approval (e.g. "ls", "git status").
    #[serde(default = "default_allow")]
    pub allow: Vec<String>,
    /// Substrings/patterns that are always refused (e.g. "rm -rf /").
    #[serde(default = "default_deny")]
    pub deny: Vec<String>,
    /// Shell command timeout seconds.
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
}

fn default_allow() -> Vec<String> {
    [
        "ls",
        "pwd",
        "cat",
        "head",
        "tail",
        "wc",
        "echo",
        "git status",
        "git diff",
        "git log",
        "rg",
        "grep",
        "find",
        "which",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}
fn default_deny() -> Vec<String> {
    [
        "rm -rf /",
        "rm -rf ~",
        "rm -rf /*",
        ":(){ :|:& };:",
        "mkfs",
        "dd if=",
        "shutdown",
        "reboot",
        "> /dev/sd",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}
fn default_timeout() -> u64 {
    120
}

impl Default for ShellRules {
    fn default() -> Self {
        Self {
            allow: default_allow(),
            deny: default_deny(),
            timeout_secs: default_timeout(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Config {
    /// Default model for new conversations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<ModelRef>,
    /// v0.1 field, read only (migrated into `default`).
    #[serde(default, skip_serializing)]
    pub default_provider: Option<String>,
    /// v0.1 field, read only (migrated into `default`).
    #[serde(default, skip_serializing)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub effort: Effort,
    #[serde(default)]
    pub mode: AgentMode,
    #[serde(default)]
    pub approval_policy: ApprovalPolicy,
    /// Max model steps per turn.
    #[serde(default = "default_max_steps")]
    pub max_steps: u32,
    /// Tool output truncation limit (bytes) when returned to the model.
    #[serde(default = "default_tool_output_limit")]
    pub tool_output_limit: usize,
    /// Auto-compact when context usage exceeds this fraction of the window.
    #[serde(default = "default_compact_threshold")]
    pub auto_compact_threshold: f64,
    /// UI language, e.g. "zh-TW".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Optional thought-translation endpoint (OpenAI compatible provider id + model).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translator: Option<TranslatorConfig>,
    #[serde(default)]
    pub providers: BTreeMap<String, ProviderConfig>,
    #[serde(default)]
    pub shell: ShellRules,
    #[serde(default, skip_serializing_if = "WebConfig::is_default")]
    pub web: WebConfig,
    #[serde(default, skip_serializing_if = "SkillsConfig::is_default")]
    pub skills: SkillsConfig,
    #[serde(default, skip_serializing_if = "AgentsConfig::is_default")]
    pub agents: AgentsConfig,
    #[serde(default, skip_serializing_if = "CheckpointsConfig::is_default")]
    pub checkpoints: CheckpointsConfig,
    #[serde(default, skip_serializing_if = "SandboxConfig::is_default")]
    pub sandbox: SandboxConfig,
    #[serde(default, skip_serializing_if = "RepoMapConfig::is_default")]
    pub repo_map: RepoMapConfig,
    /// Name conversations after their first answer (one small request to
    /// the conversation's model). Off: the first message's first line stays.
    #[serde(default = "yes", skip_serializing_if = "is_yes")]
    pub auto_title: bool,
    /// MCP servers, keyed by name (`[mcp_servers.<name>]`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
    /// Settings for every SSH host (`[ssh]`).
    #[serde(default, skip_serializing_if = "SshConfig::is_default")]
    pub ssh: SshConfig,
    /// SSH hosts the agent can work on, keyed by id (`[ssh_hosts.<id>]`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ssh_hosts: BTreeMap<String, SshHost>,
    #[serde(default, skip_serializing_if = "PersistentConfig::is_default")]
    pub persistent: PersistentConfig,
    /// Named extra system prompts (`[[system_prompts]]`) a conversation can
    /// pick from its model menu.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub system_prompts: Vec<PromptPreset>,
}

/// A named extra system prompt (「繁中技術寫作」, 「精簡回答」…).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptPreset {
    /// Stable id (conversations refer to it).
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub text: String,
}

impl Config {
    /// The extra system prompt for a conversation on `provider`/`model`:
    /// its own pick (`choice`), else the model's 「額外系統提示詞」. A preset
    /// deleted since falls back to the model's; `Off` gives none. Blank
    /// texts count as none.
    pub fn extra_prompt(
        &self,
        provider: &str,
        model: &str,
        choice: Option<&prism_protocol::ExtraPrompt>,
    ) -> Option<String> {
        use prism_protocol::ExtraPrompt;
        let model_own = || {
            self.providers
                .get(provider)
                .and_then(|p| p.model_override(model))
                .and_then(|o| o.system_prompt)
        };
        let text = match choice {
            Some(ExtraPrompt::Off) => None,
            Some(ExtraPrompt::Preset { id }) => match self.system_prompts.iter().find(|p| &p.id == id) {
                Some(p) => Some(p.text.clone()),
                None => model_own(),
            },
            None => model_own(),
        };
        text.map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
    }

    /// The sampling settings of `provider`/`model` (all unset when none).
    pub fn sampling(&self, provider: &str, model: &str) -> prism_protocol::Sampling {
        self.providers
            .get(provider)
            .and_then(|p| p.model_override(model))
            .map(|o| o.sampling)
            .unwrap_or_default()
    }
}

/// Keep working (`[persistent]`): conversations (groups and chats) that go on
/// working for hours or days (see prism_engine::persistent).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PersistentConfig {
    /// Master switch.
    pub enabled: bool,
    /// Closing the window while a run is active hides Prism to the menu bar.
    pub keep_running_when_closed: bool,
    /// Start Prism (hidden) when you log in.
    pub launch_at_login: bool,
    /// Keep the Mac from idle-sleeping while a run is working (never while resting).
    pub keep_awake_while_working: bool,
    /// `run` | `local_models_pause` | `pause_all`.
    pub on_battery: String,
    /// Runs working at the same time; the others wait their turn.
    pub max_parallel_runs: u32,
    /// All runs together, per local day; reached, every run pauses. 0 (the
    /// default): none, each run is bounded by its own limits. Only in
    /// config.toml.
    pub global_daily_cap_usd: f64,
    /// How long the person must be away before approvals queue instead of waiting.
    pub away_after_secs: u32,
    /// Unanswered requests expire (denied) after this.
    pub pending_expiry_hours: u32,
    /// Resume runs when Prism starts again after a quit or crash.
    pub resume_on_launch: bool,
    /// Notifications carry what happened (false: only "Group X needs you").
    pub notification_details: bool,
    /// A chat's run, unless chosen as it starts (the chip's popover): money
    /// for the whole run. A group's run takes its limits from the group (its
    /// panel). Only in config.toml; the popover starts from it.
    pub max_cost_usd: f64,
    /// Every run (chats and groups): money per local day. 0 (the default):
    /// none, a run's own budget bounds it. Only in config.toml.
    pub max_cost_per_day_usd: f64,
    /// A chat's run, unless chosen as it starts: hours from the start
    /// (renewable up to 7 days).
    pub deadline_hours: u32,
}

impl Default for PersistentConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            keep_running_when_closed: true,
            launch_at_login: false,
            keep_awake_while_working: false,
            on_battery: "local_models_pause".into(),
            max_parallel_runs: 2,
            global_daily_cap_usd: 0.0,
            away_after_secs: 120,
            pending_expiry_hours: 24,
            resume_on_launch: true,
            notification_details: true,
            max_cost_usd: 10.0,
            max_cost_per_day_usd: 0.0,
            deadline_hours: 24,
        }
    }
}

impl PersistentConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    /// The limits a chat's new run starts with (0 keeps a default; a per-day
    /// cap only when `max_cost_per_day_usd` is set).
    pub fn chat_budget(&self) -> prism_protocol::PersistentBudget {
        let mut b = prism_protocol::PersistentDefaults { always_on: false, max_cost_usd: self.max_cost_usd, max_cost_per_day_usd: 0.0, deadline_hours: self.deadline_hours }.budget();
        b.max_cost_per_day_usd = self.day_cap();
        b
    }

    /// The per-day cap of every run: `max_cost_per_day_usd` when set, else 0 (none).
    pub fn day_cap(&self) -> f64 {
        let day = self.max_cost_per_day_usd;
        if day.is_finite() && day > 0.0 {
            day
        } else {
            0.0
        }
    }
}

/// Subagents (`[agents]`): the model can hand a task to a separate agent with
/// its own context (see prism_engine::agent::subagent).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentsConfig {
    /// Offer the `spawn_agent` tool to the model.
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Subagents that run at the same time (1–8); more wait their turn.
    #[serde(default = "default_max_parallel")]
    pub max_parallel: u32,
}

fn default_max_parallel() -> u32 {
    4
}

impl Default for AgentsConfig {
    fn default() -> Self {
        Self { enabled: true, max_parallel: default_max_parallel() }
    }
}

impl AgentsConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// Checkpoints (`[checkpoints]`): a snapshot of the work folder before each
/// change, in a hidden git under `$PRISM_HOME/checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointsConfig {
    /// Take snapshots. Off: no new restore points (old ones still restore).
    #[serde(default = "yes")]
    pub enabled: bool,
}

impl Default for CheckpointsConfig {
    fn default() -> Self {
        Self { enabled: true }
    }
}

impl CheckpointsConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// How agent commands are confined (`[sandbox]`; see prism_engine::sandbox).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxMode {
    /// Commands run like any program the user starts.
    Off,
    /// Commands can read everything but write only in the conversation's
    /// folder, temp folders and the caches build tools use.
    #[default]
    WorkspaceWrite,
}

/// The sandbox for `shell` commands and background processes. Used where
/// the system has one (macOS for now); elsewhere commands run as before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxConfig {
    #[serde(default)]
    pub mode: SandboxMode,
    /// Let sandboxed commands use the network. Off: only this computer
    /// (localhost) can be reached.
    #[serde(default = "yes")]
    pub network: bool,
    /// More folders sandboxed commands may write in (absolute or `~/…`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub writable_roots: Vec<String>,
    /// Kinds of command (their first words, `xcrun simctl`) that run without
    /// the sandbox, in every conversation and group.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outside: Vec<String>,
}

impl Default for SandboxConfig {
    fn default() -> Self {
        Self { mode: SandboxMode::default(), network: true, writable_roots: Vec::new(), outside: Vec::new() }
    }
}

impl SandboxConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// The repo map (`[repo_map]`, see prism_engine::repomap). The `repo_map`
/// tool is always offered; these settings are about the automatic map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoMapConfig {
    /// Put a short map of the project into the first message of each new
    /// conversation (made once, so the prompt cache isn't disturbed).
    #[serde(default = "yes")]
    pub auto: bool,
    /// Size of that map in tokens (256–4096).
    #[serde(default = "default_auto_tokens")]
    pub auto_tokens: u32,
}

fn default_auto_tokens() -> u32 {
    1024
}

impl Default for RepoMapConfig {
    fn default() -> Self {
        Self { auto: true, auto_tokens: default_auto_tokens() }
    }
}

impl RepoMapConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// Skills (folders with a SKILL.md; see prism_engine::skills).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillsConfig {
    /// Names of skills switched off.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled: Vec<String>,
}

impl SkillsConfig {
    pub fn is_default(&self) -> bool {
        self.disabled.is_empty()
    }
}

/// Web access for the agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebConfig {
    /// Let the model use its provider's own web search when it has one
    /// (OpenAI Responses, Anthropic, a provider with `web_tools`). Billed by the provider per search.
    #[serde(default = "yes")]
    pub native_search: bool,
}

fn is_yes(b: &bool) -> bool {
    *b
}

fn yes() -> bool {
    true
}

impl Default for WebConfig {
    fn default() -> Self {
        Self { native_search: true }
    }
}

impl WebConfig {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranslatorConfig {
    pub provider: String,
    pub model: String,
    #[serde(default = "default_target_lang")]
    pub target_language: String,
}
fn default_target_lang() -> String {
    "zh-TW".into()
}

fn default_max_steps() -> u32 {
    50
}
fn default_tool_output_limit() -> usize {
    16 * 1024
}
fn default_compact_threshold() -> f64 {
    0.8
}

impl Default for Config {
    fn default() -> Self {
        Self {
            default: None,
            default_provider: None,
            default_model: None,
            effort: Effort::default(),
            mode: AgentMode::default(),
            approval_policy: ApprovalPolicy::default(),
            max_steps: default_max_steps(),
            tool_output_limit: default_tool_output_limit(),
            auto_compact_threshold: default_compact_threshold(),
            language: None,
            translator: None,
            providers: BTreeMap::new(),
            shell: ShellRules::default(),
            web: WebConfig::default(),
            skills: SkillsConfig::default(),
            agents: AgentsConfig::default(),
            checkpoints: CheckpointsConfig::default(),
            sandbox: SandboxConfig::default(),
            repo_map: RepoMapConfig::default(),
            auto_title: true,
            mcp_servers: BTreeMap::new(),
            ssh: SshConfig::default(),
            ssh_hosts: BTreeMap::new(),
            persistent: PersistentConfig::default(),
            system_prompts: Vec::new(),
        }
    }
}

/// `$PRISM_HOME` or `~/.prism`.
pub fn prism_home() -> PathBuf {
    if let Ok(h) = std::env::var("PRISM_HOME") {
        if !h.is_empty() {
            return PathBuf::from(h);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".prism")
}

pub fn config_path() -> PathBuf {
    prism_home().join("config.toml")
}

/// `PRISM_NO_KEYRING` is set: keys are kept as plaintext `api_key` in the config file.
pub fn keyring_disabled() -> bool {
    std::env::var_os("PRISM_NO_KEYRING").is_some()
}

fn invalid(
    code: ErrorCode,
    message: impl Into<String>,
    provider: Option<&str>,
    field: &str,
) -> ConfigError {
    let mut i = ProviderErrorInfo::new(code)
        .with_message(message)
        .with_field(field);
    i.provider = provider.map(str::to_string);
    ConfigError::Invalid(i)
}

/// Provider ids: 1–64 chars of `a-z A-Z 0-9 . _ -` (used in URLs, keyring names and `provider/model`).
pub fn valid_provider_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

impl Config {
    /// Load from the default path; returns `Config::default()` if missing.
    pub fn load() -> Result<Self> {
        Self::load_from(&config_path())
    }

    /// Load and migrate v0.1 fields (see [`Config::migrate`]).
    pub fn load_from(path: &Path) -> Result<Self> {
        match std::fs::read_to_string(path) {
            Ok(s) => {
                let mut c: Config = toml::from_str(&s)?;
                c.migrate();
                Ok(c)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(ConfigError::Io {
                path: path.to_path_buf(),
                source: e,
            }),
        }
    }

    pub fn save(&self) -> Result<()> {
        self.save_to(&config_path())
    }

    pub fn save_to(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| ConfigError::Io {
                path: parent.to_path_buf(),
                source: e,
            })?;
        }
        let s = toml::to_string_pretty(self)?;
        let tmp = path.with_extension("toml.tmp");
        std::fs::write(&tmp, s).map_err(|e| ConfigError::Io {
            path: tmp.clone(),
            source: e,
        })?;
        std::fs::rename(&tmp, path).map_err(|e| ConfigError::Io {
            path: path.to_path_buf(),
            source: e,
        })?;
        Ok(())
    }

    pub fn provider(&self, id: &str) -> Result<&ProviderConfig> {
        self.providers
            .get(id)
            .ok_or_else(|| ConfigError::UnknownProvider(id.to_string()))
    }

    /// Default model, if it points at an existing provider.
    pub fn default_model_ref(&self) -> Option<&ModelRef> {
        self.default
            .as_ref()
            .filter(|d| self.providers.contains_key(&d.provider))
    }

    /// Upgrade v0.1 fields in place (idempotent). Returns what changed.
    ///
    /// - `default_provider` / `default_model` → `default = {provider, model}`
    ///   (a provider without a model uses its first enabled model; a model
    ///   without a provider uses the first provider).
    /// - `context_windows` → `model_overrides.<model>.context`.
    /// - providers without `preset` whose URL matches a curated preset get
    ///   `preset` (+ `variant`); local Ollama / LM Studio ports also get
    ///   `server` and `location`.
    pub fn migrate(&mut self) -> Vec<String> {
        let mut notes = Vec::new();
        let legacy_p = self.default_provider.take().filter(|s| !s.is_empty());
        let legacy_m = self.default_model.take().filter(|s| !s.is_empty());
        if legacy_p.is_some() || legacy_m.is_some() {
            let provider = legacy_p
                .or_else(|| self.default.as_ref().map(|d| d.provider.clone()))
                .or_else(|| self.providers.keys().next().cloned());
            if let Some(provider) = provider {
                let model = legacy_m
                    .or_else(|| {
                        self.default
                            .as_ref()
                            .filter(|d| d.provider == provider)
                            .map(|d| d.model.clone())
                    })
                    .or_else(|| {
                        self.providers
                            .get(&provider)
                            .and_then(|p| p.enabled_models.first().cloned())
                    });
                if let Some(model) = model {
                    self.default = Some(ModelRef { provider, model });
                    notes.push("default_model".to_string());
                }
            }
        }
        for (id, p) in self.providers.iter_mut() {
            if !p.context_windows.is_empty() {
                for (m, ctx) in std::mem::take(&mut p.context_windows) {
                    p.model_overrides
                        .entry(m)
                        .or_default()
                        .context
                        .get_or_insert(ctx);
                }
                notes.push(format!("{id}.context_windows"));
            }
            if p.preset.is_none() {
                if let Some((preset, variant, server)) = presets::infer(&p.base_url, p.kind) {
                    p.preset = Some(preset);
                    p.variant = variant;
                    if let Some(server) = server {
                        let is_cloud = endpoint::parse_loose(&p.base_url)
                            .map(|u| u.host == "ollama.com")
                            .unwrap_or(false);
                        p.location = Some(if is_cloud {
                            Location::Cloud
                        } else if endpoint::is_local_url(&p.base_url)
                            && endpoint::parse_loose(&p.base_url)
                                .map(|u| {
                                    endpoint::classify_host(&u.host)
                                        == endpoint::HostClass::Loopback
                                })
                                .unwrap_or(false)
                        {
                            Location::Local
                        } else {
                            Location::Lan
                        });
                        p.server = Some(server);
                    }
                    notes.push(format!("{id}.preset"));
                }
            }
        }
        notes
    }

    /// Drop references to providers that no longer exist (default model,
    /// translator). Returns warnings describing what was cleared.
    pub fn repair_references(&mut self) -> Vec<ConfigWarning> {
        let mut w = Vec::new();
        if let Some(d) = &self.default {
            if !self.providers.contains_key(&d.provider) {
                w.push(ConfigWarning {
                    code: "default_cleared".into(),
                    message: format!(
                        "The default model pointed at the removed provider '{}'.",
                        d.provider
                    ),
                    provider: Some(d.provider.clone()),
                    field: Some("default".into()),
                });
                self.default = None;
            }
        }
        if let Some(t) = &self.translator {
            if !self.providers.contains_key(&t.provider) {
                w.push(ConfigWarning {
                    code: "translator_cleared".into(),
                    message: format!(
                        "The translator pointed at the removed provider '{}'.",
                        t.provider
                    ),
                    provider: Some(t.provider.clone()),
                    field: Some("translator".into()),
                });
                self.translator = None;
            }
        }
        w
    }

    /// Validate and normalise before saving. Normalises base URLs (scheme,
    /// `/v1`, `/chat/completions`, self-hosted host rules), trims names and
    /// model lists, fills URL templates; fails when a provider id or URL is
    /// invalid, a required field is empty, or the default model / translator
    /// point at a missing provider.
    pub fn validate(&mut self) -> Result<Vec<ConfigWarning>> {
        self.migrate();
        let mut warnings = Vec::new();
        let mut seen_prompts = std::collections::HashSet::new();
        self.system_prompts.retain_mut(|pp| {
            pp.id = pp.id.trim().to_string();
            pp.name = pp.name.trim().to_string();
            !pp.id.is_empty() && !pp.name.is_empty() && seen_prompts.insert(pp.id.clone())
        });
        for (id, p) in self.providers.iter_mut() {
            if !valid_provider_id(id) {
                return Err(invalid(
                    ErrorCode::InvalidConfig,
                    format!("Invalid provider id '{id}' (use letters, digits, '.', '_' or '-')."),
                    Some(id),
                    "id",
                ));
            }
            p.name = p
                .name
                .as_ref()
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty());
            p.api_key_env = p
                .api_key_env
                .as_ref()
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty());
            let mut seen = std::collections::HashSet::new();
            p.enabled_models = std::mem::take(&mut p.enabled_models)
                .into_iter()
                .map(|m| m.trim().to_string())
                .filter(|m| !m.is_empty() && seen.insert(m.clone()))
                .collect();
            for o in p.model_overrides.values_mut() {
                o.normalize();
            }
            p.model_overrides.retain(|_, o| !o.is_empty());
            if p.server
                .as_deref()
                .is_some_and(|s| servers::spec(s).is_none())
            {
                return Err(invalid(
                    ErrorCode::InvalidConfig,
                    format!(
                        "Unknown server type '{}'.",
                        p.server.as_deref().unwrap_or("")
                    ),
                    Some(id),
                    "server",
                ));
            }
            if p.location == Some(Location::Cloud) {
                if let Some(url) = p
                    .server
                    .as_deref()
                    .and_then(servers::spec)
                    .and_then(|s| s.cloud_url)
                {
                    if p.base_url.trim().is_empty() {
                        p.base_url = url.to_string();
                    }
                }
            }
            if p.base_url.trim().is_empty() {
                if let (Some(s), Some(Location::Local)) =
                    (p.server.as_deref().and_then(servers::spec), p.location)
                {
                    p.base_url = format!("127.0.0.1:{}", s.default_port);
                }
            }
            if p.base_url.trim().is_empty() {
                return Err(invalid(
                    ErrorCode::InvalidUrl,
                    "The base URL is empty.",
                    Some(id),
                    "base_url",
                ));
            }
            if p.base_url.contains('{') {
                p.base_url = endpoint::fill_template(&p.base_url, &p.vars).map_err(|var| {
                    invalid(
                        ErrorCode::InvalidConfig,
                        format!("Fill in '{var}' for the URL."),
                        Some(id),
                        &format!("vars.{var}"),
                    )
                })?;
            }
            let spec = endpoint::EndpointSpec::for_provider(p);
            let (norm, w) = endpoint::normalize(&p.base_url, spec).map_err(|mut e| {
                e.provider = Some(id.clone());
                ConfigError::Invalid(e)
            })?;
            p.base_url = norm;
            warnings.extend(w.into_iter().map(|mut x| {
                x.provider = Some(id.clone());
                x
            }));
        }
        if let Some(d) = &mut self.default {
            d.model = d.model.trim().to_string();
            if !self.providers.contains_key(&d.provider) {
                return Err(invalid(
                    ErrorCode::UnknownProvider,
                    format!(
                        "The default model's provider '{}' does not exist.",
                        d.provider
                    ),
                    Some(&d.provider),
                    "default",
                ));
            }
            if d.model.is_empty() {
                return Err(invalid(
                    ErrorCode::InvalidConfig,
                    "The default model is empty.",
                    Some(&d.provider),
                    "default",
                ));
            }
        }
        for (name, s) in self.mcp_servers.iter_mut() {
            if !mcp::valid_server_name(name) {
                return Err(invalid(
                    ErrorCode::InvalidConfig,
                    format!(
                        "Invalid MCP server name '{name}' (use letters, digits, '_' or '-', at most 32 characters)."
                    ),
                    Some(name),
                    "name",
                ));
            }
            s.normalize();
            match (s.command.is_some(), s.url.is_some()) {
                (true, true) => {
                    return Err(invalid(
                        ErrorCode::InvalidConfig,
                        format!("MCP server '{name}' sets both `command` and `url`; use one transport."),
                        Some(name),
                        "url",
                    ))
                }
                (false, false) => {
                    return Err(invalid(
                        ErrorCode::InvalidConfig,
                        format!(
                            "MCP server '{name}' needs either `command` (stdio) or `url` (HTTP)."
                        ),
                        Some(name),
                        "command",
                    ))
                }
                (false, true) => {
                    if !mcp::valid_server_url(s.url.as_deref().unwrap_or_default()) {
                        return Err(invalid(
                            ErrorCode::InvalidUrl,
                            "An MCP server URL must start with http:// or https://.",
                            Some(name),
                            "url",
                        ));
                    }
                }
                (true, false) => {}
            }
        }
        if let Err((id, field, message)) = ssh::validate(&mut self.ssh, &mut self.ssh_hosts) {
            return Err(invalid(ErrorCode::InvalidConfig, message, Some(&id), field));
        }
        if let Some(t) = &self.translator {
            if !self.providers.contains_key(&t.provider) {
                return Err(invalid(
                    ErrorCode::UnknownProvider,
                    format!("The translator's provider '{}' does not exist.", t.provider),
                    Some(&t.provider),
                    "translator",
                ));
            }
        }
        Ok(warnings)
    }

    /// A free provider id from `base`: `base`, `base-2`, `base-3` …
    pub fn allocate_id(&self, base: &str) -> String {
        let mut slug: String = base
            .to_ascii_lowercase()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        slug = slug.trim_matches('-').to_string();
        if slug.is_empty() {
            slug = "provider".into();
        }
        slug.truncate(56);
        if !self.providers.contains_key(&slug) {
            return slug;
        }
        (2..)
            .map(|n| format!("{slug}-{n}"))
            .find(|id| !self.providers.contains_key(id))
            .expect("unbounded")
    }

    /// Resolve API key for provider `id` (env -> keyring -> plaintext).
    pub fn resolve_api_key(&self, id: &str) -> Result<Option<String>> {
        self.resolve_api_key_with(id, &OsKeyring)
    }

    /// Like [`Config::resolve_api_key`] with an explicit key store.
    pub fn resolve_api_key_with(&self, id: &str, store: &dyn KeyStore) -> Result<Option<String>> {
        let p = self.provider(id)?;
        if let Some(env) = &p.api_key_env {
            if let Ok(v) = std::env::var(env) {
                if !v.is_empty() {
                    return Ok(Some(v));
                }
            }
        }
        if store.enabled() {
            if let Ok(Some(k)) = store.get(id) {
                return Ok(Some(k));
            }
        }
        Ok(p.api_key.clone().filter(|k| !k.is_empty()))
    }

    /// Where the key of provider `id` comes from: `env` | `keyring` | `config` | `none`.
    pub fn key_source_with(&self, id: &str, store: &dyn KeyStore) -> &'static str {
        let Ok(p) = self.provider(id) else {
            return "none";
        };
        if p.auth == Some(AuthType::Chatgpt) {
            return "chatgpt";
        }
        if p.api_key_env
            .as_ref()
            .and_then(|e| std::env::var(e).ok())
            .is_some_and(|v| !v.is_empty())
        {
            return "env";
        }
        if store.enabled() && matches!(store.get(id), Ok(Some(_))) {
            return "keyring";
        }
        if p.api_key.as_deref().is_some_and(|k| !k.is_empty()) {
            return "config";
        }
        "none"
    }
}

/// Secret storage for API keys (the OS keyring in production; injectable for tests).
pub trait KeyStore: Send + Sync {
    /// False: keys live as plaintext `api_key` in the config file instead
    /// (the OS keyring is off when `PRISM_NO_KEYRING` is set).
    fn enabled(&self) -> bool {
        !keyring_disabled()
    }
    fn get(&self, provider_id: &str) -> Result<Option<String>>;
    fn set(&self, provider_id: &str, key: &str) -> Result<()>;
    fn delete(&self, provider_id: &str) -> Result<()>;
}

/// The OS keyring: one item (service `prism`, account `providers`) holds
/// every key, see [`get_keyring_key`].
pub struct OsKeyring;

impl KeyStore for OsKeyring {
    fn get(&self, provider_id: &str) -> Result<Option<String>> {
        get_keyring_key(provider_id)
    }
    fn set(&self, provider_id: &str, key: &str) -> Result<()> {
        set_keyring_key(provider_id, key)
    }
    fn delete(&self, provider_id: &str) -> Result<()> {
        delete_keyring_key(provider_id)
    }
}

// ── One keychain item for every key ────────────────────────────────────────
//
// All provider keys live in a single keychain item (service `prism`, account
// `providers`, JSON). On macOS an app that isn't on an item's access list is
// asked for the password once per item, so one item means at most one prompt
// per launch, however many providers have keys.
//
// Keys saved by earlier versions (one item per provider, account
// `provider:<id>`) are moved in the first time they're needed. The old item
// is only read, not deleted then (that could ask again); the provider is
// recorded as migrated so it's never read again, and the old item goes when
// the provider's key is removed.

const VAULT_ACCOUNT: &str = "providers";

fn legacy_account(provider_id: &str) -> String {
    format!("provider:{provider_id}")
}

/// Raw keychain items by account (the OS keyring in production).
trait RawItems {
    fn read(&self, account: &str) -> Result<Option<String>>;
    fn write(&self, account: &str, value: &str) -> Result<()>;
    fn remove(&self, account: &str) -> Result<()>;
}

struct SystemItems;

impl SystemItems {
    fn entry(account: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(KEYRING_SERVICE, account).map_err(|e| ConfigError::Keyring(e.to_string()))
    }
}

impl RawItems for SystemItems {
    fn read(&self, account: &str) -> Result<Option<String>> {
        match Self::entry(account)?.get_password() {
            Ok(p) => Ok(Some(p)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(ConfigError::Keyring(e.to_string())),
        }
    }
    fn write(&self, account: &str, value: &str) -> Result<()> {
        Self::entry(account)?
            .set_password(value)
            .map_err(|e| ConfigError::Keyring(e.to_string()))
    }
    fn remove(&self, account: &str) -> Result<()> {
        match Self::entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(ConfigError::Keyring(e.to_string())),
        }
    }
}

/// The JSON kept in the `providers` item.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct VaultData {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    keys: BTreeMap<String, String>,
    /// Providers whose per-provider item from an earlier version was handled.
    #[serde(default)]
    migrated: std::collections::BTreeSet<String>,
}

/// In-process copy of the vault (read once per launch).
#[derive(Default)]
struct Vault {
    data: Option<VaultData>,
}

impl Vault {
    fn load(&mut self, raw: &dyn RawItems) -> Result<&mut VaultData> {
        if self.data.is_none() {
            let data = match raw.read(VAULT_ACCOUNT)? {
                // Unreadable JSON is an error, not an empty vault: saving over
                // it would lose every key.
                Some(text) => serde_json::from_str(&text)
                    .map_err(|e| ConfigError::Keyring(format!("the saved keys can't be read: {e}")))?,
                None => VaultData { version: 1, ..Default::default() },
            };
            self.data = Some(data);
        }
        Ok(self.data.as_mut().expect("loaded"))
    }

    fn save(&self, raw: &dyn RawItems) -> Result<()> {
        let data = self.data.as_ref().expect("loaded before saving");
        let text = serde_json::to_string(data).map_err(|e| ConfigError::Keyring(e.to_string()))?;
        raw.write(VAULT_ACCOUNT, &text)
    }

    fn get(&mut self, raw: &dyn RawItems, id: &str) -> Result<Option<String>> {
        let data = self.load(raw)?;
        if let Some(k) = data.keys.get(id) {
            return Ok(Some(k.clone()));
        }
        if data.migrated.contains(id) {
            return Ok(None);
        }
        let old = raw.read(&legacy_account(id))?;
        let data = self.load(raw)?;
        data.migrated.insert(id.to_string());
        if let Some(k) = &old {
            data.keys.insert(id.to_string(), k.clone());
        }
        // Without an old item there is nothing to record durably: keep the
        // note in memory only, so a provider without a key costs no write.
        if old.is_some() {
            self.save(raw)?;
        }
        Ok(old)
    }

    fn set(&mut self, raw: &dyn RawItems, id: &str, key: &str) -> Result<()> {
        let data = self.load(raw)?;
        let before = data.clone();
        data.keys.insert(id.to_string(), key.to_string());
        data.migrated.insert(id.to_string());
        if let Err(e) = self.save(raw) {
            self.data = Some(before);
            return Err(e);
        }
        Ok(())
    }

    fn delete(&mut self, raw: &dyn RawItems, id: &str) -> Result<()> {
        let data = self.load(raw)?;
        let before = data.clone();
        let had = data.keys.remove(id).is_some();
        data.migrated.insert(id.to_string());
        if had {
            if let Err(e) = self.save(raw) {
                self.data = Some(before);
                return Err(e);
            }
        }
        // Also the per-provider item an earlier version may have left.
        raw.remove(&legacy_account(id))
    }
}

fn vault() -> &'static std::sync::Mutex<Vault> {
    static VAULT: std::sync::OnceLock<std::sync::Mutex<Vault>> = std::sync::OnceLock::new();
    VAULT.get_or_init(Default::default)
}

fn with_vault<T>(f: impl FnOnce(&mut Vault, &dyn RawItems) -> Result<T>) -> Result<T> {
    let mut v = vault().lock().unwrap_or_else(|e| e.into_inner());
    f(&mut v, &SystemItems)
}

pub fn get_keyring_key(provider_id: &str) -> Result<Option<String>> {
    with_vault(|v, raw| v.get(raw, provider_id))
}

pub fn set_keyring_key(provider_id: &str, key: &str) -> Result<()> {
    with_vault(|v, raw| v.set(raw, provider_id, key))
}

pub fn delete_keyring_key(provider_id: &str) -> Result<()> {
    with_vault(|v, raw| v.delete(raw, provider_id))
}

/// Mask a secret for logs: keeps first 4 and last 2 chars.
pub fn mask_secret(s: &str) -> String {
    let n = s.chars().count();
    if n <= 8 {
        return "****".into();
    }
    let head: String = s.chars().take(4).collect();
    let tail: String = s.chars().skip(n - 2).collect();
    format!("{head}…{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_map_section() {
        // Left out while default; read back when set.
        let text = toml::to_string(&Config::default()).unwrap();
        assert!(!text.contains("repo_map"), "{text}");
        let c: Config = toml::from_str("[repo_map]\nauto = false\n").unwrap();
        assert_eq!(c.repo_map, RepoMapConfig { auto: false, auto_tokens: 1024 });
        assert!(toml::to_string(&c).unwrap().contains("[repo_map]"));
    }

    /// In-memory keychain items that count reads.
    #[derive(Default)]
    struct MemItems {
        items: std::sync::Mutex<BTreeMap<String, String>>,
        reads: std::sync::Mutex<Vec<String>>,
    }
    impl RawItems for MemItems {
        fn read(&self, account: &str) -> Result<Option<String>> {
            self.reads.lock().unwrap().push(account.to_string());
            Ok(self.items.lock().unwrap().get(account).cloned())
        }
        fn write(&self, account: &str, value: &str) -> Result<()> {
            self.items.lock().unwrap().insert(account.to_string(), value.to_string());
            Ok(())
        }
        fn remove(&self, account: &str) -> Result<()> {
            self.items.lock().unwrap().remove(account);
            Ok(())
        }
    }

    #[test]
    fn keys_share_one_keychain_item_and_old_items_move_in_once() {
        let raw = MemItems::default();
        raw.write("provider:claude", "sk-old-claude").unwrap();
        raw.write("provider:qwen", "sk-old-qwen").unwrap();

        // First launch after the update: each old item is read once.
        let mut v = Vault::default();
        assert_eq!(v.get(&raw, "claude").unwrap().as_deref(), Some("sk-old-claude"));
        assert_eq!(v.get(&raw, "qwen").unwrap().as_deref(), Some("sk-old-qwen"));
        assert_eq!(v.get(&raw, "ollama").unwrap(), None);
        assert_eq!(v.get(&raw, "claude").unwrap().as_deref(), Some("sk-old-claude"));
        let reads = raw.reads.lock().unwrap().clone();
        assert_eq!(reads, vec!["providers", "provider:claude", "provider:qwen", "provider:ollama"]);

        // Next launch: one read of the shared item, nothing else.
        raw.reads.lock().unwrap().clear();
        let mut v = Vault::default();
        assert_eq!(v.get(&raw, "claude").unwrap().as_deref(), Some("sk-old-claude"));
        assert_eq!(v.get(&raw, "qwen").unwrap().as_deref(), Some("sk-old-qwen"));
        assert_eq!(v.get(&raw, "ollama").unwrap(), None);
        assert_eq!(*raw.reads.lock().unwrap(), vec!["providers".to_string(), "provider:ollama".to_string()]);

        // Setting and deleting go through the shared item; deleting also
        // removes the old per-provider item.
        v.set(&raw, "claude", "sk-new").unwrap();
        v.set(&raw, "groq", "gsk-1").unwrap();
        v.delete(&raw, "qwen").unwrap();
        assert!(!raw.items.lock().unwrap().contains_key("provider:qwen"));
        let mut v = Vault::default();
        assert_eq!(v.get(&raw, "claude").unwrap().as_deref(), Some("sk-new"));
        assert_eq!(v.get(&raw, "groq").unwrap().as_deref(), Some("gsk-1"));
        assert_eq!(v.get(&raw, "qwen").unwrap(), None, "a deleted key doesn't come back from the old item");
        let saved: serde_json::Value = serde_json::from_str(&raw.items.lock().unwrap()["providers"]).unwrap();
        assert_eq!(saved["version"], 1);
        assert!(saved["keys"].get("qwen").is_none());
    }

    #[test]
    fn unreadable_vault_is_an_error_not_an_empty_one() {
        let raw = MemItems::default();
        raw.write("providers", "{not json").unwrap();
        let mut v = Vault::default();
        assert!(v.get(&raw, "claude").is_err());
        assert!(v.set(&raw, "claude", "sk").is_err());
        assert_eq!(raw.items.lock().unwrap()["providers"], "{not json", "left untouched");
    }

    #[test]
    fn roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let mut c = Config {
            default: Some(ModelRef {
                provider: "qwen".into(),
                model: "m".into(),
            }),
            ..Default::default()
        };
        c.providers.insert(
            "qwen".into(),
            ProviderConfig {
                kind: ProviderKind::OpenaiCompat,
                base_url: "http://x/v1".into(),
                ..Default::default()
            },
        );
        c.save_to(&path).unwrap();
        let c2 = Config::load_from(&path).unwrap();
        assert_eq!(c, c2);
    }

    #[test]
    fn sandbox_section() {
        // Left out while default (workspace write, network on).
        let c = Config::default();
        assert!(!toml::to_string(&c).unwrap().contains("[sandbox]"));
        let c: Config = toml::from_str("[sandbox]\nmode = \"off\"\n").unwrap();
        assert_eq!(c.sandbox.mode, SandboxMode::Off);
        assert!(c.sandbox.network, "network defaults to on");
        let c: Config = toml::from_str("[sandbox]\nnetwork = false\nwritable_roots = [\"~/.rustup\"]\n").unwrap();
        assert_eq!(c.sandbox.mode, SandboxMode::WorkspaceWrite);
        assert!(!c.sandbox.network);
        assert_eq!(c.sandbox.writable_roots, vec!["~/.rustup".to_string()]);
        let c: Config = toml::from_str("[sandbox]\noutside = [\"xcrun simctl\"]\n").unwrap();
        assert!(toml::to_string(&c).unwrap().contains("outside = [\"xcrun simctl\"]"));
        let back: Config = toml::from_str(&toml::to_string(&c).unwrap()).unwrap();
        assert_eq!(back.sandbox, c.sandbox);
    }

    #[test]
    fn mask() {
        assert_eq!(mask_secret("sk-abcdefghijkl"), "sk-a…kl");
    }
}

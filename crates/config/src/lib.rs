//! Prism configuration: `~/.prism/config.toml` (or `$PRISM_HOME/config.toml`),
//! provider definitions and API-key storage in the OS keyring.
//!
//! API key resolution order for a provider:
//! 1. env var named by `api_key_env` (if set and non-empty)
//! 2. OS keyring entry (service `prism`, account `provider:<id>`)
//! 3. plaintext `api_key` in the TOML (discouraged; for dev/CI only)

pub mod projects;
pub use projects::Project;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use prism_protocol::{AgentMode, ApprovalPolicy, Effort};
use serde::{Deserialize, Serialize};

pub const KEYRING_SERVICE: &str = "prism";

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("io error at {path}: {source}")]
    Io { path: PathBuf, source: std::io::Error },
    #[error("invalid config toml: {0}")]
    Parse(#[from] toml::de::Error),
    #[error("serialize config: {0}")]
    Serialize(#[from] toml::ser::Error),
    #[error("keyring: {0}")]
    Keyring(String),
    #[error("unknown provider '{0}'")]
    UnknownProvider(String),
}

pub type Result<T> = std::result::Result<T, ConfigError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ProviderConfig {
    pub kind: ProviderKind,
    /// Display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    /// Plaintext key (discouraged). Prefer keyring.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Pinned model ids (shown even if list_models fails).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    /// Extra HTTP headers.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// Per-model overrides of context window (when Models.dev doesn't know the model).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub context_windows: BTreeMap<String, u64>,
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
    ["ls", "pwd", "cat", "head", "tail", "wc", "echo", "git status", "git diff", "git log", "rg", "grep", "find", "which"]
        .iter()
        .map(|s| s.to_string())
        .collect()
}
fn default_deny() -> Vec<String> {
    ["rm -rf /", "rm -rf ~", "rm -rf /*", ":(){ :|:& };:", "mkfs", "dd if=", "shutdown", "reboot", "> /dev/sd"]
        .iter()
        .map(|s| s.to_string())
        .collect()
}
fn default_timeout() -> u64 {
    120
}

impl Default for ShellRules {
    fn default() -> Self {
        Self { allow: default_allow(), deny: default_deny(), timeout_secs: default_timeout() }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Config {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".prism")
}

pub fn config_path() -> PathBuf {
    prism_home().join("config.toml")
}

impl Config {
    /// Load from the default path; returns `Config::default()` if missing.
    pub fn load() -> Result<Self> {
        Self::load_from(&config_path())
    }

    pub fn load_from(path: &Path) -> Result<Self> {
        match std::fs::read_to_string(path) {
            Ok(s) => Ok(toml::from_str(&s)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(ConfigError::Io { path: path.to_path_buf(), source: e }),
        }
    }

    pub fn save(&self) -> Result<()> {
        self.save_to(&config_path())
    }

    pub fn save_to(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| ConfigError::Io { path: parent.to_path_buf(), source: e })?;
        }
        let s = toml::to_string_pretty(self)?;
        let tmp = path.with_extension("toml.tmp");
        std::fs::write(&tmp, s).map_err(|e| ConfigError::Io { path: tmp.clone(), source: e })?;
        std::fs::rename(&tmp, path).map_err(|e| ConfigError::Io { path: path.to_path_buf(), source: e })?;
        Ok(())
    }

    pub fn provider(&self, id: &str) -> Result<&ProviderConfig> {
        self.providers.get(id).ok_or_else(|| ConfigError::UnknownProvider(id.to_string()))
    }

    /// Resolve API key for provider `id` (env -> keyring -> plaintext).
    pub fn resolve_api_key(&self, id: &str) -> Result<Option<String>> {
        let p = self.provider(id)?;
        if let Some(env) = &p.api_key_env {
            if let Ok(v) = std::env::var(env) {
                if !v.is_empty() {
                    return Ok(Some(v));
                }
            }
        }
        if std::env::var("PRISM_NO_KEYRING").is_err() {
            if let Ok(Some(k)) = get_keyring_key(id) {
                return Ok(Some(k));
            }
        }
        Ok(p.api_key.clone().filter(|k| !k.is_empty()))
    }
}

fn entry(provider_id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("provider:{provider_id}")).map_err(|e| ConfigError::Keyring(e.to_string()))
}

/// Per-process cache of keychain lookups. On macOS every keychain read by a
/// binary that is not on the item's access list shows a password prompt, so
/// read each provider's key at most once per launch.
fn key_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, Option<String>>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Option<String>>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub fn get_keyring_key(provider_id: &str) -> Result<Option<String>> {
    if let Some(hit) = key_cache().lock().ok().and_then(|c| c.get(provider_id).cloned()) {
        return Ok(hit);
    }
    let found = match entry(provider_id)?.get_password() {
        Ok(p) => Some(p),
        Err(keyring::Error::NoEntry) => None,
        // Denied / other errors are not cached so the user can retry.
        Err(e) => return Err(ConfigError::Keyring(e.to_string())),
    };
    if let Ok(mut c) = key_cache().lock() {
        c.insert(provider_id.to_string(), found.clone());
    }
    Ok(found)
}

pub fn set_keyring_key(provider_id: &str, key: &str) -> Result<()> {
    entry(provider_id)?.set_password(key).map_err(|e| ConfigError::Keyring(e.to_string()))?;
    if let Ok(mut c) = key_cache().lock() {
        c.insert(provider_id.to_string(), Some(key.to_string()));
    }
    Ok(())
}

pub fn delete_keyring_key(provider_id: &str) -> Result<()> {
    match entry(provider_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {
            if let Ok(mut c) = key_cache().lock() {
                c.insert(provider_id.to_string(), None);
            }
            Ok(())
        }
        Err(e) => Err(ConfigError::Keyring(e.to_string())),
    }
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
    fn roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let mut c = Config::default();
        c.default_provider = Some("qwen".into());
        c.providers.insert(
            "qwen".into(),
            ProviderConfig { kind: ProviderKind::OpenaiCompat, base_url: "http://x/v1".into(), ..Default::default() },
        );
        c.save_to(&path).unwrap();
        let c2 = Config::load_from(&path).unwrap();
        assert_eq!(c, c2);
    }

    #[test]
    fn mask() {
        assert_eq!(mask_secret("sk-abcdefghijkl"), "sk-a…kl");
    }
}

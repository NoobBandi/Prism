//! MCP (Model Context Protocol) servers: `[mcp_servers.<name>]`.
//!
//! The TOML shape matches Codex's `[mcp_servers.<name>]` sections, so a server
//! definition can be copied from a Codex config:
//!
//! ```toml
//! [mcp_servers.files]
//! command = "npx"
//! args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
//! env = { NODE_DEBUG = "0" }
//! enabled_tools = ["read_file", "list_directory"]
//!
//! [mcp_servers.corp]
//! url = "https://mcp.example.com/mcp"
//! bearer_token_env_var = "CORP_MCP_TOKEN"
//! ```
//!
//! Exactly one of `command` (stdio child process) / `url` (streamable HTTP)
//! selects the transport.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Default time a server may take for `initialize` and `tools/list`.
pub const DEFAULT_STARTUP_TIMEOUT_SEC: u64 = 10;
/// The same for a server a package runner starts: the first start downloads it.
pub const RUNNER_STARTUP_TIMEOUT_SEC: u64 = 90;
/// Default time one `tools/call` may take.
pub const DEFAULT_TOOL_TIMEOUT_SEC: u64 = 60;

/// MCP server names: 1–32 chars of `a-z A-Z 0-9 _ -`. They appear verbatim in
/// the tool names sent to the model (`mcp__<server>__<tool>`).
pub fn valid_server_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// A URL the streamable HTTP transport can talk to.
pub fn valid_server_url(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

/// `[mcp_servers.<name>.oauth]`: for servers that don't let apps register
/// themselves (Codex's names).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct McpOAuthConfig {
    /// The client id made in the service's own settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// The port of the callback address given there, when it isn't Prism's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback_port: Option<u16>,
}

/// The keyring name of server `name`'s bearer token. Provider ids have no
/// `:`, so it can't be one of theirs.
pub fn token_key(name: &str) -> String {
    format!("mcp:{name}")
}

fn yes() -> bool {
    true
}

fn trimmed(opt: &Option<String>) -> Option<String> {
    opt.as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct McpServerConfig {
    /// Executable of a stdio server (`npx`, `mcp-server-fs` …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Arguments of the stdio server.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// Extra environment variables for the child process (added to the
    /// inherited environment).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Working directory of the child process (default: Prism's).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Streamable HTTP endpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Name of the environment variable holding the bearer token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_token_env_var: Option<String>,
    /// The bearer token typed in Settings is in the OS keyring, under
    /// [`token_key`].
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub token_saved: bool,
    /// Plaintext bearer token (discouraged): where a typed token goes when
    /// the OS keyring is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_token: Option<String>,
    /// Extra HTTP headers.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub http_headers: BTreeMap<String, String>,
    /// Signing in in the browser with a client id made by hand.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth: Option<McpOAuthConfig>,
    /// `false`: keep the server configured but do not start it.
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Timeout for `initialize` / `tools/list` (default 10 s; 90 s when `npx`,
    /// `uvx`, `docker` and the like start the server).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_timeout_sec: Option<u64>,
    /// Timeout for one `tools/call` (default 60 s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_timeout_sec: Option<u64>,
    /// Allow-list of tool names (as the server reports them). `None`: all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_tools: Option<Vec<String>>,
    /// Tools never offered to the model.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled_tools: Vec<String>,
}

impl McpServerConfig {
    /// `true` for the streamable HTTP transport (`url` set).
    pub fn is_http(&self) -> bool {
        self.url.is_some()
    }

    /// `"stdio"` or `"http"`.
    pub fn transport(&self) -> &'static str {
        if self.url.is_some() {
            "http"
        } else {
            "stdio"
        }
    }

    pub fn oauth_client_id(&self) -> Option<&str> {
        self.oauth.as_ref()?.client_id.as_deref()
    }

    /// The config itself says what goes into `Authorization`: signing in in
    /// the browser would change nothing.
    pub fn sends_own_auth(&self) -> bool {
        self.bearer_token_env_var.is_some() || self.http_headers.keys().any(|k| k.trim().eq_ignore_ascii_case("authorization"))
    }

    pub fn startup_timeout(&self) -> Duration {
        let default = if self.uses_runner() { RUNNER_STARTUP_TIMEOUT_SEC } else { DEFAULT_STARTUP_TIMEOUT_SEC };
        Duration::from_secs(self.startup_timeout_sec.unwrap_or(default))
    }

    /// The command downloads the server the first time it runs.
    fn uses_runner(&self) -> bool {
        let Some(cmd) = self.command.as_deref() else { return false };
        let name = cmd.rsplit(['/', '\\']).next().unwrap_or(cmd).to_ascii_lowercase();
        let name = name.trim_end_matches(".cmd").trim_end_matches(".exe");
        matches!(name, "npx" | "bunx" | "pnpm" | "yarn" | "uvx" | "uv" | "pipx" | "docker" | "podman" | "deno")
    }

    pub fn tool_timeout(&self) -> Duration {
        Duration::from_secs(self.tool_timeout_sec.unwrap_or(DEFAULT_TOOL_TIMEOUT_SEC))
    }

    /// Whether the tool `tool` (the server's own name) is offered to the model.
    pub fn tool_enabled(&self, tool: &str) -> bool {
        if let Some(allow) = &self.enabled_tools {
            if !allow.iter().any(|t| t == tool) {
                return false;
            }
        }
        !self.disabled_tools.iter().any(|t| t == tool)
    }

    /// Trim strings and drop empty ones (called from [`crate::Config::validate`]).
    pub fn normalize(&mut self) {
        self.command = trimmed(&self.command);
        self.url = trimmed(&self.url);
        self.cwd = trimmed(&self.cwd);
        self.bearer_token_env_var = trimmed(&self.bearer_token_env_var);
        self.bearer_token = trimmed(&self.bearer_token);
        if let Some(o) = self.oauth.as_mut() {
            o.client_id = trimmed(&o.client_id);
        }
        self.oauth = self.oauth.take().filter(|o| self.url.is_some() && *o != McpOAuthConfig::default());
        self.args = std::mem::take(&mut self.args)
            .into_iter()
            .filter(|a| !a.is_empty())
            .collect();
        self.env.retain(|k, _| !k.trim().is_empty());
        self.http_headers.retain(|k, _| !k.trim().is_empty());
        if let Some(l) = self.enabled_tools.as_mut() {
            l.retain(|t| !t.trim().is_empty());
        }
        self.disabled_tools.retain(|t| !t.trim().is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Config;

    const TOML: &str = r#"
[mcp_servers.files]
command = "npx"
args = ["-y", "mcp-fs", "/tmp"]
env = { NODE_ENV = "production" }
cwd = "/tmp"
enabled_tools = ["read_file"]
disabled_tools = ["write_file"]
tool_timeout_sec = 30

[mcp_servers.corp]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "CORP_MCP_TOKEN"
http_headers = { X-Team = "core" }
startup_timeout_sec = 5
enabled = false
"#;

    #[test]
    fn stdio_and_http_round_trip() {
        let cfg: Config = toml::from_str(TOML).unwrap();
        assert_eq!(cfg.mcp_servers.len(), 2);
        let fs = &cfg.mcp_servers["files"];
        assert_eq!(fs.command.as_deref(), Some("npx"));
        assert_eq!(fs.args, vec!["-y", "mcp-fs", "/tmp"]);
        assert_eq!(fs.env.get("NODE_ENV").map(String::as_str), Some("production"));
        assert_eq!(fs.cwd.as_deref(), Some("/tmp"));
        assert!(fs.enabled, "enabled defaults to true");
        assert_eq!(fs.tool_timeout_sec, Some(30));
        assert_eq!(fs.startup_timeout(), Duration::from_secs(90), "npx may have to download it first");
        assert_eq!(fs.tool_timeout(), Duration::from_secs(30));
        assert_eq!(fs.transport(), "stdio");
        assert!(fs.tool_enabled("read_file"));
        assert!(!fs.tool_enabled("list"), "enabled_tools is an allow-list");

        let corp = &cfg.mcp_servers["corp"];
        assert_eq!(corp.url.as_deref(), Some("https://mcp.example.com/mcp"));
        assert_eq!(corp.bearer_token_env_var.as_deref(), Some("CORP_MCP_TOKEN"));
        assert_eq!(corp.http_headers.get("X-Team").map(String::as_str), Some("core"));
        assert!(!corp.enabled);
        assert_eq!(corp.startup_timeout(), Duration::from_secs(5));
        assert_eq!(corp.transport(), "http");

        // Saving writes the same config back, and leaves out what is empty.
        let text = toml::to_string_pretty(&cfg).unwrap();
        assert!(!text.contains("args = []"), "{text}");
        assert!(!text.contains("disabled_tools = []"), "{text}");
        let again: Config = toml::from_str(&text).unwrap();
        assert_eq!(again, cfg);

        // An unset transport / header block is not written at all.
        let mut only_stdio = Config::default();
        only_stdio.mcp_servers.insert("files".into(), fs.clone());
        let text = toml::to_string_pretty(&only_stdio).unwrap();
        assert!(!text.contains("url"), "{text}");
        assert!(!text.contains("http_headers"), "{text}");
        assert!(!text.contains("bearer_token_env_var"), "{text}");
        assert!(!text.contains("startup_timeout_sec"), "{text}");
    }

    #[test]
    fn an_empty_config_stays_tidy() {
        let cfg = Config::default();
        assert!(cfg.mcp_servers.is_empty());
        let text = toml::to_string_pretty(&cfg).unwrap();
        assert!(!text.contains("mcp_servers"), "{text}");
    }

    #[test]
    fn names_and_transports_are_validated() {
        assert!(valid_server_name("my_server-1"));
        assert!(!valid_server_name(""));
        assert!(!valid_server_name("has space"));
        assert!(!valid_server_name("dot.not.allowed"));
        assert!(!valid_server_name(&"x".repeat(33)));
        assert!(valid_server_url("http://x/y"));
        assert!(valid_server_url("https://x/y"));
        assert!(!valid_server_url("x/y"));
    }

    fn cfg_with(name: &str, s: McpServerConfig) -> Config {
        let mut c = Config::default();
        c.mcp_servers.insert(name.into(), s);
        c
    }

    #[test]
    fn validate_reports_mcp_errors() {
        let mut c = cfg_with("bad name", McpServerConfig { command: Some("x".into()), ..Default::default() });
        let e = c.validate().unwrap_err().to_string();
        assert!(e.contains("bad name"), "{e}");

        let mut c = cfg_with(
            "both",
            McpServerConfig {
                command: Some("x".into()),
                url: Some("https://x".into()),
                ..Default::default()
            },
        );
        let e = c.validate().unwrap_err().to_string();
        assert!(e.contains("command") && e.contains("url"), "{e}");

        let mut c = cfg_with("none", McpServerConfig::default());
        let e = c.validate().unwrap_err().to_string();
        assert!(e.contains("none"), "{e}");

        let mut c = cfg_with(
            "ftp",
            McpServerConfig {
                url: Some("ftp://x".into()),
                ..Default::default()
            },
        );
        let e = c.validate().unwrap_err().to_string();
        assert!(e.contains("http://"), "{e}");

        // A well-formed section validates and is trimmed.
        let mut c = cfg_with(
            "fs",
            McpServerConfig {
                command: Some("  npx  ".into()),
                cwd: Some("".into()),
                ..Default::default()
            },
        );
        c.validate().unwrap();
        assert_eq!(c.mcp_servers["fs"].command.as_deref(), Some("npx"));
        assert_eq!(c.mcp_servers["fs"].cwd, None);
    }
}

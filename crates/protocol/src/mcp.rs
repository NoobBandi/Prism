//! MCP (Model Context Protocol) server status: what the front-end shows in
//! Settings → MCP and in the `/mcp` views.

use serde::{Deserialize, Serialize};

/// One tool a ready MCP server offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct McpToolInfo {
    /// The name the server itself reports (not the `mcp__…` name the model sees).
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// `annotations.readOnlyHint` (false when the server says nothing).
    pub read_only: bool,
    /// Whether Prism offers it to the model (`enabled_tools` / `disabled_tools`).
    pub enabled: bool,
}

/// State of one configured MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct McpServerStatus {
    /// Config name (`[mcp_servers.<name>]`).
    pub name: String,
    /// `"stdio"` | `"http"`.
    pub transport: String,
    /// `"disabled"` | `"starting"` | `"ready"` | `"failed"`.
    pub state: String,
    /// Why starting failed (`state == "failed"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// It failed because the server wants a sign-in or a (different) token.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_auth: bool,
    /// How it can be signed in to in the browser (`needs_auth`): `"ready"`, or
    /// `"client"` when a client id has to be made in the service's settings
    /// first. `None`: only with a token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<String>,
    /// Signed in in the browser.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub signed_in: bool,
    /// A tool wanted more access than the sign-in gave: sign in again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub wants_more: bool,
    /// `serverInfo.name` of the running server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    /// `serverInfo.version` of the running server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    /// Tools the server listed (`state == "ready"`).
    pub tools: Vec<McpToolInfo>,
}

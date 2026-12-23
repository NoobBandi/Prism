//! MCP (Model Context Protocol) client: JSON-RPC 2.0 over stdio or
//! streamable HTTP, plus the adapter that turns server tools into engine
//! [`crate::tools::Tool`]s and the [`manager::McpManager`] that keeps one
//! connection per configured server.
//!
//! Written by hand (no `rmcp`): the wire protocol is small — `initialize`,
//! `notifications/initialized`, `tools/list`, `tools/call` and the
//! server→client `ping`.

pub mod client;
pub mod http;
pub mod manager;
pub mod oauth;
pub mod stdio;
pub mod tool;

use std::time::Duration;

pub use client::{classify, server_reply, Incoming, McpClient, McpToolDef, ServerInfo, Transport};
pub use http::HttpTransport;
pub use manager::{McpManager, McpState, TokenSource};
pub use oauth::{McpAuth, OAuthError, SignIn};
pub use stdio::StdioTransport;
pub use tool::{fnv1a64, mcp_tool_name, tool_names, McpTool};

/// The MCP protocol version Prism speaks.
pub const PROTOCOL_VERSION: &str = "2025-06-18";
/// How many stderr lines of a stdio server are kept for error messages.
pub const STDERR_TAIL_LINES: usize = 40;
/// Grace period between closing a stdio server's stdin and killing it.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

/// Anything that went wrong talking to an MCP server.
#[derive(Debug, Clone, thiserror::Error)]
pub enum McpError {
    /// Transport / protocol / configuration failure.
    #[error("{0}")]
    Failed(String),
    /// The server did not answer in time.
    #[error("the server did not answer within {}s", trim_secs(.0))]
    Timeout(Duration),
    /// The call was cancelled (a `notifications/cancelled` was sent first).
    #[error("cancelled")]
    Cancelled,
    /// The server answered with a JSON-RPC error.
    #[error("MCP error {code}: {message}")]
    Rpc { code: i64, message: String },
    /// HTTP 401 from an MCP server.
    #[error("the server needs authorization: sign in or add a token in Settings › MCP")]
    Unauthorized,
    /// HTTP 403: the sign-in lacks these scopes.
    #[error("the server wants more access than the sign-in gave ({0}): the user can sign in again in Settings › MCP")]
    MoreAccess(String),
}

impl McpError {
    /// Error text with the tail of a stdio server's stderr appended (startup
    /// failures are useless without it).
    pub fn full_message(&self, stderr: &[String]) -> String {
        let base = self.to_string();
        if stderr.is_empty() {
            return base;
        }
        let start = stderr.len().saturating_sub(STDERR_TAIL_LINES);
        format!("{base}\nserver stderr:\n{}", stderr[start..].join("\n"))
    }
}

/// `1.5s` for fractional timeouts, `10s` for whole seconds.
fn trim_secs(d: &Duration) -> String {
    let s = d.as_secs_f64();
    if s == s.trunc() {
        format!("{}", s as u64)
    } else {
        format!("{s}")
    }
}

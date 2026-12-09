//! JSON-RPC 2.0 client for one MCP server (transport-independent).

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use prism_config::McpServerConfig;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{McpError, PROTOCOL_VERSION};

/// `tools/list` is followed through at most this many pages.
const MAX_TOOL_PAGES: usize = 20;

/// What a server said about itself in its `initialize` result.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ServerInfo {
    pub name: String,
    pub version: Option<String>,
    pub title: Option<String>,
}

/// One tool as the server reported it.
#[derive(Debug, Clone, PartialEq)]
pub struct McpToolDef {
    /// The server's own tool name (what `tools/call` gets).
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    /// `inputSchema` (JSON Schema of the arguments object).
    pub input_schema: Value,
    /// `annotations.readOnlyHint`.
    pub read_only: Option<bool>,
}

impl McpToolDef {
    fn from_value(v: &Value) -> Option<Self> {
        let name = v.get("name").and_then(|n| n.as_str())?.to_string();
        Some(Self {
            name,
            title: v.get("title").and_then(|t| t.as_str()).map(str::to_string),
            description: v
                .get("description")
                .and_then(|d| d.as_str())
                .map(str::to_string),
            input_schema: v.get("inputSchema").cloned().unwrap_or(Value::Null),
            read_only: v
                .get("annotations")
                .and_then(|a| a.get("readOnlyHint"))
                .and_then(|r| r.as_bool()),
        })
    }
}

/// Framing of JSON-RPC messages to / from one server.
#[async_trait]
pub trait Transport: Send + Sync {
    /// Send a framed request and await the server's answer (its `result`).
    async fn request(&self, id: i64, msg: &Value) -> Result<Value, McpError>;
    /// Send a notification or a response; the answer (HTTP 202, no body) is not checked.
    async fn notify(&self, msg: &Value) -> Result<(), McpError>;
    /// Close the connection: stdio shuts the child process down, HTTP sends DELETE.
    async fn shutdown(&self);
    /// Last lines the process wrote to stderr (empty for HTTP).
    fn stderr_tail(&self) -> Vec<String> {
        Vec::new()
    }
}

/// How an incoming JSON object must be read.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    /// A reply to one of our requests (has `result` or `error`).
    Response(Value),
    /// A request from the server that we must answer.
    Request(Value),
    /// A notification from the server.
    Notification(Value),
}

/// Classify a server message. `method` + non-null `id` is a request; a bare
/// `method` is a notification; anything with an `id` and a `result`/`error` is
/// our answer.
pub fn classify(msg: &Value) -> Incoming {
    let has_id = msg.get("id").filter(|i| !i.is_null()).is_some();
    let has_method = msg.get("method").and_then(|m| m.as_str()).is_some();
    if has_method && has_id {
        Incoming::Request(msg.clone())
    } else if has_method {
        Incoming::Notification(msg.clone())
    } else {
        Incoming::Response(msg.clone())
    }
}

/// Answer a server→client request: `ping` gets `{}`, anything else
/// "method not found". `None` for messages that are not requests.
pub fn server_reply(req: &Value) -> Option<Value> {
    let id = req.get("id").filter(|i| !i.is_null())?.clone();
    let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
    Some(if method == "ping" {
        json!({"jsonrpc": "2.0", "id": id, "result": {}})
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": "method not found"}
        })
    })
}

/// Turn a server response into the `result` or an [`McpError`].
pub fn response_result(msg: &Value) -> Result<Value, McpError> {
    if let Some(err) = msg.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("unknown error")
            .to_string();
        return Err(McpError::Rpc { code, message });
    }
    Ok(msg.get("result").cloned().unwrap_or_else(|| json!({})))
}

/// Stable map key for a JSON-RPC id (numbers or strings).
pub fn id_key(id: &Value) -> String {
    serde_json::to_string(id).unwrap_or_default()
}

/// A live MCP connection.
pub struct McpClient {
    transport: Arc<dyn Transport>,
    next_id: AtomicI64,
    server_info: ServerInfo,
    instructions: Option<String>,
    capabilities: Value,
    /// The protocol version the server accepted.
    protocol_version: String,
    startup_timeout: Duration,
    tool_timeout: Duration,
}

impl McpClient {
    /// Handshake: `initialize` (bounded by the startup timeout), then
    /// `notifications/initialized`.
    pub async fn connect(
        transport: Arc<dyn Transport>,
        cfg: &McpServerConfig,
    ) -> Result<Self, McpError> {
        let id = 1_i64;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "prism", "version": env!("CARGO_PKG_VERSION")},
            },
        });
        let result = match tokio::time::timeout(cfg.startup_timeout(), transport.request(id, &msg))
            .await
        {
            Ok(r) => r,
            Err(_) => Err(McpError::Timeout(cfg.startup_timeout())),
        }?;
        let protocol_version = result
            .get("protocolVersion")
            .and_then(|p| p.as_str())
            .unwrap_or(PROTOCOL_VERSION)
            .to_string();
        if protocol_version != PROTOCOL_VERSION {
            tracing::warn!(
                "MCP server asked for protocol version {protocol_version} (we sent {PROTOCOL_VERSION})"
            );
        }
        let server_info = result.get("serverInfo").cloned().unwrap_or(Value::Null);
        let me = Self {
            transport,
            next_id: AtomicI64::new(2),
            server_info: ServerInfo {
                name: server_info
                    .get("name")
                    .and_then(|n| n.as_str())
                    .unwrap_or("")
                    .to_string(),
                version: server_info
                    .get("version")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                title: server_info
                    .get("title")
                    .and_then(|t| t.as_str())
                    .map(str::to_string),
            },
            instructions: result
                .get("instructions")
                .and_then(|i| i.as_str())
                .map(str::to_string),
            capabilities: result.get("capabilities").cloned().unwrap_or(Value::Null),
            protocol_version,
            startup_timeout: cfg.startup_timeout(),
            tool_timeout: cfg.tool_timeout(),
        };
        if let Err(e) = me
            .notify("notifications/initialized", json!({}))
            .await
        {
            tracing::debug!("MCP notifications/initialized was not accepted: {e}");
        }
        Ok(me)
    }

    pub fn server_info(&self) -> &ServerInfo {
        &self.server_info
    }
    pub fn instructions(&self) -> Option<&str> {
        self.instructions.as_deref()
    }
    pub fn capabilities(&self) -> &Value {
        &self.capabilities
    }
    pub fn protocol_version(&self) -> &str {
        &self.protocol_version
    }
    pub fn tool_timeout(&self) -> Duration {
        self.tool_timeout
    }
    pub fn stderr_tail(&self) -> Vec<String> {
        self.transport.stderr_tail()
    }

    fn new_id(&self) -> i64 {
        self.next_id.fetch_add(1, Ordering::SeqCst)
    }

    /// A request with an explicit timeout.
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, McpError> {
        let id = self.new_id();
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        match tokio::time::timeout(timeout, self.transport.request(id, &msg)).await {
            Ok(r) => r,
            Err(_) => Err(McpError::Timeout(timeout)),
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), McpError> {
        self.transport
            .notify(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
            .await
    }

    /// Tell the server we stopped waiting for `id`.
    async fn cancel_request(&self, id: i64, reason: &str) {
        let params = json!({"requestId": id, "reason": reason});
        if let Err(e) = self
            .notify("notifications/cancelled", params)
            .await
        {
            tracing::debug!("MCP notifications/cancelled was not accepted: {e}");
        }
    }

    /// `tools/list`, following `nextCursor` (at most [`MAX_TOOL_PAGES`] pages).
    pub async fn list_tools(&self) -> Result<Vec<McpToolDef>, McpError> {
        let mut tools = Vec::new();
        let mut cursor: Option<Value> = None;
        for _ in 0..MAX_TOOL_PAGES {
            let params = match cursor.take() {
                Some(c) => json!({"cursor": c}),
                None => json!({}),
            };
            let page = self
                .request("tools/list", params, self.startup_timeout)
                .await?;
            if let Some(list) = page.get("tools").and_then(|t| t.as_array()) {
                for t in list.iter().filter_map(McpToolDef::from_value) {
                    tools.push(t);
                }
            }
            cursor = page
                .get("nextCursor")
                .filter(|c| !c.is_null() && !c.as_str().is_some_and(|s| s.is_empty()))
                .cloned();
            if cursor.is_none() {
                break;
            }
        }
        Ok(tools)
    }

    /// `tools/call`. Returns the raw result object (`content`, `isError`,
    /// `structuredContent`); conversion for the model happens in [`super::tool`].
    ///
    /// On timeout or cancellation a `notifications/cancelled` is sent first.
    pub async fn call_tool(
        &self,
        name: &str,
        arguments: Value,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, McpError> {
        let id = self.new_id();
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        });
        let timeout = self.tool_timeout;
        let fut = self.transport.request(id, &msg);
        let outcome = match cancel {
            Some(token) => {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => Err(McpError::Cancelled),
                    _ = tokio::time::sleep(timeout) => Err(McpError::Timeout(timeout)),
                    r = fut => r,
                }
            }
            None => match tokio::time::timeout(timeout, fut).await {
                Ok(r) => r,
                Err(_) => Err(McpError::Timeout(timeout)),
            },
        };
        if let Err(e) = &outcome {
            let reason = match e {
                McpError::Cancelled => "cancelled by the user",
                McpError::Timeout(_) => "the client gave up waiting",
                _ => "the client gave up waiting",
            };
            self.cancel_request(id, reason).await;
        }
        outcome
    }

    /// Close the connection.
    pub async fn shutdown(&self) {
        self.transport.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incoming_messages_are_classified() {
        assert_eq!(
            classify(&json!({"jsonrpc": "2.0", "id": 3, "result": {"ok": true}})),
            Incoming::Response(json!({"jsonrpc": "2.0", "id": 3, "result": {"ok": true}}))
        );
        assert!(matches!(
            classify(&json!({"jsonrpc": "2.0", "method": "notifications/message"})),
            Incoming::Notification(_)
        ));
        assert!(matches!(
            classify(&json!({"jsonrpc": "2.0", "id": "a", "method": "ping"})),
            Incoming::Request(_)
        ));
        // A response with a null id is not a server request.
        assert!(matches!(
            classify(&json!({"jsonrpc": "2.0", "id": null, "method": "x"})),
            Incoming::Notification(_)
        ));
    }

    #[test]
    fn server_requests_get_answered() {
        assert_eq!(
            server_reply(&json!({"jsonrpc": "2.0", "id": 7, "method": "ping"})),
            Some(json!({"jsonrpc": "2.0", "id": 7, "result": {}}))
        );
        let r = server_reply(&json!({"jsonrpc": "2.0", "id": "x", "method": "roots/list"})).unwrap();
        assert_eq!(r["error"]["code"], -32601);
        assert_eq!(r["id"], "x");
        assert!(server_reply(&json!({"jsonrpc": "2.0", "method": "notifications/x"})).is_none());
    }

    #[test]
    fn rpc_errors_become_mcp_errors() {
        let e = response_result(&json!({"jsonrpc": "2.0", "id": 1, "error": {"code": -32602, "message": "bad args"}})).unwrap_err();
        assert!(matches!(e, McpError::Rpc { code: -32602, .. }));
        assert_eq!(e.to_string(), "MCP error -32602: bad args");
        assert_eq!(
            response_result(&json!({"jsonrpc": "2.0", "id": 1, "result": {"a": 1}})).unwrap(),
            json!({"a": 1})
        );
        assert_eq!(
            response_result(&json!({"jsonrpc": "2.0", "id": 1})).unwrap(),
            json!({})
        );
    }

    #[test]
    fn stderr_tail_is_part_of_the_message() {
        let e = McpError::Timeout(Duration::from_secs(10));
        assert_eq!(e.to_string(), "the server did not answer within 10s");
        assert_eq!(
            McpError::Timeout(Duration::from_millis(1500)).to_string(),
            "the server did not answer within 1.5s"
        );
        let with = e.full_message(&["a".into(), "b".into()]);
        assert!(with.ends_with("server stderr:\na\nb"), "{with}");
        assert_eq!(e.full_message(&[]), e.to_string());
    }
}


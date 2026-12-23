//! Streamable HTTP transport: every message is a POST to the server URL; the
//! answer comes back as JSON or as a server-sent event stream.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use prism_config::McpServerConfig;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;

use super::client::{classify, id_key, response_result, server_reply, Incoming, Transport};
use super::oauth::{challenges, McpAuth, OAuthError};
use super::{McpError, PROTOCOL_VERSION};
use crate::loopback::param;

const SESSION_HEADER: &str = "mcp-session-id";
const VERSION_HEADER: &str = "mcp-protocol-version";

pub struct HttpTransport {
    url: String,
    http: reqwest::Client,
    /// Auth and custom headers sent with every message.
    headers: HeaderMap,
    /// The browser sign-in of the server with this name, when the config
    /// brings no token of its own.
    login: Option<(Arc<McpAuth>, String)>,
    session: Mutex<Option<String>>,
    /// `initialize` has been answered: send the protocol version header.
    initialized: Mutex<bool>,
}

fn failed(msg: impl Into<String>) -> McpError {
    McpError::Failed(msg.into())
}

impl HttpTransport {
    pub fn new(cfg: &McpServerConfig) -> Result<Self, McpError> {
        Self::with_token(cfg, None)
    }

    /// `token`: the bearer token kept outside the config (the OS keyring). A
    /// `bearer_token_env_var` that is set comes first, a plaintext
    /// `bearer_token` last.
    pub fn with_token(cfg: &McpServerConfig, token: Option<String>) -> Result<Self, McpError> {
        let url = cfg.url.clone().ok_or_else(|| failed("no URL configured"))?;
        if !prism_config::mcp::valid_server_url(&url) {
            return Err(failed(format!("the URL must start with http:// or https://: {url}")));
        }
        let mut headers = HeaderMap::new();
        for (k, v) in &cfg.http_headers {
            let name = HeaderName::from_bytes(k.trim().as_bytes()).map_err(|_| failed(format!("invalid header name: {k}")))?;
            let value = HeaderValue::from_str(v.trim()).map_err(|_| failed(format!("invalid value for header {k}")))?;
            headers.insert(name, value);
        }
        let typed = token.or_else(|| cfg.bearer_token.clone()).filter(|t| !t.trim().is_empty());
        let bearer = match cfg.bearer_token_env_var.as_deref().filter(|v| !v.is_empty()) {
            Some(var) => match std::env::var(var).ok().filter(|t| !t.trim().is_empty()).or(typed) {
                Some(t) => Some((t, var)),
                None => return Err(failed(format!("environment variable {var} is not set"))),
            },
            None => typed.map(|t| (t, "the token")),
        };
        if let Some((token, source)) = bearer {
            // Pasted with or without the word "Bearer".
            let token = token.trim();
            let token = token.get(..7).filter(|p| p.eq_ignore_ascii_case("bearer ")).map_or(token, |_| token[7..].trim());
            let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| failed(format!("{source} holds characters a header cannot carry")))?;
            value.set_sensitive(true);
            headers.insert(AUTHORIZATION, value);
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| failed(format!("could not create the HTTP client: {e}")))?;
        Ok(Self { url, http, headers, login: None, session: Mutex::new(None), initialized: Mutex::new(false) })
    }

    /// Use the sign-in kept for server `name`, if there is one.
    pub(crate) fn with_login(mut self, auth: Arc<McpAuth>, name: &str) -> Self {
        if !self.headers.contains_key(AUTHORIZATION) {
            self.login = Some((auth, name.to_string()));
        }
        self
    }

    /// The sign-in's token, renewed when it is due or was `rejected`.
    async fn token(&self, rejected: Option<&str>) -> Result<Option<String>, McpError> {
        let Some((auth, name)) = &self.login else { return Ok(None) };
        auth.bearer(name, &self.url, rejected).await.map_err(|e| match e {
            OAuthError::SignInAgain => {
                auth.lost(name);
                McpError::Unauthorized
            }
            e => failed(format!("could not renew the sign-in: {e}")),
        })
    }

    /// The token as it is, for messages nobody waits for.
    fn token_now(&self) -> Option<String> {
        self.login.as_ref().and_then(|(auth, name)| auth.current(name, &self.url))
    }

    fn post(&self, msg: &Value, token: Option<&str>) -> reqwest::RequestBuilder {
        let mut req = self
            .http
            .post(&self.url)
            .headers(self.headers.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .json(msg);
        if *self.initialized.lock().unwrap() {
            req = req.header(VERSION_HEADER, PROTOCOL_VERSION);
        }
        if let Some(s) = self.session.lock().unwrap().clone() {
            req = req.header(SESSION_HEADER, s);
        }
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        req
    }

    async fn send(&self, msg: &Value) -> Result<reqwest::Response, McpError> {
        let go = |token: Option<String>| async move { self.post(msg, token.as_deref()).send().await.map_err(|e| failed(format!("could not reach {}: {}", self.url, root_cause(&e)))) };
        let token = self.token(None).await?;
        let mut resp = go(token.clone()).await?;
        if resp.status().as_u16() == 401 && token.is_some() {
            // It ended early, or was taken back: once more with a new one.
            resp = go(self.token(token.as_deref()).await?).await?;
            if resp.status().as_u16() == 401 {
                if let Some((auth, name)) = &self.login {
                    auth.lost(name);
                }
            }
        }
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        if status.as_u16() == 401 {
            return Err(McpError::Unauthorized);
        }
        if let Some((auth, name)) = self.login.as_ref().filter(|_| status.as_u16() == 403 && token.is_some()) {
            let said = challenges(resp.headers());
            let scope = param(&said, "scope").unwrap_or_default().trim();
            if param(&said, "error") == Some("insufficient_scope") && !scope.is_empty() {
                auth.want(name, scope.split_whitespace().map(str::to_string).collect());
                return Err(McpError::MoreAccess(scope.to_string()));
            }
        }
        if status.as_u16() == 404 && self.session.lock().unwrap().is_some() {
            return Err(failed("the server ended the session"));
        }
        let body = resp.text().await.unwrap_or_default();
        let body: String = body.trim().chars().take(300).collect();
        Err(failed(if body.is_empty() { format!("HTTP {status}") } else { format!("HTTP {status}: {body}") }))
    }

    /// Answer a server request that arrived inside an event stream.
    fn answer(&self, req: &Value) {
        if let Some(reply) = server_reply(req) {
            let r = self.post(&reply, self.token_now().as_deref());
            tokio::spawn(async move {
                if let Err(e) = r.send().await {
                    tracing::debug!(target: "mcp", "could not answer a server request: {e}");
                }
            });
        }
    }

    /// Our response from an SSE body; server requests in it are answered.
    async fn read_stream(&self, resp: reqwest::Response, want: &str) -> Result<Value, McpError> {
        let mut events = resp.bytes_stream().eventsource();
        while let Some(ev) = events.next().await {
            let ev = ev.map_err(|e| failed(format!("the event stream broke: {e}")))?;
            if ev.data.trim().is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(&ev.data) else {
                tracing::debug!(target: "mcp", "non-JSON event: {}", ev.data);
                continue;
            };
            match classify(&msg) {
                Incoming::Response(m) if m.get("id").map(id_key).as_deref() == Some(want) => return response_result(&m),
                Incoming::Response(_) => {}
                Incoming::Request(r) => self.answer(&r),
                Incoming::Notification(n) => tracing::trace!(target: "mcp", "notification: {n}"),
            }
        }
        Err(failed("the server closed the stream without answering"))
    }
}

/// The innermost error text (reqwest wraps "connection refused" deeply).
pub(super) fn root_cause(e: &(dyn std::error::Error + 'static)) -> String {
    let mut cur = e;
    while let Some(next) = cur.source() {
        cur = next;
    }
    cur.to_string()
}

#[async_trait]
impl Transport for HttpTransport {
    async fn request(&self, id: i64, msg: &Value) -> Result<Value, McpError> {
        let is_init = msg.get("method").and_then(Value::as_str) == Some("initialize");
        let resp = self.send(msg).await?;
        if is_init {
            if let Some(s) = resp.headers().get(SESSION_HEADER).and_then(|v| v.to_str().ok()) {
                *self.session.lock().unwrap() = Some(s.to_string());
            }
        }
        let ctype = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        let want = id_key(&Value::from(id));
        let result = if ctype.starts_with("text/event-stream") {
            self.read_stream(resp, &want).await
        } else if ctype.starts_with("application/json") {
            let body: Value = resp.json().await.map_err(|e| failed(format!("the server sent invalid JSON: {e}")))?;
            match body {
                // A batch: pick our answer.
                Value::Array(list) => match list.iter().find(|m| m.get("id").map(id_key).as_deref() == Some(&want)) {
                    Some(m) => response_result(m),
                    None => Err(failed("the server's answer did not include this request")),
                },
                m => response_result(&m),
            }
        } else {
            Err(failed(format!("unexpected content type from the server: {}", if ctype.is_empty() { "(none)" } else { &ctype })))
        };
        if is_init && result.is_ok() {
            *self.initialized.lock().unwrap() = true;
        }
        result
    }

    async fn notify(&self, msg: &Value) -> Result<(), McpError> {
        self.send(msg).await.map(|_| ())
    }

    async fn shutdown(&self) {
        let Some(session) = self.session.lock().unwrap().take() else { return };
        let mut req = self
            .http
            .delete(&self.url)
            .headers(self.headers.clone())
            .header(SESSION_HEADER, session)
            .header(VERSION_HEADER, PROTOCOL_VERSION)
            .timeout(Duration::from_secs(3));
        if let Some(t) = self.token_now() {
            req = req.bearer_auth(t);
        }
        if let Err(e) = req.send().await {
            tracing::debug!(target: "mcp", "DELETE session failed: {e}");
        }
    }
}

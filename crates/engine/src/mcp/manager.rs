//! One connection per configured MCP server, kept in step with the config.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use prism_config::McpServerConfig;
use prism_protocol::{McpServerStatus, McpToolInfo};
use tokio::sync::watch;

use super::client::{McpClient, McpToolDef, ServerInfo, Transport};
use super::http::HttpTransport;
use super::oauth::{McpAuth, SignIn};
use super::stdio::StdioTransport;
use super::tool::{tool_names, McpTool};
use super::McpError;
use crate::tools::DynTool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpState {
    Disabled,
    Starting,
    Ready,
    Failed(McpFailure),
}

/// Why a server did not start.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McpFailure {
    pub message: String,
    /// It answered 401: it wants a (different) token.
    pub needs_auth: bool,
    /// Whether that can be a sign-in in the browser.
    pub sign_in: SignIn,
}

/// Looks up the bearer token kept for a server (by its name) in the OS keyring.
pub type TokenSource = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

impl McpState {
    fn as_str(&self) -> &'static str {
        match self {
            McpState::Disabled => "disabled",
            McpState::Starting => "starting",
            McpState::Ready => "ready",
            McpState::Failed(_) => "failed",
        }
    }
}

struct Entry {
    config: McpServerConfig,
    state: McpState,
    client: Option<Arc<McpClient>>,
    tools: Vec<McpToolDef>,
    info: Option<ServerInfo>,
    /// Start attempt this entry waits for; older attempts are discarded.
    attempt: u64,
}

struct Inner {
    servers: Mutex<BTreeMap<String, Entry>>,
    attempts: AtomicU64,
    changed: watch::Sender<u64>,
    tokens: Option<TokenSource>,
    auth: Option<Arc<McpAuth>>,
}

/// Cheap to clone; all clones share the connections.
#[derive(Clone)]
pub struct McpManager {
    inner: Arc<Inner>,
}

impl Default for McpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl McpManager {
    pub fn new() -> Self {
        Self::build(None, None)
    }

    /// `tokens` is asked for servers with `token_saved`, `auth` for the ones
    /// signed in to in the browser.
    pub fn with_auth(tokens: TokenSource, auth: Arc<McpAuth>) -> Self {
        let me = Self::build(Some(tokens), Some(auth.clone()));
        let inner = Arc::downgrade(&me.inner);
        auth.on_change(move |name| {
            if let Some(inner) = inner.upgrade() {
                McpManager { inner }.login_changed(name);
            }
        });
        me
    }

    fn build(tokens: Option<TokenSource>, auth: Option<Arc<McpAuth>>) -> Self {
        Self {
            inner: Arc::new(Inner {
                servers: Mutex::new(BTreeMap::new()),
                attempts: AtomicU64::new(0),
                changed: watch::channel(0).0,
                tokens,
                auth,
            }),
        }
    }

    fn bump(&self) {
        self.inner.changed.send_modify(|n| *n += 1);
    }

    /// A counter that goes up whenever a server's state or tools change.
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.inner.changed.subscribe()
    }

    /// Match the running servers to `servers`: start new or changed ones,
    /// stop removed or switched-off ones, leave the rest alone. Starting
    /// happens in the background; needs a tokio runtime.
    pub fn sync(&self, servers: &BTreeMap<String, McpServerConfig>) {
        let mut stop = Vec::new();
        let mut start = Vec::new();
        {
            let mut map = self.inner.servers.lock().unwrap();
            map.retain(|name, e| {
                let keep = servers.contains_key(name);
                if !keep {
                    stop.extend(e.client.take());
                }
                keep
            });
            for (name, cfg) in servers {
                let same = map.get(name).map(|e| e.config == *cfg).unwrap_or(false);
                if same {
                    continue;
                }
                // Only the tool filters changed: no restart needed.
                let filters_only = map.get(name).map(|e| same_connection(&e.config, cfg)).unwrap_or(false);
                if filters_only {
                    map.get_mut(name).unwrap().config = cfg.clone();
                    continue;
                }
                let mut e = map.remove(name).unwrap_or_else(|| Entry {
                    config: cfg.clone(),
                    state: McpState::Disabled,
                    client: None,
                    tools: Vec::new(),
                    info: None,
                    attempt: 0,
                });
                stop.extend(e.client.take());
                e.config = cfg.clone();
                e.tools.clear();
                e.info = None;
                if cfg.enabled {
                    e.attempt = self.inner.attempts.fetch_add(1, Ordering::SeqCst) + 1;
                    e.state = McpState::Starting;
                    start.push((name.clone(), cfg.clone(), e.attempt));
                } else {
                    e.state = McpState::Disabled;
                }
                map.insert(name.clone(), e);
            }
        }
        self.launch(stop, start);
        self.bump();
    }

    fn launch(&self, stop: Vec<Arc<McpClient>>, start: Vec<(String, McpServerConfig, u64)>) {
        if stop.is_empty() && start.is_empty() {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            tracing::warn!("MCP: no async runtime; servers not started");
            return;
        };
        for c in stop {
            rt.spawn(async move { c.shutdown().await });
        }
        for (name, cfg, attempt) in start {
            let me = self.clone();
            rt.spawn(async move {
                let token = match me.inner.tokens.clone().filter(|_| cfg.is_http() && cfg.token_saved) {
                    // The keyring may wait for the person to unlock it.
                    Some(get) => {
                        let n = name.clone();
                        tokio::task::spawn_blocking(move || get(&n)).await.ok().flatten()
                    }
                    None => None,
                };
                let outcome = connect(&name, &cfg, token, me.inner.auth.as_ref()).await;
                me.finish(&name, attempt, outcome).await;
            });
        }
    }

    async fn finish(&self, name: &str, attempt: u64, outcome: Result<(Arc<McpClient>, Vec<McpToolDef>), McpFailure>) {
        let stale = {
            let mut map = self.inner.servers.lock().unwrap();
            match map.get_mut(name).filter(|e| e.attempt == attempt) {
                None => outcome.as_ref().ok().map(|(c, _)| c.clone()),
                Some(e) => {
                    match outcome {
                        Ok((client, tools)) => {
                            tracing::info!(target: "mcp", "{name}: ready, {} tools", tools.len());
                            e.info = Some(client.server_info().clone());
                            e.client = Some(client);
                            e.tools = tools;
                            e.state = McpState::Ready;
                        }
                        Err(err) => {
                            tracing::warn!(target: "mcp", "{name}: {}", err.message);
                            e.state = McpState::Failed(err);
                        }
                    }
                    None
                }
            }
        };
        if let Some(c) = stale {
            c.shutdown().await;
        }
        self.bump();
    }

    /// The sign-in of a running server ended (its tools would only fail), or
    /// it asked for more access.
    fn login_changed(&self, name: &str) {
        let stop = {
            let mut map = self.inner.servers.lock().unwrap();
            let auth = self.inner.auth.as_ref();
            match map.get_mut(name).filter(|e| e.state == McpState::Ready) {
                Some(e) if !auth.is_some_and(|a| !a.wanted(name).is_empty()) => {
                    e.state = McpState::Failed(McpFailure { message: McpError::Unauthorized.to_string(), needs_auth: true, sign_in: SignIn::Ready });
                    e.tools.clear();
                    e.client.take()
                }
                _ => None,
            }
        };
        self.launch(stop.into_iter().collect(), Vec::new());
        self.bump();
    }

    /// Stop and start one server again (also retries a failed one).
    pub fn restart(&self, name: &str) {
        let mut stop = Vec::new();
        let mut start = Vec::new();
        {
            let mut map = self.inner.servers.lock().unwrap();
            if let Some(e) = map.get_mut(name) {
                stop.extend(e.client.take());
                e.tools.clear();
                e.info = None;
                if e.config.enabled {
                    e.attempt = self.inner.attempts.fetch_add(1, Ordering::SeqCst) + 1;
                    e.state = McpState::Starting;
                    start.push((name.to_string(), e.config.clone(), e.attempt));
                }
            }
        }
        self.launch(stop, start);
        self.bump();
    }

    /// Stop every server (app exit).
    pub async fn shutdown_all(&self) {
        let clients: Vec<_> = {
            let mut map = self.inner.servers.lock().unwrap();
            map.values_mut().filter_map(|e| e.client.take()).collect()
        };
        for c in clients {
            c.shutdown().await;
        }
    }

    /// Tools of the ready servers that are switched on, for the model.
    pub fn tools(&self) -> Vec<DynTool> {
        let map = self.inner.servers.lock().unwrap();
        let mut taken = HashSet::new();
        let mut out: Vec<DynTool> = Vec::new();
        for (server, e) in map.iter() {
            let Some(client) = e.client.as_ref().filter(|_| e.state == McpState::Ready) else {
                continue;
            };
            let defs: Vec<&McpToolDef> = e.tools.iter().filter(|t| e.config.tool_enabled(&t.name)).collect();
            let names = tool_names(server, &defs.iter().map(|t| t.name.clone()).collect::<Vec<_>>(), &mut taken);
            for (def, name) in defs.into_iter().zip(names) {
                out.push(Arc::new(McpTool::new(name, server, def.clone(), client.clone())));
            }
        }
        out
    }

    /// Instructions the ready servers gave in `initialize`, for the system prompt.
    pub fn instructions(&self) -> Vec<(String, String)> {
        let map = self.inner.servers.lock().unwrap();
        map.iter()
            .filter(|(_, e)| e.state == McpState::Ready)
            .filter_map(|(n, e)| {
                let text = e.client.as_ref()?.instructions()?.trim().to_string();
                (!text.is_empty()).then(|| (n.clone(), text))
            })
            .collect()
    }

    pub fn status(&self) -> Vec<McpServerStatus> {
        let map = self.inner.servers.lock().unwrap();
        let login = |name: &str, c: &McpServerConfig| match (&self.inner.auth, &c.url) {
            (Some(a), Some(url)) => a.signed_in(name, url),
            _ => false,
        };
        map.iter()
            .map(|(name, e)| McpServerStatus {
                name: name.clone(),
                transport: e.config.transport().to_string(),
                state: e.state.as_str().to_string(),
                error: match &e.state {
                    McpState::Failed(err) => Some(err.message.clone()),
                    _ => None,
                },
                needs_auth: matches!(&e.state, McpState::Failed(f) if f.needs_auth),
                sign_in: match &e.state {
                    McpState::Failed(f) => f.sign_in.as_str().map(str::to_string),
                    _ => None,
                },
                signed_in: login(name, &e.config),
                wants_more: login(name, &e.config) && self.inner.auth.as_ref().is_some_and(|a| !a.wanted(name).is_empty()),
                server_name: e.info.as_ref().map(|i| i.name.clone()).filter(|n| !n.is_empty()),
                server_version: e.info.as_ref().and_then(|i| i.version.clone()),
                tools: e
                    .tools
                    .iter()
                    .map(|t| McpToolInfo {
                        name: t.name.clone(),
                        description: t.description.clone().or_else(|| t.title.clone()),
                        read_only: t.read_only == Some(true),
                        enabled: e.config.tool_enabled(&t.name),
                    })
                    .collect(),
            })
            .collect()
    }
}

/// Two configs that differ only in which tools are switched on.
fn same_connection(a: &McpServerConfig, b: &McpServerConfig) -> bool {
    let strip = |c: &McpServerConfig| McpServerConfig { enabled_tools: None, disabled_tools: Vec::new(), ..c.clone() };
    strip(a) == strip(b)
}

/// Start the transport, handshake and list the tools, within the startup
/// timeout. Errors carry the server's last stderr lines.
async fn connect(name: &str, cfg: &McpServerConfig, token: Option<String>, auth: Option<&Arc<McpAuth>>) -> Result<(Arc<McpClient>, Vec<McpToolDef>), McpFailure> {
    let mut out = start(name, cfg, token, auth).await;
    if let (Err(f), Some(auth)) = (&mut out, auth) {
        if f.needs_auth && cfg.is_http() {
            f.sign_in = auth.offer(cfg).await;
        }
    }
    out
}

async fn start(name: &str, cfg: &McpServerConfig, token: Option<String>, auth: Option<&Arc<McpAuth>>) -> Result<(Arc<McpClient>, Vec<McpToolDef>), McpFailure> {
    let plain = |e: McpError| McpFailure { message: e.to_string(), needs_auth: matches!(e, McpError::Unauthorized), ..Default::default() };
    let transport: Arc<dyn Transport> = if cfg.is_http() {
        let t = HttpTransport::with_token(cfg, token).map_err(plain)?;
        Arc::new(match auth {
            Some(a) => t.with_login(a.clone(), name),
            None => t,
        })
    } else {
        StdioTransport::spawn(cfg).await.map_err(plain)?
    };
    let fail = |e: McpError, t: &Arc<dyn Transport>| McpFailure { needs_auth: matches!(e, McpError::Unauthorized), message: e.full_message(&t.stderr_tail()), ..Default::default() };
    let client = match McpClient::connect(transport.clone(), cfg).await {
        Ok(c) => Arc::new(c),
        Err(e) => {
            // Give a crashing server a moment to finish writing to stderr.
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            let msg = fail(e, &transport);
            transport.shutdown().await;
            return Err(msg);
        }
    };
    let tools = if client.capabilities().get("tools").is_some() || client.capabilities().is_null() {
        match client.list_tools().await {
            Ok(t) => t,
            Err(e) => {
                let msg = fail(e, &transport);
                client.shutdown().await;
                return Err(msg);
            }
        }
    } else {
        Vec::new()
    };
    Ok((client, tools))
}

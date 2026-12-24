//! Signing in to remote MCP servers in the browser (OAuth 2.1), after the MCP
//! authorization specification of 2026-07-28.
//!
//! * The server's 401 or its well-known addresses name the authorization
//!   server (RFC 9728); that one's metadata (RFC 8414 or OpenID) names the
//!   endpoints. Metadata for another server or issuer is refused.
//! * Prism registers itself (RFC 7591) unless the config gives a client id.
//!   A registration belongs to its issuer and callback address.
//! * Where Prism has an app of its own that people type a code for (GitHub,
//!   which registers nobody and wants a secret for the rest), the device flow
//!   (RFC 8628) takes the place of the callback. A client id in the config
//!   goes before it.
//! * Authorization code with PKCE (S256 only), `state`, `iss` (RFC 9207) and
//!   `resource` (RFC 8707), answered on a loopback listener.
//! * Tokens are kept per server and only ever sent to the URL they were made
//!   for. They live in `$PRISM_HOME/auth/mcp.json`, readable by the owner
//!   only, like the ChatGPT sign-in: refresh tokens rotate and JWTs outgrow
//!   what some keyrings hold. Tokens are never logged.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use prism_config::McpServerConfig;
use reqwest::header::{HeaderMap, ACCEPT, WWW_AUTHENTICATE};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use super::PROTOCOL_VERSION;
use crate::loopback::{self, param, random_token, write_private};

/// The callback port asked for first. It stays the same so that a client id
/// made by hand (Asana) can name the callback address.
pub const CALLBACK_PORT: u16 = 14562;
const CALLBACK_PATH: &str = "/callback";
const CLIENT_NAME: &str = "Prism";
const CLIENT_URI: &str = "https://github.com/NoobBandi/Prism";
/// Prism's own app at a service that registers none by itself. The id is
/// public; there is no secret in it.
#[derive(Debug, Clone)]
struct OwnApp {
    issuer: String,
    client_id: String,
    /// Asked for at first. More is asked for when a tool needs it (403).
    scopes: Vec<String>,
}

fn own_apps() -> Vec<OwnApp> {
    vec![OwnApp { issuer: "https://github.com/login/oauth".into(), client_id: "Ov23liGPIcNAh0vofAUl".into(), scopes: words("repo read:org read:user") }]
}

/// How long the browser step may take.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How long what was found out about a server is used again.
const FOUND_FOR: Duration = Duration::from_secs(10 * 60);

/// Where the browser comes back to, for a client id made by hand.
pub fn callback_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}{CALLBACK_PATH}")
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OAuthError {
    #[error("sign-in was declined in the browser")]
    Declined,
    #[error("sign-in was cancelled")]
    Cancelled,
    #[error("sign-in timed out")]
    TimedOut,
    #[error("this server has no browser sign-in")]
    NoSignIn,
    #[error("this server needs a client ID you make in its settings")]
    NeedsClient,
    #[error("port {0} is in use by another program")]
    PortBusy(u16),
    #[error("the server's sign-in is not safe to use: {0}")]
    Refused(String),
    #[error("the sign-in ended; sign in again")]
    SignInAgain,
    #[error("sign-in failed: {0}")]
    Failed(String),
    #[error("network error: {0}")]
    Network(String),
    #[error("could not save the sign-in: {0}")]
    Io(String),
}

impl OAuthError {
    /// Short machine code for the UI.
    pub fn code(&self) -> &'static str {
        match self {
            OAuthError::Declined => "declined",
            OAuthError::Cancelled => "cancelled",
            OAuthError::TimedOut => "timed_out",
            OAuthError::NoSignIn => "no_sign_in",
            OAuthError::NeedsClient => "needs_client",
            OAuthError::PortBusy(_) => "port_busy",
            OAuthError::Refused(_) => "refused",
            OAuthError::SignInAgain => "sign_in_again",
            OAuthError::Failed(_) => "failed",
            OAuthError::Network(_) => "network",
            OAuthError::Io(_) => "io",
        }
    }
}

/// What a server that wants authorization offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SignIn {
    /// A token is all it takes (or nothing is known).
    #[default]
    No,
    /// The browser can be opened right away.
    Ready,
    /// First a client id has to be made in the service's own settings.
    NeedsClient,
}

impl SignIn {
    pub fn as_str(self) -> Option<&'static str> {
        match self {
            SignIn::No => None,
            SignIn::Ready => Some("ready"),
            SignIn::NeedsClient => Some("client"),
        }
    }
}

// ── Stored state ────────────────────────────────────────────────────────────

/// No `Debug` on these: they hold secrets.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    servers: BTreeMap<String, Login>,
}

/// One configured server's sign-in.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Login {
    /// The server URL all of this belongs to.
    url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client: Option<Client>,
    /// The secret of the client id in the config, typed in Settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    typed_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tokens: Option<Tokens>,
    /// Scopes the server asked for since the last sign-in (403).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    wanted: Vec<String>,
}

/// Prism as `issuer` knows it.
#[derive(Clone, Serialize, Deserialize)]
struct Client {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
    /// Unix seconds; `None`: never.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secret_expires_at: Option<i64>,
    /// `token_endpoint_auth_method`.
    auth: String,
    issuer: String,
    redirect_uri: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Tokens {
    access: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh: Option<String>,
    /// Unix seconds from which it is renewed; `None`: not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    renew_at: Option<i64>,
    #[serde(default)]
    scopes: Vec<String>,
    resource: String,
    token_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    revocation_endpoint: Option<String>,
    /// The client they were issued to (a later registration is another one).
    client: Client,
}

// ── Discovery ───────────────────────────────────────────────────────────────

/// Authorization server metadata, as far as it is used.
#[derive(Debug, Clone, Deserialize)]
struct Metadata {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    #[serde(default)]
    device_authorization_endpoint: Option<String>,
    #[serde(default)]
    registration_endpoint: Option<String>,
    #[serde(default)]
    revocation_endpoint: Option<String>,
    #[serde(default)]
    code_challenge_methods_supported: Option<Vec<String>>,
    #[serde(default)]
    token_endpoint_auth_methods_supported: Option<Vec<String>>,
    #[serde(default)]
    scopes_supported: Option<Vec<String>>,
    #[serde(default)]
    authorization_response_iss_parameter_supported: Option<bool>,
}

#[derive(Debug, Clone)]
struct Found {
    /// The `resource` tokens are asked for.
    resource: String,
    scopes: Vec<String>,
    meta: Metadata,
}

/// The parameters of a `WWW-Authenticate` value: `Bearer a="b", c=d`.
pub(crate) fn challenge_params(header: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = header;
    while let Some(eq) = rest.find('=') {
        let key: String = rest[..eq].chars().rev().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect::<Vec<_>>().into_iter().rev().collect();
        let after = &rest[eq + 1..];
        let mut value = String::new();
        let mut used = 0;
        if let Some(quoted) = after.strip_prefix('"') {
            let mut escaped = false;
            used = 1;
            for c in quoted.chars() {
                used += c.len_utf8();
                match c {
                    _ if escaped => {
                        value.push(c);
                        escaped = false;
                    }
                    '\\' => escaped = true,
                    '"' => break,
                    _ => value.push(c),
                }
            }
        } else {
            for c in after.chars().take_while(|c| *c != ',' && !c.is_whitespace()) {
                used += c.len_utf8();
                value.push(c);
            }
        }
        if !key.is_empty() {
            out.push((key.to_ascii_lowercase(), value));
        }
        rest = &after[used..];
    }
    out
}

/// The parameters of every challenge in a response.
pub(crate) fn challenges(h: &HeaderMap) -> Vec<(String, String)> {
    h.get_all(WWW_AUTHENTICATE).iter().filter_map(|v| v.to_str().ok()).flat_map(challenge_params).collect()
}

fn words(s: &str) -> Vec<String> {
    s.split_whitespace().map(str::to_string).collect()
}

fn add_new(into: &mut Vec<String>, more: impl IntoIterator<Item = String>) {
    for s in more {
        if !into.contains(&s) {
            into.push(s);
        }
    }
}

fn is_loopback(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(a)) => a.is_loopback(),
        Some(url::Host::Ipv6(a)) => a.is_loopback(),
        None => false,
    }
}

/// An address the sign-in of `server` may use: HTTPS, or plain HTTP where the
/// server itself is reached that way. Keeps a remote server from sending
/// Prism (or the browser) to something on this computer.
fn usable(addr: &str, server: &Url) -> Result<Url, OAuthError> {
    let bad = || OAuthError::Refused(format!("{} is not an HTTPS address", addr.chars().take(200).collect::<String>()));
    let u = Url::parse(addr).map_err(|_| bad())?;
    let same_http = server.scheme() == "http" && u.scheme() == "http" && u.host_str() == server.host_str();
    if u.host_str().is_some() && ((u.scheme() == "https" && (!is_loopback(&u) || is_loopback(server))) || same_http || (u.scheme() == "http" && is_loopback(&u) && is_loopback(server))) {
        Ok(u)
    } else {
        Err(bad())
    }
}

fn origin(u: &Url) -> String {
    u.origin().ascii_serialization()
}

/// `path` without a closing slash ("" for the root).
fn bare_path(u: &Url) -> &str {
    u.path().trim_end_matches('/')
}

/// The server URL as a resource: no fragment, no slash that was only added.
fn canonical(server: &Url) -> String {
    let mut u = server.clone();
    u.set_fragment(None);
    let s = u.to_string();
    if u.path() == "/" && u.query().is_none() { s.trim_end_matches('/').to_string() } else { s }
}

/// `resource` in the metadata names this server, or a part of its site the
/// server is in.
fn covers(resource: &str, server: &Url) -> bool {
    let Ok(r) = Url::parse(resource) else { return false };
    let (rp, sp) = (bare_path(&r), bare_path(server));
    r.origin() == server.origin() && (rp == sp || sp.strip_prefix(rp).is_some_and(|rest| rest.starts_with('/')))
}

/// Where the metadata of `issuer` can be, in the specification's order.
fn metadata_urls(issuer: &Url) -> Vec<String> {
    let (o, p) = (origin(issuer), bare_path(issuer));
    let mut v = vec![format!("{o}/.well-known/oauth-authorization-server{p}"), format!("{o}/.well-known/openid-configuration{p}")];
    if !p.is_empty() {
        v.push(format!("{o}{p}/.well-known/openid-configuration"));
    }
    v
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// `error: error_description` of an OAuth error body (never a token).
fn error_text(body: &Value) -> (String, String) {
    let code = body.get("error").and_then(Value::as_str).unwrap_or_default().to_string();
    let text = match body.get("error_description").and_then(Value::as_str).filter(|d| !d.is_empty()) {
        Some(d) => format!("{code}: {}", d.chars().take(300).collect::<String>()),
        None => code.clone(),
    };
    (code, text)
}

// ── The service ─────────────────────────────────────────────────────────────

type Listener = Arc<dyn Fn(&str) + Send + Sync>;

pub struct McpAuth {
    path: PathBuf,
    /// For metadata, which may have moved.
    http: reqwest::Client,
    /// For everything that carries a secret: never redirected.
    direct: reqwest::Client,
    store: Mutex<Store>,
    /// One renewal at a time per server: refresh tokens rotate.
    renewing: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    found: Mutex<HashMap<String, (Instant, Found)>>,
    /// Told the server's name when its sign-in ended or wants more access.
    listener: Mutex<Option<Listener>>,
    apps: Mutex<Vec<OwnApp>>,
    /// The default callback port (tests use 0: any).
    port: u16,
}

impl McpAuth {
    /// Sign-ins at `home/auth/mcp.json`.
    pub fn open(home: &Path) -> Arc<Self> {
        // Tests run side by side: each takes a port of its own.
        let port = std::env::var("PRISM_MCP_CALLBACK_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(CALLBACK_PORT);
        Self::with_port(home, port)
    }

    pub fn with_port(home: &Path, port: u16) -> Arc<Self> {
        let path = home.join("auth").join("mcp.json");
        let store = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Store>(&b).ok()).unwrap_or_default();
        let follow = reqwest::redirect::Policy::custom(|a| {
            let first = a.previous().first().cloned();
            let same = first.is_some_and(|f| f.origin() == a.url().origin());
            if a.previous().len() > 4 || !(same || a.url().scheme() == "https" && !is_loopback(a.url())) {
                a.stop()
            } else {
                a.follow()
            }
        });
        let client = |redirects| {
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(30))
                .redirect(redirects)
                .user_agent(format!("Prism/{}", env!("CARGO_PKG_VERSION")))
                .build()
                .unwrap_or_default()
        };
        Arc::new(Self {
            path,
            http: client(follow),
            direct: client(reqwest::redirect::Policy::none()),
            store: Mutex::new(store),
            renewing: Mutex::default(),
            found: Mutex::default(),
            listener: Mutex::new(None),
            apps: Mutex::new(own_apps()),
            port,
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self, s: &Store) -> Result<(), OAuthError> {
        let mut s = s.clone();
        s.version = 1;
        let bytes = serde_json::to_vec_pretty(&s).map_err(|e| OAuthError::Io(e.to_string()))?;
        write_private(&self.path, &bytes).map_err(|e| OAuthError::Io(e.to_string()))
    }

    pub(crate) fn on_change(&self, f: impl Fn(&str) + Send + Sync + 'static) {
        *self.listener.lock().unwrap() = Some(Arc::new(f));
    }

    /// For tests: Prism has an app at `issuer`.
    #[doc(hidden)]
    pub fn add_own_app(&self, issuer: &str, client_id: &str, scopes: &str) {
        self.apps.lock().unwrap().push(OwnApp { issuer: issuer.into(), client_id: client_id.into(), scopes: words(scopes) });
    }

    /// Prism's app at the server's issuer, and where a code for it is asked for.
    fn own_app(&self, cfg: &McpServerConfig, meta: &Metadata) -> Option<(OwnApp, String)> {
        let at = meta.device_authorization_endpoint.clone().filter(|_| cfg.oauth_client_id().is_none())?;
        Some((self.apps.lock().unwrap().iter().find(|a| a.issuer == meta.issuer)?.clone(), at))
    }

    fn tell(&self, name: &str) {
        let f = self.listener.lock().unwrap().clone();
        if let Some(f) = f {
            f(name);
        }
    }

    /// The default callback address (shown for client ids made by hand).
    pub fn callback(&self) -> String {
        callback_url(self.port)
    }

    /// Signed in to `name` at `url` (nothing is used for another URL).
    pub fn signed_in(&self, name: &str, url: &str) -> bool {
        self.current(name, url).is_some()
    }

    /// Scopes `name` asked for since the sign-in.
    pub fn wanted(&self, name: &str) -> Vec<String> {
        self.lock().servers.get(name).filter(|l| l.tokens.is_some()).map(|l| l.wanted.clone()).unwrap_or_default()
    }

    pub fn has_client_secret(&self, name: &str) -> bool {
        self.lock().servers.get(name).is_some_and(|l| l.typed_secret.is_some())
    }

    /// The access token as it is, without renewing it.
    pub(crate) fn current(&self, name: &str, url: &str) -> Option<String> {
        self.lock().servers.get(name).filter(|l| l.url == url)?.tokens.as_ref().map(|t| t.access.clone())
    }

    /// The access token for a request to `url`, renewed when it is about to
    /// end or was `rejected`. `None`: not signed in to this server.
    pub(crate) async fn bearer(&self, name: &str, url: &str, rejected: Option<&str>) -> Result<Option<String>, OAuthError> {
        let good = |t: &Tokens| rejected != Some(t.access.as_str()) && t.renew_at.is_none_or(|at| at > now());
        let look = || {
            let s = self.lock();
            s.servers.get(name).filter(|l| l.url == url).and_then(|l| l.tokens.clone())
        };
        match look() {
            None => return Ok(None),
            Some(t) if good(&t) => return Ok(Some(t.access)),
            Some(_) => {}
        }
        let lock = self.renewing.lock().unwrap().entry(name.to_string()).or_default().clone();
        let _guard = lock.lock().await;
        // Another request may have renewed it meanwhile.
        let old = match look() {
            None => return Err(OAuthError::SignInAgain),
            Some(t) if good(&t) => return Ok(Some(t.access)),
            Some(t) => t,
        };
        let Some(refresh) = old.refresh.clone() else {
            // Nothing to renew it with. It may still work if nobody refused it.
            if rejected.is_none() {
                return Ok(Some(old.access));
            }
            self.drop_tokens(name, &old.access);
            return Err(OAuthError::SignInAgain);
        };
        let form = vec![("grant_type", "refresh_token".to_string()), ("refresh_token", refresh.clone()), ("resource", old.resource.clone())];
        match self.token_request(&old.token_endpoint, &old.client, form).await {
            Ok(body) => {
                let mut next = tokens_from(&body, &old).ok_or_else(|| OAuthError::Failed("the server sent no access token".into()))?;
                next.refresh = next.refresh.or(Some(refresh));
                let access = next.access.clone();
                let mut s = self.lock();
                // Signed out (or in again) while this ran: that stands.
                match s.servers.get_mut(name).filter(|l| l.url == url && l.tokens.as_ref().is_some_and(|t| t.access == old.access)) {
                    Some(l) => l.tokens = Some(next),
                    None => return Err(OAuthError::SignInAgain),
                }
                if let Err(e) = self.save(&s) {
                    tracing::warn!(target: "mcp", "{name}: {e}");
                }
                Ok(Some(access))
            }
            Err(TokenError::Refused(code, _)) if matches!(code.as_str(), "invalid_grant" | "invalid_client" | "unauthorized_client" | "invalid_token") => {
                self.drop_tokens(name, &old.access);
                Err(OAuthError::SignInAgain)
            }
            Err(e) => Err(e.into()),
        }
    }

    fn drop_tokens(&self, name: &str, access: &str) {
        let mut s = self.lock();
        if let Some(l) = s.servers.get_mut(name).filter(|l| l.tokens.as_ref().is_some_and(|t| t.access == access)) {
            l.tokens = None;
            // A client the server no longer knows would only fail again.
            l.client = None;
            let _ = self.save(&s);
        }
    }

    /// A request with this sign-in was refused for good.
    pub(crate) fn lost(&self, name: &str) {
        self.tell(name);
    }

    /// The server wants scopes the sign-in doesn't have (403).
    pub(crate) fn want(&self, name: &str, scopes: Vec<String>) {
        {
            let mut s = self.lock();
            let Some(l) = s.servers.get_mut(name) else { return };
            let before = l.wanted.len();
            add_new(&mut l.wanted, scopes);
            if l.wanted.len() == before {
                return;
            }
            let _ = self.save(&s);
        }
        self.tell(name);
    }

    // ── What the server offers ──────────────────────────────────────────────

    async fn get_json(&self, url: &Url) -> Result<Option<Value>, OAuthError> {
        let resp = self.http.get(url.clone()).header(ACCEPT, "application/json").send().await.map_err(net)?;
        if !resp.status().is_success() {
            return Ok(None);
        }
        Ok(resp.json::<Value>().await.ok().filter(Value::is_object))
    }

    /// Ask the server who signs people in.
    async fn discover(&self, cfg: &McpServerConfig) -> Result<Found, OAuthError> {
        let addr = cfg.url.as_deref().unwrap_or_default();
        if let Some((at, f)) = self.found.lock().unwrap().get(addr) {
            if at.elapsed() < FOUND_FOR {
                return Ok(f.clone());
            }
        }
        let server = Url::parse(addr).map_err(|_| OAuthError::NoSignIn)?;
        // What a request without a token gets: the 401 names the metadata.
        let hello = json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": { "protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": { "name": "prism", "version": env!("CARGO_PKG_VERSION") } } });
        let mut req = self.direct.post(server.clone()).header(ACCEPT, "application/json, text/event-stream").json(&hello);
        for (k, v) in &cfg.http_headers {
            if !k.trim().eq_ignore_ascii_case("authorization") {
                req = req.header(k.trim(), v.trim());
            }
        }
        let asked = req.send().await.map_err(net)?;
        let said = challenges(asked.headers());
        drop(asked);

        let mut places = Vec::new();
        if let Some(m) = param(&said, "resource_metadata") {
            places.push(usable(m, &server)?);
        } else {
            let o = origin(&server);
            for p in [bare_path(&server), ""] {
                let u = Url::parse(&format!("{o}/.well-known/oauth-protected-resource{p}")).map_err(|_| OAuthError::NoSignIn)?;
                if !places.contains(&u) {
                    places.push(u);
                }
            }
        }
        let mut about = None;
        for u in &places {
            if let Some(v) = self.get_json(u).await? {
                about = Some(v);
                break;
            }
        }
        let list = |v: &Value, k: &str| -> Vec<String> { v.get(k).and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect() };
        let (mut resource, mut scopes, mut issuers) = (canonical(&server), Vec::new(), Vec::new());
        if let Some(v) = &about {
            if let Some(r) = v.get("resource").and_then(Value::as_str) {
                if !covers(r, &server) {
                    return Err(OAuthError::Refused("its metadata is for another server".into()));
                }
                resource = r.to_string();
            }
            scopes = list(v, "scopes_supported");
            issuers = list(v, "authorization_servers");
        }
        // The scopes of the 401 are what this server needs now.
        if let Some(s) = param(&said, "scope").filter(|s| !s.trim().is_empty()) {
            scopes = words(s);
        }
        if issuers.is_empty() {
            // Servers from before RFC 9728 sign people in themselves.
            issuers.push(origin(&server));
        }
        let mut refused = None;
        for issuer in issuers {
            match self.metadata(&issuer, &server).await {
                Ok(Some(meta)) => {
                    let f = Found { resource, scopes, meta };
                    self.found.lock().unwrap().insert(addr.to_string(), (Instant::now(), f.clone()));
                    return Ok(f);
                }
                Ok(None) => {}
                Err(e) => refused = Some(e),
            }
        }
        Err(refused.unwrap_or(OAuthError::NoSignIn))
    }

    async fn metadata(&self, issuer: &str, server: &Url) -> Result<Option<Metadata>, OAuthError> {
        let iss = usable(issuer, server)?;
        for u in metadata_urls(&iss) {
            let Ok(u) = Url::parse(&u) else { continue };
            let Some(v) = self.get_json(&u).await? else { continue };
            let Ok(m) = serde_json::from_value::<Metadata>(v) else { continue };
            // The document must be this issuer's own. (Lists often differ from
            // it by a closing slash, which can't point anywhere else.)
            if m.issuer.trim_end_matches('/') != issuer.trim_end_matches('/') {
                return Err(OAuthError::Refused("its sign-in metadata names another issuer".into()));
            }
            if !m.code_challenge_methods_supported.as_ref().is_some_and(|l| l.iter().any(|x| x == "S256")) {
                return Err(OAuthError::Refused("it does not support PKCE".into()));
            }
            for a in [Some(&m.authorization_endpoint), Some(&m.token_endpoint), m.device_authorization_endpoint.as_ref(), m.registration_endpoint.as_ref(), m.revocation_endpoint.as_ref()].into_iter().flatten() {
                usable(a, server)?;
            }
            return Ok(Some(m));
        }
        Ok(None)
    }

    /// Whether a server that answered 401 can be signed in to.
    pub(crate) async fn offer(&self, cfg: &McpServerConfig) -> SignIn {
        if cfg.sends_own_auth() {
            return SignIn::No;
        }
        match tokio::time::timeout(Duration::from_secs(12), self.discover(cfg)).await {
            Ok(Ok(f)) if cfg.oauth_client_id().is_some() || f.meta.registration_endpoint.is_some() || self.own_app(cfg, &f.meta).is_some() => SignIn::Ready,
            Ok(Ok(_)) => SignIn::NeedsClient,
            Ok(Err(e)) => {
                tracing::debug!(target: "mcp", "no browser sign-in: {e}");
                SignIn::No
            }
            Err(_) => SignIn::No,
        }
    }

    // ── Signing in ──────────────────────────────────────────────────────────

    /// Open the loopback listener and build the authorization URL. Open `url`
    /// in the system browser, then await [`PendingSignIn::finish`].
    pub async fn start(self: &Arc<Self>, name: &str, cfg: &McpServerConfig) -> Result<PendingSignIn, OAuthError> {
        let url = cfg.url.clone().ok_or(OAuthError::NoSignIn)?;
        let server = Url::parse(&url).map_err(|_| OAuthError::NoSignIn)?;
        let found = self.discover(cfg).await?;
        let meta = &found.meta;
        let before = self.lock().servers.get(name).filter(|l| l.url == url).cloned().unwrap_or_default();

        if let Some((app, at)) = self.own_app(cfg, meta) {
            return self.start_with_code(name, url, &server, app, &at, found.clone(), before).await;
        }

        let given = cfg.oauth_client_id();
        let fixed = cfg.oauth.as_ref().and_then(|o| o.callback_port);
        // A registration is for one issuer and one callback address.
        let known = before.client.clone().filter(|c| given.is_none() && c.issuer == meta.issuer && c.secret_expires_at.is_none_or(|at| at > now()));
        let known_port = known.as_ref().and_then(|c| Url::parse(&c.redirect_uri).ok()?.port());
        let ports: Vec<u16> = match (fixed, given) {
            (Some(p), _) => vec![p],
            (None, Some(_)) => vec![self.port],
            (None, None) => known_port.into_iter().chain([self.port, 0]).collect(),
        };
        // The one of a sign-in just cancelled is free in a moment.
        for _ in 0..3 {
            if loopback::bind(&ports[..1]).await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        let (listener, port) = loopback::bind(&ports).await.map_err(|e| if ports.len() == 1 { OAuthError::PortBusy(ports[0]) } else { OAuthError::Io(e) })?;
        let redirect_uri = callback_url(port);

        let mut scopes = found.scopes.clone();
        // More access is added to what was granted, not swapped for it.
        if !before.wanted.is_empty() {
            add_new(&mut scopes, before.tokens.iter().flat_map(|t| t.scopes.clone()));
            add_new(&mut scopes, before.wanted.clone());
        }
        let offline = "offline_access";
        if meta.scopes_supported.as_ref().is_some_and(|l| l.iter().any(|s| s == offline)) {
            add_new(&mut scopes, [offline.to_string()]);
        }

        let reused = known.filter(|c| c.redirect_uri == redirect_uri);
        let is_reused = reused.is_some();
        let client = match (given, reused) {
            (Some(id), _) => {
                let secret = before.typed_secret.clone();
                let auth = match &secret {
                    None => "none",
                    // Unlisted: in the form, which is what everyone takes.
                    Some(_) => match &meta.token_endpoint_auth_methods_supported {
                        Some(l) if !l.iter().any(|m| m == "client_secret_post") && l.iter().any(|m| m == "client_secret_basic") => "client_secret_basic",
                        _ => "client_secret_post",
                    },
                };
                Client { id: id.to_string(), secret, secret_expires_at: None, auth: auth.into(), issuer: meta.issuer.clone(), redirect_uri: redirect_uri.clone() }
            }
            (None, Some(c)) => c,
            (None, None) => {
                let c = self.register(&found, &redirect_uri, &scopes).await?;
                let mut s = self.lock();
                let l = s.servers.entry(name.to_string()).or_default();
                if l.url != url {
                    *l = Login { url: url.clone(), typed_secret: l.typed_secret.take(), ..Default::default() };
                }
                l.client = Some(c.clone());
                self.save(&s)?;
                c
            }
        };

        let (state, verifier) = (random_token(), random_token());
        let mut q: Vec<(&str, String)> = vec![
            ("response_type", "code".into()),
            ("client_id", client.id.clone()),
            ("redirect_uri", redirect_uri.clone()),
            ("state", state.clone()),
            ("code_challenge", loopback::challenge(&verifier)),
            ("code_challenge_method", "S256".into()),
            ("resource", found.resource.clone()),
        ];
        if !scopes.is_empty() {
            q.push(("scope", scopes.join(" ")));
        }
        if scopes.iter().any(|s| s == offline) {
            // OpenID: offline access is only given with a consent.
            q.push(("prompt", "consent".into()));
        }
        let mut open = usable(&meta.authorization_endpoint, &server)?;
        open.query_pairs_mut().extend_pairs(&q);
        let answer = Answer::Callback { listener, is_reused, state, verifier };
        Ok(PendingSignIn { auth: self.clone(), url: open.to_string(), code: None, name: name.to_string(), server: url, answer, client, scopes, found })
    }

    /// Device authorization (RFC 8628): the person types a code on the
    /// service's page, and Prism asks until they have.
    #[allow(clippy::too_many_arguments)]
    async fn start_with_code(self: &Arc<Self>, name: &str, url: String, server: &Url, app: OwnApp, at: &str, found: Found, before: Login) -> Result<PendingSignIn, OAuthError> {
        let mut scopes = app.scopes;
        if !before.wanted.is_empty() {
            add_new(&mut scopes, before.tokens.iter().flat_map(|t| t.scopes.clone()));
            add_new(&mut scopes, before.wanted);
        }
        let client = Client { id: app.client_id, secret: None, secret_expires_at: None, auth: "none".into(), issuer: found.meta.issuer.clone(), redirect_uri: String::new() };
        let form = if scopes.is_empty() { vec![] } else { vec![("scope", scopes.join(" "))] };
        let v = self.token_request(at, &client, form).await?;
        let text = |k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let (Some(device), Some(code), Some(page)) = (text("device_code"), text("user_code"), text("verification_uri")) else {
            return Err(OAuthError::Failed("the server sent no code to type".into()));
        };
        let page = usable(&page, server)?;
        let secs = |k: &str, or: u64| Duration::from_secs(v.get(k).and_then(Value::as_u64).unwrap_or(or));
        let answer = Answer::Code { device, every: secs("interval", 5), until: Instant::now() + secs("expires_in", 900).min(SIGN_IN_TIMEOUT) };
        Ok(PendingSignIn { auth: self.clone(), url: page.to_string(), code: Some(code), name: name.to_string(), server: url, answer, client, scopes, found })
    }

    /// Dynamic client registration (RFC 7591).
    async fn register(&self, f: &Found, redirect_uri: &str, scopes: &[String]) -> Result<Client, OAuthError> {
        let endpoint = f.meta.registration_endpoint.as_deref().ok_or(OAuthError::NeedsClient)?;
        // An app on someone's computer can't keep a secret, so none is asked
        // for unless the server insists.
        let auth = match &f.meta.token_endpoint_auth_methods_supported {
            Some(l) => ["none", "client_secret_post", "client_secret_basic"].into_iter().find(|m| l.iter().any(|x| x == m)).unwrap_or("none"),
            None => "none",
        };
        let mut body = json!({
            "client_name": CLIENT_NAME,
            "client_uri": CLIENT_URI,
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": auth,
            "application_type": "native",
        });
        if !scopes.is_empty() {
            body["scope"] = json!(scopes.join(" "));
        }
        let resp = self.direct.post(endpoint).header(ACCEPT, "application/json").json(&body).send().await.map_err(net)?;
        let status = resp.status();
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        let text = |k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let Some(id) = text("client_id").filter(|_| status.is_success()) else {
            return Err(OAuthError::Failed(format!("the server did not register Prism: {status} {}", error_text(&v).1).trim_end().to_string()));
        };
        let secret = text("client_secret");
        let auth = match (text("token_endpoint_auth_method"), &secret) {
            (Some(m), Some(_)) => m,
            (None, Some(_)) if auth != "none" => auth.into(),
            (None, Some(_)) => "client_secret_post".into(),
            (_, None) => "none".into(),
        };
        Ok(Client {
            id,
            secret,
            secret_expires_at: v.get("client_secret_expires_at").and_then(Value::as_i64).filter(|at| *at > 0),
            auth,
            issuer: f.meta.issuer.clone(),
            redirect_uri: redirect_uri.into(),
        })
    }

    async fn token_request(&self, endpoint: &str, client: &Client, form: Vec<(&str, String)>) -> Result<Value, TokenError> {
        let resp = self.client_post(endpoint, client, form).await.map_err(|e| TokenError::Net(e.to_string()))?;
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        let (code, text) = error_text(&body);
        // GitHub answers 200 with an `error` in it.
        if status.is_success() && code.is_empty() {
            Ok(body)
        } else if status.is_server_error() {
            Err(TokenError::Net(format!("{status} {text}").trim_end().to_string()))
        } else {
            Err(TokenError::Refused(code, format!("{status} {text}").trim_end().to_string()))
        }
    }

    /// A form post as `client`.
    async fn client_post(&self, endpoint: &str, client: &Client, mut form: Vec<(&str, String)>) -> reqwest::Result<reqwest::Response> {
        let mut req = self.direct.post(endpoint).header(ACCEPT, "application/json");
        match (&client.secret, client.auth.as_str()) {
            (Some(secret), "client_secret_basic") => {
                let enc = |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
                req = req.basic_auth(enc(&client.id), Some(enc(secret)));
            }
            (Some(secret), _) => {
                form.push(("client_id", client.id.clone()));
                form.push(("client_secret", secret.clone()));
            }
            (None, _) => form.push(("client_id", client.id.clone())),
        }
        req.form(&form).send().await
    }

    // ── Signing out ─────────────────────────────────────────────────────────

    /// Revoke the tokens (best effort) and forget them. Returns whether the
    /// server confirmed it; `false` too when it has no way to be told.
    pub async fn sign_out(&self, name: &str) -> bool {
        let tokens = {
            let mut s = self.lock();
            let t = s.servers.get_mut(name).and_then(|l| {
                l.wanted.clear();
                l.tokens.take()
            });
            let _ = self.save(&s);
            t
        };
        match tokens {
            Some(t) => self.revoke(&t).await,
            None => true,
        }
    }

    async fn revoke(&self, t: &Tokens) -> bool {
        let Some(endpoint) = &t.revocation_endpoint else { return false };
        let mut ok = true;
        for (token, hint) in [(t.refresh.as_ref(), "refresh_token"), (Some(&t.access), "access_token")] {
            let Some(token) = token else { continue };
            let form = vec![("token", token.clone()), ("token_type_hint", hint.to_string())];
            ok &= matches!(self.client_post(endpoint, &t.client, form).await, Ok(r) if r.status().is_success());
        }
        ok
    }

    /// The server is gone from the settings (or has another URL now).
    pub fn forget(self: &Arc<Self>, name: &str) {
        let gone = {
            let mut s = self.lock();
            let Some(l) = s.servers.remove(name) else { return };
            let _ = self.save(&s);
            l.tokens
        };
        if let (Some(t), Ok(rt)) = (gone, tokio::runtime::Handle::try_current()) {
            let me = self.clone();
            rt.spawn(async move { me.revoke(&t).await });
        }
    }

    /// The server has a new name.
    pub(crate) fn rename(&self, old: &str, new: &str) {
        let mut s = self.lock();
        if let Some(l) = s.servers.remove(old) {
            s.servers.insert(new.to_string(), l);
            let _ = self.save(&s);
        }
    }

    /// The secret of a client id made by hand; `None` removes it.
    pub(crate) fn set_client_secret(&self, name: &str, url: &str, secret: Option<&str>) -> Result<(), OAuthError> {
        let mut s = self.lock();
        if secret.is_none() && !s.servers.contains_key(name) {
            return Ok(());
        }
        let l = s.servers.entry(name.to_string()).or_default();
        l.url = url.to_string();
        l.typed_secret = secret.map(str::to_string);
        self.save(&s)
    }
}

fn net(e: reqwest::Error) -> OAuthError {
    // The address can carry what the person typed in it.
    OAuthError::Network(super::http::root_cause(&e.without_url()))
}

enum TokenError {
    /// The server's `error` code, and it with the description.
    Refused(String, String),
    Net(String),
}

impl From<TokenError> for OAuthError {
    fn from(e: TokenError) -> Self {
        match e {
            TokenError::Refused(_, text) => OAuthError::Failed(text),
            TokenError::Net(text) => OAuthError::Network(text),
        }
    }
}

/// The tokens of a token response; what it leaves out stays as in `base`.
fn tokens_from(body: &Value, base: &Tokens) -> Option<Tokens> {
    let text = |k: &str| body.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    if text("token_type").is_some_and(|t| !t.eq_ignore_ascii_case("bearer")) {
        return None;
    }
    // Some servers send it as text.
    let lasts = body.get("expires_in").and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok())).filter(|s| *s > 0);
    Some(Tokens {
        access: text("access_token")?,
        refresh: text("refresh_token"),
        renew_at: lasts.map(|s| now() + s - (s / 4).min(60)),
        // GitHub puts commas between them.
        scopes: text("scope").map_or_else(|| base.scopes.clone(), |s| words(&s.replace(',', " "))),
        ..base.clone()
    })
}

// ── Pending sign-in ─────────────────────────────────────────────────────────

/// A sign-in waiting for the browser.
pub struct PendingSignIn {
    auth: Arc<McpAuth>,
    /// Open this in the system browser.
    pub url: String,
    /// What the person types there, where the service works that way.
    pub code: Option<String>,
    name: String,
    server: String,
    answer: Answer,
    client: Client,
    scopes: Vec<String>,
    found: Found,
}

/// How the answer gets here.
enum Answer {
    /// The browser comes back to this computer.
    Callback { listener: TcpListener, is_reused: bool, state: String, verifier: String },
    /// Prism asks whether the code has been typed.
    Code { device: String, every: Duration, until: Instant },
}

impl PendingSignIn {
    /// Wait for the browser, exchange the code and save the tokens.
    pub async fn finish(self, cancel: CancellationToken) -> Result<(), OAuthError> {
        let body = match &self.answer {
            Answer::Callback { listener, state, verifier, .. } => self.called_back(&cancel, listener, state, verifier).await?,
            Answer::Code { device, every, until } => tokio::select! {
                _ = cancel.cancelled() => return Err(OAuthError::Cancelled),
                r = self.code_typed(device, *every, *until) => r?,
            },
        };
        self.keep(&body)
    }

    /// Ask, as often as the server allows, until the code was typed.
    async fn code_typed(&self, device: &str, mut every: Duration, until: Instant) -> Result<Value, OAuthError> {
        loop {
            tokio::time::sleep(every).await;
            if Instant::now() >= until {
                return Err(OAuthError::TimedOut);
            }
            let form = vec![("grant_type", "urn:ietf:params:oauth:grant-type:device_code".to_string()), ("device_code", device.to_string())];
            match self.auth.token_request(&self.found.meta.token_endpoint, &self.client, form).await {
                Ok(b) => return Ok(b),
                Err(TokenError::Refused(code, text)) => match code.as_str() {
                    "authorization_pending" => {}
                    "slow_down" => every += Duration::from_secs(5),
                    "access_denied" => return Err(OAuthError::Declined),
                    "expired_token" => return Err(OAuthError::TimedOut),
                    _ => return Err(OAuthError::Failed(text)),
                },
                // The connection may be back at the next try.
                Err(TokenError::Net(e)) => tracing::debug!(target: "mcp", "sign-in: {e}"),
            }
        }
    }

    async fn called_back(&self, cancel: &CancellationToken, listener: &TcpListener, state: &str, verifier: &str) -> Result<Value, OAuthError> {
        let meta = &self.found.meta;
        // Whose answer it is (RFC 9207), before anything in it is believed.
        let ours = |p: &loopback::Params| match param(p, "iss") {
            Some(iss) => iss == meta.issuer,
            None => meta.authorization_response_iss_parameter_supported != Some(true),
        };
        let done = |p: &loopback::Params| ours(p) && param(p, "error").is_none() && param(p, "code").is_some();
        let params = tokio::select! {
            _ = cancel.cancelled() => return Err(self.unanswered(OAuthError::Cancelled)),
            _ = tokio::time::sleep(SIGN_IN_TIMEOUT) => return Err(self.unanswered(OAuthError::TimedOut)),
            r = loopback::wait_callback(listener, CALLBACK_PATH, state, done) => r.map_err(OAuthError::Io)?,
        };
        if !ours(&params) {
            return Err(OAuthError::Refused("the answer came from another issuer".into()));
        }
        if let Some(e) = param(&params, "error") {
            let why = param(&params, "error_description").unwrap_or_default().chars().take(300).collect::<String>();
            return Err(match e {
                "access_denied" => OAuthError::Declined,
                _ if why.is_empty() => OAuthError::Failed(e.to_string()),
                _ => OAuthError::Failed(format!("{e}: {why}")),
            });
        }
        let code = param(&params, "code").ok_or_else(|| OAuthError::Failed("no authorization code".into()))?;
        let form = vec![
            ("grant_type", "authorization_code".to_string()),
            ("code", code.to_string()),
            ("redirect_uri", self.client.redirect_uri.clone()),
            ("code_verifier", verifier.to_string()),
            ("resource", self.found.resource.clone()),
        ];
        match self.auth.token_request(&meta.token_endpoint, &self.client, form).await {
            Ok(b) => Ok(b),
            Err(e) => {
                if matches!(&e, TokenError::Refused(c, _) if c == "invalid_client") {
                    self.drop_client();
                }
                Err(e.into())
            }
        }
    }

    fn keep(&self, body: &Value) -> Result<(), OAuthError> {
        let meta = &self.found.meta;
        let base = Tokens {
            access: String::new(),
            refresh: None,
            renew_at: None,
            scopes: self.scopes.clone(),
            resource: self.found.resource.clone(),
            token_endpoint: meta.token_endpoint.clone(),
            revocation_endpoint: meta.revocation_endpoint.clone(),
            client: self.client.clone(),
        };
        let tokens = tokens_from(body, &base).ok_or_else(|| OAuthError::Failed("the server sent no access token".into()))?;
        let mut s = self.auth.lock();
        let l = s.servers.entry(self.name.clone()).or_default();
        l.url = self.server.clone();
        l.tokens = Some(tokens);
        l.wanted.clear();
        self.auth.save(&s)
    }

    /// No answer came. A server that has forgotten an earlier registration
    /// says so on its own page and never calls back, so the next try
    /// registers again.
    fn unanswered(&self, err: OAuthError) -> OAuthError {
        if matches!(self.answer, Answer::Callback { is_reused: true, .. }) {
            self.drop_client();
        }
        err
    }

    fn drop_client(&self) {
        let mut s = self.auth.lock();
        if let Some(l) = s.servers.get_mut(&self.name).filter(|l| l.client.as_ref().is_some_and(|c| c.id == self.client.id)) {
            l.client = None;
            let _ = self.auth.save(&s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn challenges_are_read_as_servers_write_them() {
        // Linear, Figma (no space after the commas), GitHub.
        let p = challenge_params(r#"Bearer realm="OAuth", resource_metadata="https://a/.well-known/x", scope="read write""#);
        assert_eq!((param(&p, "resource_metadata"), param(&p, "scope")), (Some("https://a/.well-known/x"), Some("read write")));
        let p = challenge_params(r#"Bearer resource_metadata="https://a/m",scope="mcp:connect",authorization_uri="https://b/?x=1""#);
        assert_eq!((param(&p, "scope"), param(&p, "authorization_uri")), (Some("mcp:connect"), Some("https://b/?x=1")));
        let p = challenge_params(r#"Bearer error=insufficient_scope, error_description="say \"hi\", ok", Scope=a"#);
        assert_eq!((param(&p, "error"), param(&p, "error_description"), param(&p, "scope")), (Some("insufficient_scope"), Some("say \"hi\", ok"), Some("a")));
        assert!(challenge_params("Bearer").is_empty() && challenge_params("Bearer x=\"open").len() == 1 && challenge_params("é=ü").len() <= 1);
    }

    #[test]
    fn metadata_is_looked_for_in_the_order_of_the_specification() {
        assert_eq!(metadata_urls(&u("https://github.com/login/oauth")), [
            "https://github.com/.well-known/oauth-authorization-server/login/oauth",
            "https://github.com/.well-known/openid-configuration/login/oauth",
            "https://github.com/login/oauth/.well-known/openid-configuration",
        ]);
        assert_eq!(metadata_urls(&u("https://a.dev/")).len(), 2);
    }

    #[test]
    fn a_resource_covers_its_server_and_no_other() {
        let s = u("https://mcp.a.dev/v2/mcp");
        for r in ["https://mcp.a.dev/v2/mcp", "https://mcp.a.dev/v2/mcp/", "https://mcp.a.dev/v2", "https://mcp.a.dev"] {
            assert!(covers(r, &s), "{r}");
        }
        for r in ["https://a.dev/v2/mcp", "https://mcp.a.dev/v", "https://mcp.a.dev/v2/mcp/x", "http://mcp.a.dev/v2/mcp", "x"] {
            assert!(!covers(r, &s), "{r}");
        }
        assert_eq!(canonical(&u("https://a.dev")), "https://a.dev");
        assert_eq!(canonical(&u("https://a.dev/mcp/#x")), "https://a.dev/mcp/");
    }

    #[test]
    fn a_remote_server_cannot_point_at_this_computer() {
        let remote = u("https://a.dev/mcp");
        assert!(usable("https://login.b.dev/x", &remote).is_ok());
        for bad in ["http://b.dev", "http://127.0.0.1:80/x", "https://localhost/x", "http://[::1]/", "file:///etc/passwd", "javascript:alert(1)", "x"] {
            assert!(usable(bad, &remote).is_err(), "{bad}");
        }
        assert!(usable("http://localhost:9/x", &u("http://127.0.0.1:8/mcp")).is_ok());
        // A server on the local network, by plain HTTP: itself only.
        let lan = u("http://192.168.1.5/mcp");
        assert!(usable("http://192.168.1.5:81/a", &lan).is_ok() && usable("http://192.168.1.6/a", &lan).is_err() && usable("http://127.0.0.1/a", &lan).is_err());
    }
}

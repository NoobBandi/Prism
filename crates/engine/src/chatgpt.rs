//! Sign in with ChatGPT: use the user's ChatGPT plan for Responses API
//! requests (OpenAI's flow for open-source, locally hosted apps).
//!
//! * First sign-in registers a client for this user and workspace with
//!   `client_id=dynamic_agent_client`; the issued `oaiapp_…` client id is saved
//!   and reused for every later sign-in to that account.
//! * Authorization code + PKCE (S256) through the system browser, answered on
//!   a loopback listener at `http://127.0.0.1:<port>/auth/callback`.
//! * The ID token is verified (RS256 against the issuer's JWKS, issuer,
//!   audience, expiry, nonce) and the granted scopes must include
//!   `chatgpt.tokens.use.direct` before the plan is used.
//! * Access tokens last an hour and are refreshed (serialized) near expiry;
//!   refresh tokens rotate.
//! * Credentials live in `$PRISM_HOME/auth/chatgpt.json`, written atomically
//!   with owner-only permissions. Tokens are never logged.
//!
//! Spec: developers.openai.com/siwc (token-sharing for open-source apps).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine as _;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
pub use tokio_util::sync::CancellationToken;

/// Production issuer.
pub const ISSUER: &str = "https://auth.openai.com";
/// The API the plan is used for (`resource`, token audience).
pub const RESOURCE: &str = "https://api.openai.com/v1";
/// Where users review usage and limits.
pub const USAGE_URL: &str = "https://chatgpt.com/settings/usage";
const REGISTRATION_CLIENT: &str = "dynamic_agent_client";
const AGENT_NAME: &str = "Prism";
const SCOPES: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const CALLBACK_PATH: &str = "/auth/callback";
const PREFERRED_PORT: u16 = 1455;
/// Send `ext_agent_host_id` on authorization. Off, as in OpenAI's devkit:
/// "Enable only when the authorization provider supports ext_agent_host_id";
/// with it, the production issuer accepted the authorization but refused the
/// code exchange (`invalid_grant`). The host id is still created and kept.
const SEND_HOST_ID: bool = false;
/// Store format. 2: registrations made while the host id was sent and never
/// finished signing in are dropped, so the next attempt registers cleanly.
const STORE_VERSION: u32 = 2;
/// How long the browser step may take.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Refresh this long before the access token expires.
const REFRESH_MARGIN_SECS: i64 = 300;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AuthError {
    #[error("sign-in was declined in the browser")]
    Declined,
    #[error("sign-in was cancelled")]
    Cancelled,
    #[error("sign-in timed out")]
    TimedOut,
    #[error("the sign-in response did not match this attempt")]
    StateMismatch,
    #[error("sign-in failed: {0}")]
    Failed(String),
    /// OpenAI refused the authorization code (`invalid_grant`). Seen when the
    /// account's plan can't be used by other apps (e.g. ChatGPT Free), or the
    /// code went stale.
    #[error("sign-in failed: {0}")]
    ExchangeRefused(String),
    #[error("the ID token could not be verified: {0}")]
    IdToken(String),
    #[error("this ChatGPT account is different from the one being signed in")]
    AccountMismatch,
    #[error("not signed in with ChatGPT")]
    NotSignedIn,
    #[error("ChatGPT plan use was not allowed for Prism")]
    PlanNotEnabled,
    #[error("the ChatGPT session ended; sign in again")]
    SignInAgain,
    #[error("network error: {0}")]
    Network(String),
    #[error("could not save the ChatGPT sign-in: {0}")]
    Io(String),
}

impl AuthError {
    /// Short machine code for the UI.
    pub fn code(&self) -> &'static str {
        match self {
            AuthError::Declined => "declined",
            AuthError::Cancelled => "cancelled",
            AuthError::TimedOut => "timed_out",
            AuthError::StateMismatch => "state_mismatch",
            AuthError::Failed(_) => "failed",
            AuthError::ExchangeRefused(_) => "exchange_refused",
            AuthError::IdToken(_) => "id_token",
            AuthError::AccountMismatch => "account_mismatch",
            AuthError::NotSignedIn => "not_signed_in",
            AuthError::PlanNotEnabled => "plan_not_enabled",
            AuthError::SignInAgain => "sign_in_again",
            AuthError::Network(_) => "network",
            AuthError::Io(_) => "io",
        }
    }
}

// ── Stored state ────────────────────────────────────────────────────────────

/// One registration: an issued client id bound to a user and workspace.
/// `Debug` leaves the tokens out.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Account {
    pub client_id: String,
    pub issuer: String,
    /// Validated ID-token subject.
    pub subject: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub id_token: Option<String>,
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub token_type: Option<String>,
    /// Unix seconds.
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub saved_at: Option<String>,
    /// The "You're using your ChatGPT plan" note was shown.
    #[serde(default)]
    pub welcomed: bool,
}

impl std::fmt::Debug for Account {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let set = |o: &Option<String>| if o.is_some() { "<set>" } else { "<none>" };
        f.debug_struct("Account")
            .field("client_id", &self.client_id)
            .field("issuer", &self.issuer)
            .field("subject", &self.subject)
            .field("email", &self.email)
            .field("id_token", &set(&self.id_token))
            .field("access_token", &set(&self.access_token))
            .field("refresh_token", &set(&self.refresh_token))
            .field("expires_at", &self.expires_at)
            .field("scopes", &self.scopes)
            .finish_non_exhaustive()
    }
}

impl Account {
    fn signed_in(&self) -> bool {
        self.refresh_token.is_some() || self.access_token.is_some()
    }
    fn plan_enabled(&self) -> bool {
        self.scopes.iter().any(|s| s == PLAN_SCOPE)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    version: u32,
    /// `urn:uuid:…`, created once for this installation (the agent host).
    #[serde(default)]
    ext_agent_host_id: Option<String>,
    /// Client id of the account in use.
    #[serde(default)]
    active: Option<String>,
    #[serde(default)]
    accounts: Vec<Account>,
}

impl Store {
    fn account(&self, client_id: &str) -> Option<&Account> {
        self.accounts.iter().find(|a| a.client_id == client_id)
    }
    fn account_mut(&mut self, client_id: &str) -> Option<&mut Account> {
        self.accounts.iter_mut().find(|a| a.client_id == client_id)
    }
    fn active(&self) -> Option<&Account> {
        self.active.as_deref().and_then(|c| self.account(c))
    }
}

/// What the UI may know (no tokens).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatGptStatus {
    pub signed_in: bool,
    /// Signed in and the plan scope was granted.
    pub plan_enabled: bool,
    pub email: Option<String>,
    pub name: Option<String>,
    /// Show the one-time "You're using your ChatGPT plan" note.
    pub show_welcome: bool,
    /// A registration exists but its session ended (sign in again).
    pub needs_sign_in: bool,
    /// Saved registrations (email or a short label), active first.
    pub accounts: Vec<String>,
}

/// How to start a sign-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SignInMode {
    /// Reuse the active (or last) registration if there is one, else register.
    #[default]
    Continue,
    /// Register another ChatGPT account or workspace.
    NewAccount,
    /// Ask for consent again (after plan use was declined).
    Reconsent,
}

// ── Endpoints ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct Endpoints {
    issuer: String,
    authorize: String,
    token: String,
    discovery: String,
}

impl Endpoints {
    fn for_issuer(issuer: &str) -> Self {
        let i = issuer.trim_end_matches('/');
        Self {
            issuer: i.to_string(),
            authorize: format!("{i}/api/accounts/authorize"),
            token: format!("{i}/api/accounts/oauth/token"),
            discovery: format!("{i}/.well-known/openid-configuration"),
        }
    }
}

// ── The service ─────────────────────────────────────────────────────────────

pub struct ChatGptAuth {
    path: PathBuf,
    ep: Endpoints,
    http: reqwest::Client,
    store: Mutex<Store>,
    /// Serializes refreshes (rotating refresh tokens).
    refresh_lock: tokio::sync::Mutex<()>,
    /// Loopback ports to try (tests use 0).
    ports: Vec<u16>,
}

impl ChatGptAuth {
    /// Credentials at `home/auth/chatgpt.json`, production issuer.
    pub fn open(home: &Path) -> Arc<Self> {
        Self::with_issuer(home.join("auth").join("chatgpt.json"), ISSUER, vec![PREFERRED_PORT, 0])
    }

    /// Custom issuer (tests).
    pub fn with_issuer(path: PathBuf, issuer: &str, ports: Vec<u16>) -> Arc<Self> {
        let loaded = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Store>(&b).ok());
        let migrate = loaded.as_ref().is_some_and(|s| s.version < STORE_VERSION);
        let mut store = loaded.unwrap_or_default();
        if migrate {
            store.accounts.retain(|a| !a.subject.is_empty());
            if store.active.as_ref().is_some_and(|c| !store.accounts.iter().any(|a| &a.client_id == c)) {
                store.active = None;
            }
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(format!("Prism/{}", env!("CARGO_PKG_VERSION")))
            .default_headers(reqwest::header::HeaderMap::from_iter([(
                reqwest::header::ACCEPT,
                reqwest::header::HeaderValue::from_static("application/json"),
            )]))
            .build()
            .unwrap_or_default();
        let auth = Arc::new(Self {
            path,
            ep: Endpoints::for_issuer(issuer),
            http,
            store: Mutex::new(store),
            refresh_lock: tokio::sync::Mutex::new(()),
            ports,
        });
        if migrate {
            let s = auth.lock().clone();
            let _ = auth.save(&s);
        }
        auth
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> ChatGptStatus {
        let s = self.lock();
        let active = s.active();
        let mut accounts: Vec<String> = Vec::new();
        if let Some(a) = active {
            accounts.push(label_of(a));
        }
        for a in &s.accounts {
            // Skip registrations that never finished signing in.
            if Some(&a.client_id) != s.active.as_ref() && !a.subject.is_empty() {
                accounts.push(label_of(a));
            }
        }
        match active {
            Some(a) if a.signed_in() => ChatGptStatus {
                signed_in: true,
                plan_enabled: a.plan_enabled(),
                email: a.email.clone(),
                name: a.name.clone(),
                show_welcome: a.plan_enabled() && !a.welcomed,
                needs_sign_in: false,
                accounts,
            },
            Some(a) => ChatGptStatus {
                email: a.email.clone(),
                name: a.name.clone(),
                needs_sign_in: true,
                accounts,
                ..Default::default()
            },
            None => ChatGptStatus { accounts, ..Default::default() },
        }
    }

    /// Signed in with plan use granted.
    pub fn is_ready(&self) -> bool {
        self.status().plan_enabled
    }

    pub fn mark_welcomed(&self) -> Result<(), AuthError> {
        let mut s = self.lock();
        let Some(c) = s.active.clone() else { return Ok(()) };
        if let Some(a) = s.account_mut(&c) {
            a.welcomed = true;
        }
        self.save(&s)
    }

    fn save(&self, s: &Store) -> Result<(), AuthError> {
        let mut s = s.clone();
        s.version = STORE_VERSION;
        let bytes = serde_json::to_vec_pretty(&s).map_err(|e| AuthError::Io(e.to_string()))?;
        write_private(&self.path, &bytes).map_err(|e| AuthError::Io(e.to_string()))
    }

    fn host_id(&self) -> Result<String, AuthError> {
        let mut s = self.lock();
        if let Some(h) = &s.ext_agent_host_id {
            return Ok(h.clone());
        }
        let h = format!("urn:uuid:{}", uuid::Uuid::new_v4());
        s.ext_agent_host_id = Some(h.clone());
        self.save(&s)?;
        Ok(h)
    }

    /// Open the loopback listener and build the authorization URL. Open
    /// `url` in the system browser, then await [`PendingSignIn::finish`].
    pub async fn start_sign_in(self: &Arc<Self>, mode: SignInMode) -> Result<PendingSignIn, AuthError> {
        let host_id = self.host_id()?;
        let (listener, port) = bind_loopback(&self.ports).await?;
        let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
        let state = random_token();
        let nonce = random_token();
        let verifier = random_token();
        let challenge = B64.encode(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()));

        let reuse = if mode == SignInMode::NewAccount {
            None
        } else {
            let s = self.lock();
            s.active().or_else(|| s.accounts.last()).cloned()
        };
        let mut q: Vec<(&str, String)> = Vec::new();
        match &reuse {
            Some(a) => {
                q.push(("client_id", a.client_id.clone()));
                if let Some(t) = &a.id_token {
                    q.push(("id_token_hint", t.clone()));
                }
                if let Some(e) = &a.email {
                    q.push(("login_hint", e.clone()));
                }
            }
            None => {
                q.push(("client_id", REGISTRATION_CLIENT.into()));
                q.push(("agent_name_hint", AGENT_NAME.into()));
            }
        }
        if SEND_HOST_ID {
            q.push(("ext_agent_host_id", host_id));
        }
        q.push(("response_type", "code".into()));
        q.push(("redirect_uri", redirect_uri.clone()));
        q.push(("scope", SCOPES.into()));
        q.push(("resource", RESOURCE.into()));
        q.push(("state", state.clone()));
        q.push(("nonce", nonce.clone()));
        q.push(("code_challenge_method", "S256".into()));
        q.push(("code_challenge", challenge));
        if mode == SignInMode::Reconsent {
            q.push(("prompt", "consent".into()));
        }
        let url = Url::parse_with_params(&self.ep.authorize, &q)
            .map_err(|e| AuthError::Failed(e.to_string()))?
            .to_string();
        Ok(PendingSignIn {
            auth: self.clone(),
            url,
            listener,
            redirect_uri,
            state,
            nonce,
            verifier,
            reuse_client: reuse.map(|a| a.client_id),
        })
    }

    /// A valid access token for the active account (refreshed when needed).
    pub async fn access_token(&self) -> Result<String, AuthError> {
        if let Some(t) = self.fresh_token()? {
            return Ok(t);
        }
        let _guard = self.refresh_lock.lock().await;
        // Another caller may have refreshed while we waited.
        if let Some(t) = self.fresh_token()? {
            return Ok(t);
        }
        self.refresh().await
    }

    fn fresh_token(&self) -> Result<Option<String>, AuthError> {
        let s = self.lock();
        let a = s.active().ok_or(AuthError::NotSignedIn)?;
        if !a.signed_in() {
            return Err(AuthError::SignInAgain);
        }
        if !a.plan_enabled() {
            return Err(AuthError::PlanNotEnabled);
        }
        let now = chrono::Utc::now().timestamp();
        match (&a.access_token, a.expires_at) {
            (Some(t), Some(exp)) if exp - REFRESH_MARGIN_SECS > now => Ok(Some(t.clone())),
            _ => Ok(None),
        }
    }

    async fn refresh(&self) -> Result<String, AuthError> {
        let (client_id, refresh_token) = {
            let s = self.lock();
            let a = s.active().ok_or(AuthError::NotSignedIn)?;
            let rt = a.refresh_token.clone().ok_or(AuthError::SignInAgain)?;
            (a.client_id.clone(), rt)
        };
        let resp = self
            .http
            .post(&self.ep.token)
            .form(&[
                ("grant_type", "refresh_token"),
                ("client_id", client_id.as_str()),
                ("refresh_token", refresh_token.as_str()),
                ("resource", RESOURCE),
            ])
            .send()
            .await
            .map_err(|e| AuthError::Network(e.to_string()))?;
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let code = oauth_error_code(&body);
            if status.is_server_error() {
                return Err(AuthError::Network(format!("token endpoint {status}")));
            }
            if UNUSABLE_REFRESH.contains(&code.as_str()) || (code.is_empty() && status.as_u16() == 401) {
                // The renewable session is over: drop the tokens, keep the registration.
                let mut s = self.lock();
                if let Some(a) = s.account_mut(&client_id) {
                    a.access_token = None;
                    a.refresh_token = None;
                    a.expires_at = None;
                }
                let _ = self.save(&s);
                return Err(AuthError::SignInAgain);
            }
            return Err(AuthError::Failed(format!("refresh: {status} {code}")));
        }
        let tok: TokenResponse = serde_json::from_value(body).map_err(|e| AuthError::Failed(format!("refresh: {e}")))?;
        let mut s = self.lock();
        let a = s.account_mut(&client_id).ok_or(AuthError::NotSignedIn)?;
        apply_tokens(a, &tok);
        let access = a.access_token.clone().ok_or(AuthError::SignInAgain)?;
        self.save(&s)?;
        Ok(access)
    }

    /// Revoke the renewable session and forget the tokens (the registration
    /// and host id are kept for the next sign-in). Returns whether the
    /// revocation was confirmed by OpenAI.
    pub async fn sign_out(&self) -> Result<bool, AuthError> {
        let _guard = self.refresh_lock.lock().await;
        let (client_id, refresh_token) = {
            let s = self.lock();
            let Some(a) = s.active() else { return Ok(true) };
            (a.client_id.clone(), a.refresh_token.clone())
        };
        let mut confirmed = refresh_token.is_none();
        if let Some(rt) = refresh_token {
            if let Ok(endpoint) = self.discovery_field("revocation_endpoint").await {
                for attempt in 0..3u32 {
                    let r = self
                        .http
                        .post(&endpoint)
                        .form(&[
                            ("token", rt.as_str()),
                            ("token_type_hint", "refresh_token"),
                            ("client_id", client_id.as_str()),
                        ])
                        .send()
                        .await;
                    match r {
                        Ok(resp) if resp.status().is_success() => {
                            confirmed = true;
                            break;
                        }
                        Ok(resp) if !resp.status().is_server_error() => break,
                        _ => tokio::time::sleep(Duration::from_millis(400 << attempt)).await,
                    }
                }
            }
        }
        let mut s = self.lock();
        if let Some(a) = s.account_mut(&client_id) {
            a.access_token = None;
            a.refresh_token = None;
            a.id_token = None;
            a.expires_at = None;
        }
        self.save(&s)?;
        Ok(confirmed)
    }

    async fn discovery(&self) -> Result<Value, AuthError> {
        let resp = self
            .http
            .get(&self.ep.discovery)
            .send()
            .await
            .map_err(|e| AuthError::Network(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(AuthError::Network(format!("openid-configuration: {}", resp.status())));
        }
        resp.json().await.map_err(|e| AuthError::Network(e.to_string()))
    }

    async fn discovery_field(&self, field: &str) -> Result<String, AuthError> {
        self.discovery()
            .await?
            .get(field)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| AuthError::Failed(format!("no {field} in openid-configuration")))
    }

    /// Verify an ID token: RS256 signature against the issuer's JWKS, then
    /// issuer, audience, expiry and nonce. Returns its claims.
    async fn verify_id_token(&self, token: &str, client_id: &str, nonce: &str) -> Result<Value, AuthError> {
        let mut parts = token.split('.');
        let (Some(h), Some(p), Some(sig), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            return Err(AuthError::IdToken("malformed".into()));
        };
        let header: Value = decode_json(h).ok_or_else(|| AuthError::IdToken("bad header".into()))?;
        if header.get("alg").and_then(Value::as_str) != Some("RS256") {
            return Err(AuthError::IdToken("unexpected algorithm".into()));
        }
        let kid = header.get("kid").and_then(Value::as_str);
        let jwks_uri = self.discovery_field("jwks_uri").await?;
        let jwks: Value = self
            .http
            .get(&jwks_uri)
            .send()
            .await
            .map_err(|e| AuthError::Network(e.to_string()))?
            .json()
            .await
            .map_err(|e| AuthError::Network(e.to_string()))?;
        let keys = jwks.get("keys").and_then(Value::as_array).cloned().unwrap_or_default();
        let candidates: Vec<&Value> = keys
            .iter()
            .filter(|k| k.get("kty").and_then(Value::as_str) == Some("RSA"))
            .filter(|k| kid.is_none() || k.get("kid").and_then(Value::as_str) == kid)
            .collect();
        let sig = B64.decode(sig).map_err(|_| AuthError::IdToken("bad signature encoding".into()))?;
        let signed = format!("{h}.{p}");
        let ok = candidates.iter().any(|k| {
            let n = k.get("n").and_then(Value::as_str).and_then(|v| B64.decode(v).ok());
            let e = k.get("e").and_then(Value::as_str).and_then(|v| B64.decode(v).ok());
            match (n, e) {
                (Some(n), Some(e)) => ring::signature::RsaPublicKeyComponents { n: &n, e: &e }
                    .verify(&ring::signature::RSA_PKCS1_2048_8192_SHA256, signed.as_bytes(), &sig)
                    .is_ok(),
                _ => false,
            }
        });
        if !ok {
            return Err(AuthError::IdToken("signature".into()));
        }
        let claims: Value = decode_json(p).ok_or_else(|| AuthError::IdToken("bad payload".into()))?;
        if claims.get("iss").and_then(Value::as_str) != Some(self.ep.issuer.as_str()) {
            return Err(AuthError::IdToken("issuer".into()));
        }
        let aud_ok = match claims.get("aud") {
            Some(Value::String(a)) => a == client_id,
            Some(Value::Array(a)) => a.iter().any(|x| x.as_str() == Some(client_id)),
            _ => false,
        };
        if !aud_ok {
            return Err(AuthError::IdToken("audience".into()));
        }
        let now = chrono::Utc::now().timestamp();
        match claims.get("exp").and_then(Value::as_i64) {
            Some(exp) if exp + 60 > now => {}
            _ => return Err(AuthError::IdToken("expired".into())),
        }
        if claims.get("nonce").and_then(Value::as_str) != Some(nonce) {
            return Err(AuthError::IdToken("nonce".into()));
        }
        if claims.get("sub").and_then(Value::as_str).filter(|s| !s.is_empty()).is_none() {
            return Err(AuthError::IdToken("subject".into()));
        }
        Ok(claims)
    }
}

const UNUSABLE_REFRESH: &[&str] = &[
    "invalid_grant",
    "invalid_refresh_token",
    "token_expired",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "refresh_token_reused",
];

fn oauth_error_code(body: &Value) -> String {
    match body.get("error") {
        Some(Value::String(s)) => s.clone(),
        Some(o) => o.get("code").and_then(Value::as_str).unwrap_or_default().to_string(),
        None => String::new(),
    }
}

/// " (request id …)" for error reports, when the server sent one.
fn request_id(h: &reqwest::header::HeaderMap) -> String {
    ["x-request-id", "x-oai-request-id", "cf-ray"]
        .iter()
        .find_map(|k| h.get(*k).and_then(|v| v.to_str().ok()))
        .map(|v| format!(" (request id {})", v.chars().take(80).collect::<String>()))
        .unwrap_or_default()
}

/// `error` plus `error_description` when the server sent one (never tokens).
fn oauth_error_text(body: &Value) -> String {
    let code = oauth_error_code(body);
    match body.get("error_description").and_then(Value::as_str) {
        Some(d) if !d.is_empty() => format!("{code}: {}", d.chars().take(300).collect::<String>()),
        _ => code,
    }
}

fn label_of(a: &Account) -> String {
    a.email.clone().or_else(|| a.name.clone()).unwrap_or_else(|| "ChatGPT".into())
}

/// No `Debug`: it holds tokens.
#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    scope: Option<String>,
}

fn apply_tokens(a: &mut Account, t: &TokenResponse) {
    let now = chrono::Utc::now();
    a.access_token = Some(t.access_token.clone());
    if let Some(r) = &t.refresh_token {
        a.refresh_token = Some(r.clone());
    }
    if let Some(i) = &t.id_token {
        a.id_token = Some(i.clone());
    }
    a.token_type = t.token_type.clone().or(a.token_type.take());
    a.expires_at = Some(now.timestamp() + t.expires_in.unwrap_or(3600));
    if let Some(sc) = &t.scope {
        a.scopes = sc.split_whitespace().map(str::to_string).collect();
        a.scopes.sort();
    }
    a.saved_at = Some(now.to_rfc3339());
}

// ── Pending sign-in ─────────────────────────────────────────────────────────

/// A sign-in waiting for the browser.
pub struct PendingSignIn {
    auth: Arc<ChatGptAuth>,
    /// Open this in the system browser. It may carry an `id_token_hint`:
    /// never log it.
    pub url: String,
    listener: TcpListener,
    redirect_uri: String,
    state: String,
    nonce: String,
    verifier: String,
    reuse_client: Option<String>,
}

impl PendingSignIn {
    /// Wait for the browser callback, exchange the code, verify and save.
    /// No callback came. A reused registration that never finished signing
    /// in is dropped: it belongs to the account and workspace that made it,
    /// and for any other one OpenAI stops on its own page ("only available
    /// to members of its workspace", `3p_login_workspace_scope_denied`)
    /// without calling back, so retrying with it would fail the same way.
    fn unanswered(&self, err: AuthError) -> AuthError {
        if let Some(id) = &self.reuse_client {
            let mut s = self.auth.lock();
            if s.account(id).is_some_and(|a| a.subject.is_empty()) {
                s.accounts.retain(|a| &a.client_id != id);
                if s.active.as_ref() == Some(id) {
                    s.active = None;
                }
                let _ = self.auth.save(&s);
            }
        }
        err
    }

    pub async fn finish(self, cancel: CancellationToken) -> Result<ChatGptStatus, AuthError> {
        let params = tokio::select! {
            _ = cancel.cancelled() => return Err(self.unanswered(AuthError::Cancelled)),
            _ = tokio::time::sleep(SIGN_IN_TIMEOUT) => return Err(self.unanswered(AuthError::TimedOut)),
            r = wait_callback(&self.listener, &self.state) => r?,
        };
        drop(self.listener);
        let get = |k: &str| params.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        // `state` was checked by wait_callback before anything else.
        if let Some(err) = get("error") {
            return Err(if err == "access_denied" { AuthError::Declined } else { AuthError::Failed(err) });
        }
        let code = get("code").ok_or_else(|| AuthError::Failed("no authorization code".into()))?;
        let client_id = match (&self.reuse_client, get("client_id")) {
            (Some(saved), Some(got)) if &got != saved => return Err(AuthError::AccountMismatch),
            (Some(saved), _) => saved.clone(),
            (None, Some(got)) if !got.is_empty() && got != REGISTRATION_CLIENT => got,
            (None, _) => return Err(AuthError::Failed("registration did not return a client id".into())),
        };
        let resp = self
            .auth
            .http
            .post(&self.auth.ep.token)
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", client_id.as_str()),
                ("code", code.as_str()),
                ("code_verifier", self.verifier.as_str()),
                ("redirect_uri", self.redirect_uri.as_str()),
                ("resource", RESOURCE),
            ])
            .send()
            .await
            .map_err(|e| AuthError::Network(e.to_string()))?;
        let status = resp.status();
        let req_id = request_id(resp.headers());
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            // The registration itself happened: keep the issued client id so
            // the next attempt reauthorizes it instead of registering Prism
            // again (OpenAI: on `invalid_grant`, discard the code and start a
            // fresh authorization with the issued client id).
            if self.reuse_client.is_none() {
                let mut s = self.auth.lock();
                if s.account(&client_id).is_none() {
                    s.accounts.push(Account {
                        client_id: client_id.clone(),
                        issuer: self.auth.ep.issuer.clone(),
                        ..Default::default()
                    });
                    let _ = self.auth.save(&s);
                }
            }
            let detail = format!("code exchange: {status} {}{req_id}", oauth_error_text(&body));
            return Err(if oauth_error_code(&body) == "invalid_grant" {
                AuthError::ExchangeRefused(detail)
            } else {
                AuthError::Failed(detail)
            });
        }
        let tok: TokenResponse = serde_json::from_value(body).map_err(|e| AuthError::Failed(format!("token response: {e}")))?;
        let id_token = tok.id_token.clone().ok_or_else(|| AuthError::IdToken("missing".into()))?;
        let claims = self.auth.verify_id_token(&id_token, &client_id, &self.nonce).await?;
        let subject = claims["sub"].as_str().unwrap_or_default().to_string();
        let email = claims.get("email").and_then(Value::as_str).map(str::to_string);
        let name = claims.get("name").and_then(Value::as_str).map(str::to_string);

        let auth = &self.auth;
        let mut s = auth.lock();
        if let Some(existing) = s.account(&client_id) {
            // An empty subject is a registration whose code exchange failed.
            if !existing.subject.is_empty() && existing.subject != subject {
                return Err(AuthError::AccountMismatch);
            }
        }
        if s.account(&client_id).is_none() {
            s.accounts.push(Account {
                client_id: client_id.clone(),
                issuer: auth.ep.issuer.clone(),
                subject: subject.clone(),
                ..Default::default()
            });
        }
        let a = s.account_mut(&client_id).expect("just inserted");
        a.subject = subject.clone();
        a.email = email.or(a.email.take());
        a.name = name.or(a.name.take());
        apply_tokens(a, &tok);
        a.id_token = Some(id_token);
        s.active = Some(client_id);
        auth.save(&s)?;
        drop(s);
        Ok(auth.status())
    }
}

async fn bind_loopback(ports: &[u16]) -> Result<(TcpListener, u16), AuthError> {
    let mut last = String::new();
    for p in ports {
        match TcpListener::bind(("127.0.0.1", *p)).await {
            Ok(l) => {
                let port = l.local_addr().map_err(|e| AuthError::Io(e.to_string()))?.port();
                return Ok((l, port));
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(AuthError::Io(format!("could not open a local port for sign-in: {last}")))
}

/// Serve the loopback until a request to the callback path carries our
/// `state`. Other requests (favicon, stray tabs) get a 404.
async fn wait_callback(listener: &TcpListener, state: &str) -> Result<Vec<(String, String)>, AuthError> {
    loop {
        let (mut sock, _) = listener.accept().await.map_err(|e| AuthError::Io(e.to_string()))?;
        let mut buf = Vec::with_capacity(2048);
        let mut chunk = [0u8; 2048];
        let read = tokio::time::timeout(Duration::from_secs(10), async {
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 16 * 1024 {
                let n = sock.read(&mut chunk).await?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Ok::<_, std::io::Error>(())
        })
        .await;
        if !matches!(read, Ok(Ok(()))) {
            continue;
        }
        let head = String::from_utf8_lossy(&buf);
        let target = head
            .lines()
            .next()
            .and_then(|l| {
                let mut it = l.split_whitespace();
                (it.next() == Some("GET")).then(|| it.next()).flatten()
            })
            .unwrap_or("")
            .to_string();
        let url = Url::parse(&format!("http://127.0.0.1{target}")).ok();
        let Some(url) = url.filter(|u| u.path() == CALLBACK_PATH) else {
            let _ = respond(&mut sock, 404, "Not found", "").await;
            continue;
        };
        let params: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        let got_state = params.iter().find(|(k, _)| k == "state").map(|(_, v)| v.as_str());
        if got_state != Some(state) {
            let _ = respond(&mut sock, 400, "Prism", PAGE_MISMATCH).await;
            // A stale or forged callback: keep waiting for the real one.
            continue;
        }
        let denied = params.iter().any(|(k, _)| k == "error");
        let _ = respond(&mut sock, 200, "Prism", if denied { PAGE_DENIED } else { PAGE_DONE }).await;
        return Ok(params);
    }
}

const PAGE_DONE: &str = "Signed in. You can close this tab and return to Prism.<br>已登入，可以關閉這個分頁並回到 Prism。";
const PAGE_DENIED: &str = "Sign-in was not completed. You can close this tab.<br>登入未完成，可以關閉這個分頁。";
const PAGE_MISMATCH: &str = "This sign-in link is out of date. Start again from Prism.<br>這個登入連結已失效，請從 Prism 重新開始。";

async fn respond(sock: &mut tokio::net::TcpStream, status: u16, title: &str, text: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        _ => "Not Found",
    };
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{font:15px/1.6 -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0;color:#333}}\
         @media(prefers-color-scheme:dark){{body{{background:#111;color:#ddd}}}}</style></head><body><p>{text}</p></body></html>"
    );
    let msg = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    sock.write_all(msg.as_bytes()).await?;
    sock.shutdown().await
}

// ── Helpers ─────────────────────────────────────────────────────────────────

fn random_token() -> String {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut b)
        .expect("system random");
    B64.encode(b)
}

fn decode_json(seg: &str) -> Option<Value> {
    serde_json::from_slice(&B64.decode(seg.trim_end_matches('=')).ok()?).ok()
}

/// Write `bytes` to `path` atomically, readable by the owner only.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("auth"),
        std::process::id()
    ));
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_example() {
        // RFC 7636 appendix B.
        let v = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let c = B64.encode(ring::digest::digest(&ring::digest::SHA256, v.as_bytes()));
        assert_eq!(c, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn random_tokens_are_long_and_distinct() {
        let a = random_token();
        assert_eq!(a.len(), 43);
        assert_ne!(a, random_token());
    }

    #[cfg(unix)]
    #[test]
    fn credentials_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempdir();
        let p = d.join("auth").join("chatgpt.json");
        write_private(&p, b"{}").unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_dir_all(d);
    }

    fn tempdir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("prism-chatgpt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}

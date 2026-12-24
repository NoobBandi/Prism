//! Signing in to MCP servers in the browser, against a server that is its own
//! authorization server: discovery, registration, PKCE, renewal, and answers
//! and metadata that must be refused.

mod fake_http;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use fake_http::*;
use prism_config::{mcp::McpOAuthConfig, McpServerConfig};
use prism_engine::mcp::oauth::PendingSignIn;
use prism_engine::mcp::OAuthError;
use prism_engine::Engine;
use reqwest::Url;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct World {
    base: String,
    /// Changes to the two metadata documents.
    resource: Option<String>,
    issuer: Option<String>,
    meta: Value,
    no_metadata: bool,
    no_registration: bool,
    /// Codes given out: the PKCE challenge and callback they belong to.
    challenge: String,
    redirect: String,
    n: u32,
    access: String,
    refresh: String,
    expires_in: i64,
    /// Scopes `create` needs that the token hasn't.
    lacks: Option<String>,
    registered: Vec<Value>,
    token_calls: Vec<(Vec<(String, String)>, Option<String>)>,
    revoked: Vec<String>,
    /// The form a code was asked for with, and what is said before it was typed.
    device: Vec<(String, String)>,
    answers: Vec<&'static str>,
}

type Shared = Arc<Mutex<World>>;

fn form(body: &str) -> Vec<(String, String)> {
    Url::parse(&format!("http://x/?{body}")).unwrap().query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}
fn get<'a>(f: &'a [(String, String)], k: &str) -> Option<&'a str> {
    f.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
}

fn route(w: &mut World, req: &Req) -> Resp {
    let base = w.base.clone();
    let path = req.path.split('?').next().unwrap();
    match (req.method.as_str(), path) {
        ("GET", "/meta/mcp") if !w.no_metadata => Resp::json(json!({ "resource": w.resource.clone().unwrap_or(format!("{base}/mcp")), "authorization_servers": [base], "scopes_supported": ["everything"] })),
        ("GET", "/.well-known/oauth-authorization-server") if !w.no_metadata => {
            let mut m = json!({
                "issuer": w.issuer.clone().unwrap_or(base.clone()), "authorization_endpoint": format!("{base}/authorize?tenant=1"), "token_endpoint": format!("{base}/token"),
                "registration_endpoint": format!("{base}/register"), "revocation_endpoint": format!("{base}/revoke"),
                "code_challenge_methods_supported": ["S256"], "token_endpoint_auth_methods_supported": ["client_secret_basic", "none"],
                "authorization_response_iss_parameter_supported": true, "scopes_supported": null,
            });
            if w.no_registration {
                m["registration_endpoint"] = Value::Null;
            }
            for (k, v) in w.meta.as_object().into_iter().flatten() {
                m[k] = v.clone();
            }
            Resp::json(m)
        }
        ("POST", "/register") => {
            w.registered.push(req.json());
            Resp::status(201, &json!({ "client_id": format!("client-{}", w.registered.len()), "token_endpoint_auth_method": "none", "redirect_uris": req.json()["redirect_uris"] }).to_string())
        }
        ("POST", "/device") => {
            w.device = form(&req.body);
            Resp::json(json!({ "device_code": "dev-1", "user_code": "WXYZ-1234", "verification_uri": format!("{base}/type"), "expires_in": 60, "interval": 0 }))
        }
        ("POST", "/token") => {
            let f = form(&req.body);
            w.token_calls.push((f.clone(), req.header("authorization").map(str::to_string)));
            if get(&f, "grant_type") == Some("urn:ietf:params:oauth:grant-type:device_code") {
                // GitHub's way: 200 with an `error`, and no `expires_in`.
                if get(&f, "device_code") != Some("dev-1") || get(&f, "client_id") != Some("own") || get(&f, "client_secret").is_some() {
                    return Resp::json(json!({ "error": "incorrect_device_code" }));
                }
                if !w.answers.is_empty() {
                    let e = w.answers.remove(0);
                    return Resp::json(json!({ "error": e }));
                }
                w.access = "gho-1".into();
                return Resp::json(json!({ "access_token": "gho-1", "token_type": "bearer", "scope": "repo,read:org" }));
            }
            let ok = match get(&f, "grant_type") {
                Some("authorization_code") => {
                    let v = get(&f, "code_verifier").unwrap_or("");
                    let c = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, v.as_bytes()));
                    get(&f, "code") == Some("good") && c == w.challenge && get(&f, "redirect_uri") == Some(&w.redirect)
                }
                Some("refresh_token") => get(&f, "refresh_token") == Some(&w.refresh),
                _ => false,
            };
            if !ok || get(&f, "resource") != Some(&format!("{base}/mcp")) {
                return Resp::status(400, r#"{"error":"invalid_grant","error_description":"no such grant"}"#);
            }
            w.n += 1;
            w.access = format!("at-{}", w.n);
            w.refresh = format!("rt-{}", w.n);
            Resp::json(json!({ "access_token": w.access, "refresh_token": w.refresh, "token_type": "bearer", "expires_in": w.expires_in }))
        }
        ("POST", "/revoke") => {
            w.revoked.push(get(&form(&req.body), "token").unwrap_or("").to_string());
            Resp::Text(200, String::new())
        }
        ("POST", "/mcp") => {
            let who = req.header("authorization").unwrap_or("");
            if w.access.is_empty() || who != format!("Bearer {}", w.access) {
                return Resp::With(401, vec![("www-authenticate", format!("Bearer realm=\"OAuth\", resource_metadata=\"{base}/meta/mcp\", scope=\"read write\""))], "{}".into());
            }
            let b = req.json();
            let result = match b["method"].as_str().unwrap_or("") {
                "initialize" => json!({ "protocolVersion": "2025-06-18", "capabilities": { "tools": {} }, "serverInfo": { "name": "issues", "version": "1" } }),
                "tools/list" => json!({ "tools": [{ "name": "create", "inputSchema": { "type": "object" } }] }),
                "tools/call" => {
                    if let Some(s) = &w.lacks {
                        return Resp::With(403, vec![("www-authenticate", format!("Bearer error=\"insufficient_scope\", scope=\"{s}\""))], "{}".into());
                    }
                    json!({ "content": [{ "type": "text", "text": "made" }] })
                }
                _ => return Resp::Text(202, String::new()),
            };
            Resp::json(json!({ "jsonrpc": "2.0", "id": b["id"], "result": result }))
        }
        _ => Resp::not_found(),
    }
}

struct Set {
    w: Shared,
    e: Engine,
    url: String,
    home: tempfile::TempDir,
    server: Server,
    keys: Arc<MemKeys>,
}

async fn set() -> Set {
    // Any free port: these tests run side by side.
    std::env::set_var("PRISM_MCP_CALLBACK_PORT", "0");
    let w: Shared = Arc::new(Mutex::new(World { expires_in: 3600, meta: json!({}), ..Default::default() }));
    let w2 = w.clone();
    let server = serve(move |r| route(&mut w2.lock().unwrap(), r)).await;
    w.lock().unwrap().base = server.base.clone();
    let home = tempfile::tempdir().unwrap();
    let keys = Arc::new(MemKeys::default());
    let e = Engine::with_home_and_keys(Default::default(), home.path().to_path_buf(), keys.clone());
    Set { url: format!("{}/mcp", server.base), w, e, home, server, keys }
}

fn cfg(url: &str) -> McpServerConfig {
    McpServerConfig { url: Some(url.into()), enabled: true, ..Default::default() }
}

impl Set {
    async fn state(&self, name: &str) -> prism_protocol::McpServerStatus {
        let end = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let st = self.e.mcp_status().into_iter().find(|s| s.name == name).expect("configured");
            if st.state != "starting" {
                return st;
            }
            assert!(tokio::time::Instant::now() < end, "still starting");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    /// The browser's side: what the person was sent to, noted by the server.
    fn seen(&self, p: &PendingSignIn) -> Vec<(String, String)> {
        let q: Vec<(String, String)> = Url::parse(&p.url).unwrap().query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        let mut w = self.w.lock().unwrap();
        w.challenge = get(&q, "code_challenge").unwrap().into();
        w.redirect = get(&q, "redirect_uri").unwrap().into();
        q
    }
    /// Answer the callback with `extra` and finish.
    async fn answer(&self, p: PendingSignIn, extra: &str) -> Result<(), OAuthError> {
        let q = self.seen(&p);
        let to = format!("{}?state={}&{extra}", get(&q, "redirect_uri").unwrap(), get(&q, "state").unwrap());
        let (r, page) = tokio::join!(p.finish(CancellationToken::new()), async { reqwest::get(to).await.unwrap().text().await.unwrap() });
        assert_eq!(page.contains("Signed in."), extra.contains("code=") && !matches!(r, Err(OAuthError::Refused(_))), "{page}");
        r
    }
    fn iss(&self) -> String {
        format!("iss={}", self.server.base)
    }
    async fn sign_in(&self, name: &str) {
        let p = self.e.mcp_sign_in(name).await.unwrap();
        self.answer(p, &format!("code=good&{}", self.iss())).await.unwrap();
        self.e.mcp_signed_in(name).unwrap();
        let st = self.state(name).await;
        assert_eq!((st.state.as_str(), st.signed_in, st.needs_auth), ("ready", true, false), "{st:?}");
    }
    async fn call(&self) -> String {
        let tools = self.e.mcp_tools();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let ctx = prism_engine::tools::ToolContext { cwd: self.home.path().into(), shell_rules: Default::default(), cancel: CancellationToken::new(), events: tx, background: None, sandbox: None };
        match tools[0].run(json!({}), &ctx).await {
            Ok(o) => format!("{o:?}"),
            Err(e) => format!("{e:?}"),
        }
    }
    fn file(&self) -> String {
        std::fs::read_to_string(self.home.path().join("auth/mcp.json")).unwrap_or_default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sign_in_renew_and_sign_out() {
    let s = set().await;
    s.e.save_mcp_server("issues", None, cfg(&s.url), None).unwrap();
    let st = s.state("issues").await;
    assert_eq!((st.state.as_str(), st.needs_auth, st.sign_in.as_deref()), ("failed", true, Some("ready")), "{st:?}");

    let p = s.e.mcp_sign_in("issues").await.unwrap();
    let q = s.seen(&p);
    let reg = s.w.lock().unwrap().registered[0].clone();
    let cb = get(&q, "redirect_uri").unwrap().to_string();
    assert_eq!((reg["client_name"].as_str(), reg["application_type"].as_str(), reg["token_endpoint_auth_method"].as_str()), (Some("Prism"), Some("native"), Some("none")));
    assert_eq!(reg["redirect_uris"], json!([cb]));
    assert!(cb.starts_with("http://127.0.0.1:") && cb.ends_with("/callback"), "{cb}");
    assert!(p.url.starts_with(&format!("{}/authorize?tenant=1&", s.server.base)), "{}", p.url);
    for (k, v) in [("response_type", "code"), ("client_id", "client-1"), ("code_challenge_method", "S256"), ("resource", s.url.as_str()), ("scope", "read write")] {
        assert_eq!(get(&q, k), Some(v), "{k}");
    }
    s.answer(p, &format!("code=good&{}", s.iss())).await.unwrap();
    s.e.mcp_signed_in("issues").unwrap();
    assert_eq!(s.state("issues").await.state, "ready");
    assert!(s.call().await.contains("made"));
    assert!(s.file().contains("at-1"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(s.home.path().join("auth/mcp.json")).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // Nothing of it in the config file.
    assert!(!std::fs::read_to_string(s.home.path().join("config.toml")).unwrap().contains("at-1"));

    // The server drops the token early: renewed once, the call goes through.
    s.w.lock().unwrap().access = "gone".into();
    assert!(s.call().await.contains("made"));
    assert!(s.file().contains("at-2") && s.file().contains("rt-2") && !s.file().contains("rt-1"));
    // Calls side by side renew it once: the refresh token rotates.
    s.w.lock().unwrap().access = "gone".into();
    let n = s.w.lock().unwrap().token_calls.len();
    let (a, b, c) = tokio::join!(s.call(), s.call(), s.call());
    assert!([a, b, c].iter().all(|x| x.contains("made")));
    assert_eq!(s.w.lock().unwrap().token_calls.len(), n + 1);

    // A new start of the app has it still.
    let again = Engine::with_home_and_keys(s.e.config(), s.home.path().to_path_buf(), s.keys.clone());
    again.start_mcp();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(again.mcp_status()[0].state, "ready");
    again.mcp_shutdown().await;

    // Signing out voids both tokens; the registration is kept for next time.
    assert!(s.e.mcp_sign_out("issues").await);
    assert_eq!(s.w.lock().unwrap().revoked, ["rt-3", "at-3"]);
    s.w.lock().unwrap().access.clear();
    s.e.mcp_restart("issues");
    let st = s.state("issues").await;
    assert_eq!((st.signed_in, st.sign_in.as_deref()), (false, Some("ready")));
    assert!(!s.file().contains("at-3") && s.file().contains("client-1"));
    s.e.mcp_shutdown().await;
}

/// Tokens about to end are renewed before they are used; when that is refused
/// the server says so instead of leaving tools that can only fail.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_in_that_ended_shows() {
    let s = set().await;
    s.w.lock().unwrap().expires_in = 1;
    s.e.save_mcp_server("issues", None, cfg(&s.url), None).unwrap();
    s.state("issues").await;
    s.sign_in("issues").await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let n = s.w.lock().unwrap().n;
    assert!(s.call().await.contains("made"));
    assert!(s.w.lock().unwrap().n > n, "renewed first");

    {
        let mut w = s.w.lock().unwrap();
        w.access = "gone".into();
        w.refresh = "gone".into();
    }
    let out = s.call().await;
    assert!(out.contains("Settings › MCP"), "{out}");
    let st = s.state("issues").await;
    assert_eq!((st.state.as_str(), st.needs_auth, st.sign_in.as_deref(), st.signed_in), ("failed", true, Some("ready"), false));
    assert!(s.e.mcp_tools().is_empty());
    s.sign_in("issues").await;
    s.e.mcp_shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_that_are_refused() {
    let s = set().await;
    s.e.save_mcp_server("issues", None, cfg(&s.url), None).unwrap();
    s.state("issues").await;
    let start = || s.e.mcp_sign_in("issues");
    // Another issuer's answer, or one without the promised `iss` (mix-up).
    for q in ["code=good&iss=https://evil.example", "code=good", "error=x&error_description=lies&iss=https://evil.example"] {
        let r = s.answer(start().await.unwrap(), q).await;
        assert!(matches!(&r, Err(OAuthError::Refused(m)) if !m.contains("lies")), "{q}: {r:?}");
    }
    assert!(s.w.lock().unwrap().token_calls.is_empty(), "no code is sent on");
    assert_eq!(s.answer(start().await.unwrap(), &format!("error=access_denied&{}", s.iss())).await, Err(OAuthError::Declined));
    let r = s.answer(start().await.unwrap(), &format!("code=bad&{}", s.iss())).await;
    assert!(matches!(&r, Err(OAuthError::Failed(m)) if m.contains("no such grant")), "{r:?}");
    assert!(!s.file().contains("access"));
    // One registration did for all of them …
    assert_eq!(s.w.lock().unwrap().registered.len(), 1);
    // … but one the browser never came back from is not trusted again.
    let p = start().await.unwrap();
    let c = CancellationToken::new();
    c.cancel();
    assert_eq!(p.finish(c).await, Err(OAuthError::Cancelled));
    drop(start().await.unwrap());
    assert_eq!(s.w.lock().unwrap().registered.len(), 2);
    s.e.mcp_shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn metadata_that_is_refused() {
    type Change = fn(&mut World);
    let cases: [(Change, &str); 7] = [
        (|w| w.resource = Some("https://elsewhere.example/mcp".into()), "refused"),
        (|w| w.issuer = Some("https://evil.example".into()), "refused"),
        (|w| w.meta = json!({ "code_challenge_methods_supported": null }), "refused"),
        (|w| w.meta = json!({ "code_challenge_methods_supported": ["plain"] }), "refused"),
        (|w| w.meta = json!({ "authorization_endpoint": "file:///Applications/Calculator.app" }), "refused"),
        (|w| w.meta = json!({ "token_endpoint": "http://example.com/token" }), "refused"),
        (|w| w.no_metadata = true, "no_sign_in"),
    ];
    for (i, (change, code)) in cases.into_iter().enumerate() {
        let s = set().await;
        change(&mut s.w.lock().unwrap());
        s.e.save_mcp_server("issues", None, cfg(&s.url), None).unwrap();
        let st = s.state("issues").await;
        assert_eq!((st.needs_auth, st.sign_in), (true, None), "case {i}");
        assert_eq!(s.e.mcp_sign_in("issues").await.err().map(|e| e.code()), Some(code), "case {i}");
        assert!(s.w.lock().unwrap().registered.is_empty());
        s.e.mcp_shutdown().await;
    }
}

/// GitHub, Asana: no registration, so a client id from the service's settings.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_id_made_by_hand() {
    let s = set().await;
    s.w.lock().unwrap().no_registration = true;
    s.e.save_mcp_server("issues", None, cfg(&s.url), None).unwrap();
    assert_eq!(s.state("issues").await.sign_in.as_deref(), Some("client"));
    assert_eq!(s.e.mcp_sign_in("issues").await.err(), Some(OAuthError::NeedsClient));

    // A fixed port, which someone else has: said, not swapped for another.
    let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = taken.local_addr().unwrap().port();
    let mut c = cfg(&s.url);
    c.oauth = Some(McpOAuthConfig { client_id: Some(" mine ".into()), callback_port: Some(port) });
    s.e.save_mcp_server("issues", Some("issues"), c, None).unwrap();
    s.e.set_mcp_client_secret("issues", "s&cret").unwrap();
    assert_eq!(s.state("issues").await.sign_in.as_deref(), Some("ready"));
    assert_eq!(s.e.mcp_sign_in("issues").await.err(), Some(OAuthError::PortBusy(port)));
    drop(taken);

    let p = s.e.mcp_sign_in("issues").await.unwrap();
    let q = s.seen(&p);
    assert_eq!((get(&q, "client_id"), get(&q, "redirect_uri")), (Some("mine"), Some(format!("http://127.0.0.1:{port}/callback").as_str())));
    s.answer(p, &format!("code=good&{}", s.iss())).await.unwrap();
    s.e.mcp_signed_in("issues").unwrap();
    assert_eq!(s.state("issues").await.state, "ready");
    let (f, auth) = s.w.lock().unwrap().token_calls[0].clone();
    // Only `client_secret_basic` is on the server's list.
    assert_eq!(auth, Some(format!("Basic {}", base64::engine::general_purpose::STANDARD.encode("mine:s%26cret"))));
    assert!(get(&f, "client_secret").is_none() && get(&f, "client_id").is_none());
    let file = std::fs::read_to_string(s.home.path().join("config.toml")).unwrap();
    assert!(file.contains("client_id = \"mine\"") && !file.contains("cret\""), "{file}");
    s.e.mcp_shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tool_that_needs_more_access() {
    let s = set().await;
    s.e.save_mcp_server("issues", None, cfg(&s.url), None).unwrap();
    s.state("issues").await;
    s.sign_in("issues").await;
    s.w.lock().unwrap().lacks = Some("admin".into());
    let out = s.call().await;
    assert!(out.contains("more access") && out.contains("admin"), "{out}");
    let st = s.state("issues").await;
    assert_eq!((st.state.as_str(), st.wants_more), ("ready", true), "its other tools go on");
    let p = s.e.mcp_sign_in("issues").await.unwrap();
    assert_eq!(get(&s.seen(&p), "scope"), Some("read write admin"));
    s.w.lock().unwrap().lacks = None;
    s.answer(p, &format!("code=good&{}", s.iss())).await.unwrap();
    s.e.mcp_signed_in("issues").unwrap();
    assert!(!s.state("issues").await.wants_more);
    s.e.mcp_shutdown().await;
}

/// The sign-in moves with its server, and is never used for another address.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_in_belongs_to_one_server() {
    let s = set().await;
    // Signing in takes the place of a token that was typed.
    s.e.save_mcp_server("issues", None, cfg(&s.url), Some("typed")).unwrap();
    assert_eq!(s.state("issues").await.sign_in.as_deref(), Some("ready"));
    s.sign_in("issues").await;
    assert!(s.keys.keys.lock().unwrap().is_empty() && !s.e.config().mcp_servers["issues"].token_saved);

    s.e.save_mcp_server("work", Some("issues"), cfg(&s.url), None).unwrap();
    let st = s.state("work").await;
    assert_eq!((st.state.as_str(), st.signed_in), ("ready", true));

    // Another address: the token stays home and is revoked.
    let other = set().await;
    s.e.save_mcp_server("work", Some("work"), cfg(&other.url), None).unwrap();
    let st = s.state("work").await;
    assert_eq!((st.state.as_str(), st.signed_in), ("failed", false));
    assert!(other.server.requests().iter().all(|r| !r.header("authorization").unwrap_or("").contains("at-")));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(s.w.lock().unwrap().revoked.len(), 2);

    // A typed token replaces a sign-in; deleting the server ends one.
    other.w.lock().unwrap().n = 10;
    let p = s.e.mcp_sign_in("work").await.unwrap();
    other.answer(p, &format!("code=good&{}", other.iss())).await.unwrap();
    s.e.mcp_signed_in("work").unwrap();
    assert!(s.state("work").await.signed_in);
    s.e.save_mcp_server("work", Some("work"), cfg(&other.url), Some("typed")).unwrap();
    assert!(!s.state("work").await.signed_in && !s.file().contains("at-11"));
    s.e.delete_mcp_server("work").unwrap();
    assert!(!s.file().contains("work"), "{}", s.file());
    // It was deleted while the browser was open.
    assert!(s.e.mcp_signed_in("work").is_err());

    // The config sends its own Authorization: nothing to sign in to.
    let mut c = cfg(&other.url);
    c.http_headers.insert("Authorization".into(), "Basic x".into());
    s.e.save_mcp_server("own", None, c, None).unwrap();
    assert_eq!(s.state("own").await.sign_in, None);
    assert_eq!(s.e.mcp_sign_in("own").await.err(), Some(OAuthError::NoSignIn));
    s.e.mcp_shutdown().await;
}

#[tokio::test]
async fn a_code_typed_at_the_service() {
    let s = set().await;
    {
        let mut w = s.w.lock().unwrap();
        w.no_registration = true;
        w.meta = json!({ "device_authorization_endpoint": format!("{}/device", w.base) });
        w.answers = vec!["authorization_pending", "authorization_pending"];
    }
    s.e.mcp_auth().add_own_app(&s.server.base, "own", "repo read:org");
    s.e.save_mcp_server("gh", None, cfg(&s.url), None).unwrap();
    assert_eq!(s.state("gh").await.sign_in.as_deref(), Some("ready"));

    // Said no, and stopped while waiting: nothing is kept.
    s.w.lock().unwrap().answers = vec!["access_denied"];
    let p = s.e.mcp_sign_in("gh").await.unwrap();
    assert_eq!(p.finish(CancellationToken::new()).await, Err(OAuthError::Declined));
    s.w.lock().unwrap().answers = vec!["expired_token"];
    assert_eq!(s.e.mcp_sign_in("gh").await.unwrap().finish(CancellationToken::new()).await, Err(OAuthError::TimedOut));
    let stop = CancellationToken::new();
    stop.cancel();
    s.w.lock().unwrap().answers = vec!["authorization_pending"; 50];
    assert_eq!(s.e.mcp_sign_in("gh").await.unwrap().finish(stop).await, Err(OAuthError::Cancelled));
    assert!(!s.e.mcp_auth().signed_in("gh", &s.url));

    s.w.lock().unwrap().answers = vec!["authorization_pending", "authorization_pending"];
    let p = s.e.mcp_sign_in("gh").await.unwrap();
    assert_eq!((p.code.as_deref(), p.url.as_str()), (Some("WXYZ-1234"), format!("{}/type", s.server.base).as_str()));
    p.finish(CancellationToken::new()).await.unwrap();
    s.e.mcp_signed_in("gh").unwrap();
    let st = s.state("gh").await;
    assert_eq!((st.state.as_str(), st.tools.len(), st.signed_in), ("ready", 1, true));
    assert!(s.file().contains("\"read:org\""), "scopes with commas between them");
    {
        let w = s.w.lock().unwrap();
        assert_eq!((get(&w.device, "client_id"), get(&w.device, "scope")), (Some("own"), Some("repo read:org")));
        assert!(w.registered.is_empty(), "Prism's own app is used, not a new registration");
    }

    // A client id in the config goes before Prism's own app.
    let mut mine = cfg(&s.url);
    mine.oauth = Some(McpOAuthConfig { client_id: Some("mine".into()), ..Default::default() });
    s.e.save_mcp_server("mine", None, mine, None).unwrap();
    s.state("mine").await;
    let p = s.e.mcp_sign_in("mine").await.unwrap();
    assert!(p.code.is_none() && p.url.contains("client_id=mine"));
}

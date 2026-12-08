//! Sign in with ChatGPT against a fake OpenAI issuer: registration, PKCE,
//! callback handling, ID-token verification, refresh, sign-out.
//!
//! `fixtures/chatgpt_test_key.der` is a throwaway RSA key (PKCS#1 DER) made for these tests
//! only (the matching public key is `fixtures/chatgpt_test_jwks.json`).

mod fake_http;

use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine as _;
use fake_http::*;
use prism_engine::chatgpt::{AuthError, ChatGptAuth, SignInMode};
use reqwest::Url;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

const KEY: &[u8] = include_bytes!("fixtures/chatgpt_test_key.der");
const JWKS: &str = include_str!("fixtures/chatgpt_test_jwks.json");
const CLIENT: &str = "oaiapp_test123";
const FULL_SCOPE: &str = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke";

#[derive(Default)]
struct Issuer {
    nonce: String,
    challenge: String,
    /// Scope the token endpoint grants.
    scope: String,
    /// Corrupt the ID-token signature.
    bad_sig: bool,
    sub: String,
    /// Current valid refresh token.
    refresh: String,
    access_n: u32,
    revoked: Vec<String>,
}

fn form(body: &str) -> Vec<(String, String)> {
    Url::parse(&format!("http://x/?{body}")).unwrap().query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}
fn get<'a>(f: &'a [(String, String)], k: &str) -> Option<&'a str> {
    f.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
}

fn sign_jwt(claims: &Value, corrupt: bool) -> String {
    let kp = ring::signature::RsaKeyPair::from_der(KEY).expect("test key");
    let h = B64.encode(json!({"alg": "RS256", "kid": "test-1", "typ": "JWT"}).to_string());
    let p = B64.encode(claims.to_string());
    let input = format!("{h}.{p}");
    let mut sig = vec![0u8; kp.public().modulus_len()];
    kp.sign(&ring::signature::RSA_PKCS1_SHA256, &ring::rand::SystemRandom::new(), input.as_bytes(), &mut sig).unwrap();
    if corrupt {
        sig[10] ^= 0xff;
    }
    format!("{input}.{}", B64.encode(sig))
}

async fn issuer() -> (Server, Arc<Mutex<Issuer>>) {
    let st = Arc::new(Mutex::new(Issuer { scope: FULL_SCOPE.into(), sub: "user-1".into(), ..Default::default() }));
    let s2 = st.clone();
    let base = Arc::new(Mutex::new(String::new()));
    let b2 = base.clone();
    let server = serve(move |req| {
        let base = b2.lock().unwrap().clone();
        let mut st = s2.lock().unwrap();
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/.well-known/openid-configuration") => Resp::json(json!({
                "issuer": base, "jwks_uri": format!("{base}/jwks"), "revocation_endpoint": format!("{base}/oauth/revoke")
            })),
            ("GET", "/jwks") => Resp::Json(200, JWKS.into()),
            ("POST", "/oauth/revoke") => {
                let f = form(&req.body);
                st.revoked.push(get(&f, "token").unwrap_or("").to_string());
                Resp::Text(200, String::new())
            }
            ("POST", "/api/accounts/oauth/token") => {
                let f = form(&req.body);
                assert_eq!(get(&f, "resource"), Some("https://api.openai.com/v1"));
                match get(&f, "grant_type") {
                    Some("authorization_code") => {
                        assert_eq!(get(&f, "client_id"), Some(CLIENT), "exchange uses the issued client id");
                        let v = get(&f, "code_verifier").unwrap();
                        let c = B64.encode(ring::digest::digest(&ring::digest::SHA256, v.as_bytes()));
                        if c != st.challenge || get(&f, "code") != Some("good-code") {
                            return Resp::status(400, r#"{"error":"invalid_grant","error_description":"Invalid authorization code"}"#);
                        }
                        let now = chrono::Utc::now().timestamp();
                        let id = sign_jwt(
                            &json!({"iss": base, "aud": CLIENT, "sub": st.sub, "email": "a@example.com", "nonce": st.nonce, "iat": now, "exp": now + 3600}),
                            st.bad_sig,
                        );
                        st.access_n += 1;
                        st.refresh = format!("rt-{}", st.access_n);
                        Resp::json(json!({"access_token": format!("at-{}", st.access_n), "refresh_token": st.refresh, "id_token": id, "token_type": "Bearer", "expires_in": 3600, "scope": st.scope}))
                    }
                    Some("refresh_token") => {
                        if get(&f, "refresh_token") != Some(st.refresh.as_str()) {
                            return Resp::status(400, r#"{"error":"invalid_grant"}"#);
                        }
                        st.access_n += 1;
                        st.refresh = format!("rt-{}", st.access_n);
                        Resp::json(json!({"access_token": format!("at-{}", st.access_n), "refresh_token": st.refresh, "token_type": "Bearer", "expires_in": 3600, "scope": st.scope}))
                    }
                    _ => Resp::status(400, r#"{"error":"unsupported_grant_type"}"#),
                }
            }
            _ => Resp::not_found(),
        }
    })
    .await;
    *base.lock().unwrap() = server.base.trim_end_matches('/').to_string();
    (server, st)
}

fn params(url: &str) -> Vec<(String, String)> {
    Url::parse(url).unwrap().query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}

/// Play the browser: hit the loopback callback with `query`.
async fn callback(redirect: &str, query: &str) -> u16 {
    reqwest::get(format!("{redirect}?{query}")).await.map(|r| r.status().as_u16()).unwrap_or(0)
}

struct Attempt {
    redirect: String,
    state: String,
    p: Vec<(String, String)>,
}

async fn start(auth: &Arc<ChatGptAuth>, st: &Arc<Mutex<Issuer>>, mode: SignInMode) -> (prism_engine::chatgpt::PendingSignIn, Attempt) {
    let pending = auth.start_sign_in(mode).await.unwrap();
    let p = params(&pending.url);
    {
        let mut s = st.lock().unwrap();
        s.nonce = get(&p, "nonce").unwrap().to_string();
        s.challenge = get(&p, "code_challenge").unwrap().to_string();
    }
    let a = Attempt { redirect: get(&p, "redirect_uri").unwrap().to_string(), state: get(&p, "state").unwrap().to_string(), p };
    (pending, a)
}

fn tmp() -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("prism-siwc-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&d).unwrap();
    d.join("auth").join("chatgpt.json")
}

fn edit_store(path: &std::path::Path, f: impl FnOnce(&mut Value)) {
    let mut v: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    f(&mut v);
    std::fs::write(path, serde_json::to_vec(&v).unwrap()).unwrap();
}

#[tokio::test]
async fn full_sign_in_refresh_and_sign_out() {
    let (server, st) = issuer().await;
    let path = tmp();
    let auth = ChatGptAuth::with_issuer(path.clone(), &server.base, vec![0]);
    assert!(!auth.status().signed_in);

    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    // First sign-in registers a client.
    assert_eq!(get(&a.p, "client_id"), Some("dynamic_agent_client"));
    assert_eq!(get(&a.p, "agent_name_hint"), Some("Prism"));
    // Not sent: OpenAI's devkit leaves it off unless the issuer supports it.
    assert!(get(&a.p, "ext_agent_host_id").is_none());
    assert_eq!(get(&a.p, "code_verifier"), None);
    assert_eq!(get(&a.p, "response_type"), Some("code"));
    assert_eq!(get(&a.p, "code_challenge_method"), Some("S256"));
    assert_eq!(get(&a.p, "resource"), Some("https://api.openai.com/v1"));
    assert_eq!(get(&a.p, "scope"), Some("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"));
    assert!(a.redirect.starts_with("http://127.0.0.1:") && a.redirect.ends_with("/auth/callback"), "{}", a.redirect);
    assert!(get(&a.p, "prompt").is_none());

    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    let base = a.redirect.trim_end_matches("/auth/callback").to_string();
    assert_eq!(reqwest::get(format!("{base}/favicon.ico")).await.unwrap().status().as_u16(), 404);
    // A callback with someone else's state is ignored.
    assert_eq!(callback(&a.redirect, "code=good-code&state=forged").await, 400);
    let q = format!("code=good-code&state={}&client_id={CLIENT}&scope=openid", a.state);
    assert_eq!(callback(&a.redirect, &q).await, 200);
    let status = task.await.unwrap().unwrap();
    assert!(status.signed_in && status.plan_enabled && status.show_welcome, "{status:?}");
    assert_eq!(status.email.as_deref(), Some("a@example.com"));

    assert_eq!(auth.access_token().await.unwrap(), "at-1");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    auth.mark_welcomed().unwrap();
    assert!(!auth.status().show_welcome);

    // Near expiry: refreshed once and the rotating refresh token replaced.
    edit_store(&path, |v| v["accounts"][0]["expires_at"] = json!(0));
    let auth = ChatGptAuth::with_issuer(path.clone(), &server.base, vec![0]);
    let (t1, t2) = tokio::join!(auth.access_token(), auth.access_token());
    assert_eq!((t1.unwrap(), t2.unwrap()), ("at-2".to_string(), "at-2".to_string()), "refreshes are serialized");
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["accounts"][0]["refresh_token"], "rt-2");
    assert_eq!(saved["version"], 2);

    // Signing in again reuses the issued client id and the same host id.
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    assert_eq!(get(&a.p, "client_id"), Some(CLIENT));
    assert!(get(&a.p, "agent_name_hint").is_none());
    assert_eq!(get(&a.p, "login_hint"), Some("a@example.com"));
    assert!(get(&a.p, "id_token_hint").is_some());
    assert!(get(&a.p, "ext_agent_host_id").is_none());
    // A callback naming another client is rejected.
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("code=good-code&state={}&client_id=oaiapp_other", a.state)).await;
    assert_eq!(task.await.unwrap().unwrap_err(), AuthError::AccountMismatch);

    // Sign out: the refresh token is revoked and the tokens forgotten.
    assert!(auth.sign_out().await.unwrap());
    assert_eq!(st.lock().unwrap().revoked, vec!["rt-2".to_string()]);
    let s = auth.status();
    assert!(!s.signed_in && s.needs_sign_in, "{s:?}");
    assert_eq!(auth.access_token().await.unwrap_err(), AuthError::SignInAgain);
    let saved = String::from_utf8(std::fs::read(&path).unwrap()).unwrap();
    assert!(!saved.contains("rt-2") && !saved.contains("at-2"));
    assert!(saved.contains(CLIENT), "the registration is kept");
}

#[tokio::test]
async fn failed_code_exchange_keeps_the_registration() {
    let (server, st) = issuer().await;
    let path = tmp();
    let auth = ChatGptAuth::with_issuer(path.clone(), &server.base, vec![0]);
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("code=stale-code&state={}&client_id={CLIENT}", a.state)).await;
    let err = task.await.unwrap().unwrap_err();
    assert!(matches!(&err, AuthError::ExchangeRefused(m) if m.contains("invalid_grant: Invalid authorization code")), "{err:?}");
    assert_eq!(err.code(), "exchange_refused");
    let s = auth.status();
    assert!(!s.signed_in && s.accounts.is_empty(), "{s:?}");

    // The next attempt reauthorizes the issued client instead of registering again.
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    assert_eq!(get(&a.p, "client_id"), Some(CLIENT));
    // OpenAI stops on its own page (another account or workspace) and never
    // calls back: cancelling drops the unfinished registration…
    let cancel = CancellationToken::new();
    let task = tokio::spawn(pending.finish(cancel.clone()));
    cancel.cancel();
    assert_eq!(task.await.unwrap().unwrap_err(), AuthError::Cancelled);
    let (_p, a) = start(&auth, &st, SignInMode::Continue).await;
    assert_eq!(get(&a.p, "client_id"), Some("dynamic_agent_client"), "…so the next attempt registers again");
    drop(_p);

    // Registration kept again after a failed exchange; this time the retry works.
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("code=stale-code&state={}&client_id={CLIENT}", a.state)).await;
    assert_eq!(task.await.unwrap().unwrap_err().code(), "exchange_refused");
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    assert_eq!(get(&a.p, "client_id"), Some(CLIENT));
    assert!(get(&a.p, "agent_name_hint").is_none());
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    // A reauthorization callback may omit client_id.
    callback(&a.redirect, &format!("code=good-code&state={}", a.state)).await;
    let s = task.await.unwrap().unwrap();
    assert!(s.signed_in && s.accounts == vec!["a@example.com".to_string()], "{s:?}");
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(saved["accounts"][0]["subject"], "user-1");
}

#[tokio::test]
async fn unfinished_registrations_from_store_v1_are_dropped() {
    let (server, st) = issuer().await;
    let path = tmp();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let v1 = json!({"version": 1, "ext_agent_host_id": "urn:uuid:00000000-0000-4000-8000-000000000000", "active": null,
        "accounts": [{"client_id": "oaiapp_unfinished", "issuer": server.base, "subject": ""}]});
    std::fs::write(&path, v1.to_string()).unwrap();
    let auth = ChatGptAuth::with_issuer(path.clone(), &server.base, vec![0]);
    let (_pending, a) = start(&auth, &st, SignInMode::Continue).await;
    assert_eq!(get(&a.p, "client_id"), Some("dynamic_agent_client"), "registers again");
    assert_eq!(get(&a.p, "agent_name_hint"), Some("Prism"));
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["accounts"].as_array().unwrap().len(), 0);
    assert_eq!(saved["ext_agent_host_id"], "urn:uuid:00000000-0000-4000-8000-000000000000", "host id kept");
}

#[tokio::test]
async fn declined_and_cancelled() {
    let (server, st) = issuer().await;
    let auth = ChatGptAuth::with_issuer(tmp(), &server.base, vec![0]);
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("error=access_denied&state={}", a.state)).await;
    assert_eq!(task.await.unwrap().unwrap_err(), AuthError::Declined);
    assert!(!auth.status().signed_in);

    let (pending, _a) = start(&auth, &st, SignInMode::Continue).await;
    let cancel = CancellationToken::new();
    let task = tokio::spawn(pending.finish(cancel.clone()));
    cancel.cancel();
    assert_eq!(task.await.unwrap().unwrap_err(), AuthError::Cancelled);
}

#[tokio::test]
async fn forged_id_token_and_missing_registration_are_refused() {
    let (server, st) = issuer().await;
    let auth = ChatGptAuth::with_issuer(tmp(), &server.base, vec![0]);
    st.lock().unwrap().bad_sig = true;
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("code=good-code&state={}&client_id={CLIENT}", a.state)).await;
    assert!(matches!(task.await.unwrap().unwrap_err(), AuthError::IdToken(_)));
    assert!(!auth.status().signed_in);

    // A new registration without an issued client id is incomplete.
    st.lock().unwrap().bad_sig = false;
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("code=good-code&state={}", a.state)).await;
    assert!(matches!(task.await.unwrap().unwrap_err(), AuthError::Failed(_)));
}

#[tokio::test]
async fn plan_scope_not_granted_and_dead_refresh_token() {
    let (server, st) = issuer().await;
    let path = tmp();
    let auth = ChatGptAuth::with_issuer(path.clone(), &server.base, vec![0]);
    st.lock().unwrap().scope = "email offline_access openid profile".into();
    let (pending, a) = start(&auth, &st, SignInMode::Continue).await;
    let task = tokio::spawn(pending.finish(CancellationToken::new()));
    callback(&a.redirect, &format!("code=good-code&state={}&client_id={CLIENT}", a.state)).await;
    let s = task.await.unwrap().unwrap();
    assert!(s.signed_in && !s.plan_enabled && !s.show_welcome, "{s:?}");
    assert_eq!(auth.access_token().await.unwrap_err(), AuthError::PlanNotEnabled);

    // Enabling it later asks for consent again with the saved client id.
    let (_p, a) = start(&auth, &st, SignInMode::Reconsent).await;
    assert_eq!(get(&a.p, "client_id"), Some(CLIENT));
    assert_eq!(get(&a.p, "prompt"), Some("consent"));

    // A refresh token the issuer no longer accepts ends the session.
    edit_store(&path, |v| {
        v["accounts"][0]["scopes"] = json!(["chatgpt.tokens.use.direct"]);
        v["accounts"][0]["expires_at"] = json!(0);
        v["accounts"][0]["refresh_token"] = json!("stale");
    });
    let auth = ChatGptAuth::with_issuer(path.clone(), &server.base, vec![0]);
    assert_eq!(auth.access_token().await.unwrap_err(), AuthError::SignInAgain);
    assert!(auth.status().needs_sign_in);
}

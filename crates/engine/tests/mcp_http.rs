//! MCP over streamable HTTP against a tiny raw HTTP/1.1 server.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use prism_config::McpServerConfig;
use prism_engine::mcp::{HttpTransport, McpClient, McpError, McpManager};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct Req {
    method: String,
    headers: BTreeMap<String, String>,
    body: Value,
}

type Seen = Arc<Mutex<Vec<Req>>>;

/// Serve until the test ends; `reply` builds the raw response for a request.
async fn server(reply: fn(&Req) -> String) -> (String, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let seen: Seen = Arc::default();
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.split("\r\n");
                let method = lines.next().unwrap_or("").split(' ').next().unwrap_or("").to_string();
                let headers: BTreeMap<String, String> = lines
                    .filter_map(|l| l.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                    .collect();
                let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
                while buf.len() < head_end + len {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let body = serde_json::from_slice(&buf[head_end..head_end + len]).unwrap_or(Value::Null);
                let req = Req { method, headers, body };
                log.lock().unwrap().push(req.clone());
                let _ = sock.write_all(reply(&req).as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    (url, seen)
}

fn json_resp(extra: &str, body: Value) -> String {
    let b = body.to_string();
    format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
}
fn sse_resp(msgs: &[Value]) -> String {
    let body: String = msgs.iter().map(|m| format!("event: message\ndata: {m}\n\n")).collect();
    format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}")
}
fn status(code: &str) -> String {
    format!("HTTP/1.1 {code}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
}

/// A well-behaved server: JSON for initialize / calls, SSE for tools/list.
fn good(r: &Req) -> String {
    if r.method == "DELETE" {
        return status("200 OK");
    }
    let id = r.body["id"].clone();
    match r.body["method"].as_str() {
        Some("initialize") => json_resp(
            "Mcp-Session-Id: s-123\r\n",
            json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": "2025-06-18", "capabilities": { "tools": {} }, "serverInfo": { "name": "web-mcp", "version": "0.9" } } }),
        ),
        Some("tools/list") => sse_resp(&[
            json!({ "jsonrpc": "2.0", "method": "notifications/message", "params": { "level": "info", "data": "listing" } }),
            json!({ "jsonrpc": "2.0", "id": "p1", "method": "ping" }),
            json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": [
                { "name": "search", "description": "Search the web", "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } }, "annotations": { "readOnlyHint": true } },
                { "name": "post", "description": "Post a message" },
            ] } }),
        ]),
        Some("tools/call") => json_resp("", json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": format!("called {}", r.body["params"]["name"]) }] } })),
        Some(_) => status("202 Accepted"),           // notifications
        None => status("202 Accepted"),              // our answer to the server's ping
    }
}

fn cfg(url: &str) -> McpServerConfig {
    McpServerConfig { url: Some(url.to_string()), enabled: true, ..Default::default() }
}

#[tokio::test]
async fn handshake_sse_ping_session_and_calls() {
    let (url, seen) = server(good).await;
    let t = Arc::new(HttpTransport::new(&cfg(&url)).unwrap());
    let client = McpClient::connect(t.clone(), &cfg(&url)).await.unwrap();
    assert_eq!(client.server_info().name, "web-mcp");
    let tools = client.list_tools().await.unwrap();
    assert_eq!(tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["search", "post"]);
    assert_eq!(tools[0].read_only, Some(true));
    let out = client.call_tool("search", json!({ "q": "rust" }), None).await.unwrap();
    assert_eq!(out["content"][0]["text"], "called \"search\"");

    // The server's ping (sent inside the SSE stream) was answered.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let reqs = seen.lock().unwrap().clone();
    assert!(reqs.iter().any(|r| r.body["id"] == "p1" && r.body["result"] == json!({})), "{reqs:#?}");

    // Headers: the first request has no session / version; all later ones do.
    let init = &reqs[0];
    assert_eq!(init.body["method"], "initialize");
    assert!(!init.headers.contains_key("mcp-protocol-version") && !init.headers.contains_key("mcp-session-id"));
    assert_eq!(init.headers.get("accept").map(String::as_str), Some("application/json, text/event-stream"));
    for r in &reqs[1..] {
        assert_eq!(r.headers.get("mcp-session-id").map(String::as_str), Some("s-123"), "{r:?}");
        assert_eq!(r.headers.get("mcp-protocol-version").map(String::as_str), Some("2025-06-18"), "{r:?}");
    }
    assert!(reqs.iter().any(|r| r.body["method"] == "notifications/initialized"));

    // Closing ends the session with DELETE.
    client.shutdown().await;
    let reqs = seen.lock().unwrap().clone();
    let del = reqs.iter().find(|r| r.method == "DELETE").expect("DELETE sent");
    assert_eq!(del.headers.get("mcp-session-id").map(String::as_str), Some("s-123"));
}

#[tokio::test]
async fn auth_and_custom_headers_arrive() {
    let (url, seen) = server(good).await;
    let var = "PRISM_TEST_MCP_TOKEN_4F2A";
    std::env::set_var(var, "t0k");
    let mut c = cfg(&url);
    c.bearer_token_env_var = Some(var.into());
    c.http_headers.insert("X-Workspace".into(), "demo".into());
    let t = Arc::new(HttpTransport::new(&c).unwrap());
    McpClient::connect(t, &c).await.unwrap();
    let reqs = seen.lock().unwrap().clone();
    assert!(reqs.iter().all(|r| r.headers.get("authorization").map(String::as_str) == Some("Bearer t0k")));
    assert!(reqs.iter().all(|r| r.headers.get("x-workspace").map(String::as_str) == Some("demo")));

    // Missing variable: refused before any request.
    c.bearer_token_env_var = Some("PRISM_TEST_MCP_NO_SUCH_VAR".into());
    let e = HttpTransport::new(&c).err().unwrap();
    assert!(e.to_string().contains("PRISM_TEST_MCP_NO_SUCH_VAR is not set"), "{e}");
}

#[tokio::test]
async fn errors_say_what_happened() {
    fn unauthorized(_: &Req) -> String {
        status("401 Unauthorized")
    }
    fn broken(_: &Req) -> String {
        "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 13\r\nConnection: close\r\n\r\ndatabase down".to_string()
    }
    fn silent(r: &Req) -> String {
        // An event stream that ends without the answer.
        let _ = r;
        sse_resp(&[json!({ "jsonrpc": "2.0", "method": "notifications/message" })])
    }
    for (reply, want) in [
        (unauthorized as fn(&Req) -> String, "needs authorization"),
        (broken, "HTTP 500 Internal Server Error: database down"),
        (silent, "closed the stream without answering"),
    ] {
        let (url, _) = server(reply).await;
        let t = Arc::new(HttpTransport::new(&cfg(&url)).unwrap());
        let e = McpClient::connect(t, &cfg(&url)).await.err().unwrap();
        assert!(e.to_string().contains(want), "{e} / {want}");
        if want.contains("authorization") {
            assert!(matches!(e, McpError::Unauthorized));
        }
    }
    let refused = HttpTransport::new(&cfg("http://127.0.0.1:9/mcp")).unwrap();
    let e = McpClient::connect(Arc::new(refused), &cfg("http://127.0.0.1:9/mcp")).await.err().unwrap();
    assert!(e.to_string().contains("could not reach"), "{e}");
}

/// The manager runs HTTP servers like stdio ones.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn manager_starts_an_http_server() {
    let (url, _) = server(good).await;
    let m = McpManager::new();
    let mut servers = BTreeMap::new();
    servers.insert("web".to_string(), cfg(&url));
    m.sync(&servers);
    let mut rx = m.subscribe();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let st = loop {
        let st = m.status().remove(0);
        if st.state != "starting" {
            break st;
        }
        assert!(tokio::time::Instant::now() < deadline);
        let _ = tokio::time::timeout(Duration::from_millis(200), rx.changed()).await;
    };
    assert_eq!((st.state.as_str(), st.transport.as_str()), ("ready", "http"), "{st:?}");
    let names: Vec<String> = m.tools().iter().map(|t| t.name().to_string()).collect();
    assert_eq!(names, vec!["mcp__web__search", "mcp__web__post"]);
}

#[derive(Default)]
struct Keys {
    map: Mutex<HashMap<String, String>>,
    off: bool,
}
impl prism_config::KeyStore for Keys {
    fn enabled(&self) -> bool {
        !self.off
    }
    fn get(&self, id: &str) -> prism_config::Result<Option<String>> {
        Ok(self.map.lock().unwrap().get(id).cloned())
    }
    fn set(&self, id: &str, key: &str) -> prism_config::Result<()> {
        self.map.lock().unwrap().insert(id.into(), key.into());
        Ok(())
    }
    fn delete(&self, id: &str) -> prism_config::Result<()> {
        self.map.lock().unwrap().remove(id);
        Ok(())
    }
}

async fn state_of(e: &prism_engine::Engine, name: &str) -> prism_protocol::McpServerStatus {
    let end = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let st = e.mcp_status().into_iter().find(|s| s.name == name).expect("configured");
        if st.state != "starting" {
            return st;
        }
        assert!(tokio::time::Instant::now() < end);
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// A server that wants the token `right`.
fn guarded(r: &Req) -> String {
    match r.headers.get("authorization").map(String::as_str) {
        Some("Bearer right") => good(r),
        _ => status("401 Unauthorized"),
    }
}

/// A token typed in Settings lives in the keyring: the server gets it, the
/// config file never does, and it moves and goes with its server.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typed_token_is_kept_in_the_keyring() {
    let (url, _) = server(guarded).await;
    let home = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let e = prism_engine::Engine::with_home_and_keys(Default::default(), home.path().to_path_buf(), keys.clone());
    let file = || std::fs::read_to_string(home.path().join("config.toml")).unwrap();
    let key = |n: &str| keys.map.lock().unwrap().get(&format!("mcp:{n}")).cloned();

    // None yet: the status says what is missing.
    e.save_mcp_server("web", None, cfg(&url), None).unwrap();
    let st = state_of(&e, "web").await;
    assert_eq!((st.state.as_str(), st.needs_auth), ("failed", true), "{st:?}");

    // A wrong one, then the right one pasted with "Bearer": reconnects each time.
    e.save_mcp_server("web", Some("web"), cfg(&url), Some("wrong")).unwrap();
    assert!(state_of(&e, "web").await.needs_auth);
    e.save_mcp_server("web", Some("web"), cfg(&url), Some(" Bearer right ")).unwrap();
    let st = state_of(&e, "web").await;
    assert_eq!((st.state.as_str(), st.needs_auth), ("ready", false), "{st:?}");
    assert!(file().contains("token_saved = true") && !file().contains("right"), "{}", file());

    // Editing something else keeps it; so does a new name.
    let mut other = cfg(&url);
    other.http_headers.insert("X-Team".into(), "core".into());
    e.save_mcp_server("web", Some("web"), other.clone(), None).unwrap();
    assert_eq!(state_of(&e, "web").await.state, "ready");
    e.save_mcp_server("site", Some("web"), other.clone(), None).unwrap();
    assert_eq!(state_of(&e, "site").await.state, "ready");
    assert_eq!((key("web"), key("site").is_some()), (None, true));

    // What can't be saved stores nothing.
    e.save_mcp_server("bad", None, McpServerConfig::default(), Some("t")).unwrap_err();
    e.save_mcp_server("bad", None, cfg("ftp://x"), Some("t")).unwrap_err();
    e.save_mcp_server("site", None, cfg(&url), Some("t")).unwrap_err();
    assert_eq!((key("bad"), key("site").as_deref()), (None, Some("Bearer right")));

    // Taking the token out, and removing the server, clear the keyring.
    e.save_mcp_server("site", Some("site"), other.clone(), Some("")).unwrap();
    assert!(state_of(&e, "site").await.needs_auth && key("site").is_none());
    e.save_mcp_server("site", Some("site"), other, Some("right")).unwrap();
    e.delete_mcp_server("site").unwrap();
    assert!(e.mcp_status().is_empty() && key("site").is_none());
    e.mcp_shutdown().await;
}

/// With the keyring off the token goes to the config file, like a provider's key.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typed_token_without_a_keyring() {
    let (url, _) = server(guarded).await;
    let home = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys { off: true, ..Default::default() });
    let e = prism_engine::Engine::with_home_and_keys(Default::default(), home.path().to_path_buf(), keys.clone());
    e.save_mcp_server("web", None, cfg(&url), Some("right")).unwrap();
    assert_eq!(state_of(&e, "web").await.state, "ready");
    e.save_mcp_server("site", Some("web"), cfg(&url), None).unwrap();
    assert_eq!(state_of(&e, "site").await.state, "ready");
    assert!(keys.map.lock().unwrap().is_empty());
    let c = prism_config::Config::load_from(&home.path().join("config.toml")).unwrap();
    assert_eq!(c.mcp_servers["site"].bearer_token.as_deref(), Some("right"));
    e.mcp_shutdown().await;
}

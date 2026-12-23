//! Tiny HTTP/1.1 fake server for integration tests (random 127.0.0.1 port).
//!
//! Each request is answered by a routing closure; requests are recorded.
#![allow(dead_code)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
pub struct Req {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl Req {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap_or(serde_json::Value::Null)
    }
}

pub enum Resp {
    Json(u16, String),
    Text(u16, String),
    Sse(String),
    /// JSON with extra headers.
    With(u16, Vec<(&'static str, String)>, String),
    /// Never answer (timeouts).
    Hang,
}

impl Resp {
    pub fn json(v: serde_json::Value) -> Self {
        Resp::Json(200, v.to_string())
    }
    pub fn status(code: u16, body: &str) -> Self {
        Resp::Json(code, body.to_string())
    }
    pub fn not_found() -> Self {
        Resp::Text(404, "404 page not found".into())
    }
}

pub type Router = Arc<dyn Fn(&Req) -> Resp + Send + Sync>;

pub struct Server {
    pub base: String,
    pub port: u16,
    pub log: Arc<Mutex<Vec<Req>>>,
}

impl Server {
    pub fn requests(&self) -> Vec<Req> {
        self.log.lock().unwrap().clone()
    }
    pub fn hits(&self, path: &str) -> usize {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.path == path)
            .count()
    }
}

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        _ => "Status",
    }
}

pub async fn serve(router: impl Fn(&Req) -> Resp + Send + Sync + 'static) -> Server {
    let router: Router = Arc::new(router);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let log2 = log.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let router = router.clone();
            let log = log2.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 16384];
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    let Some(h) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&buf[..h]).to_string();
                    let mut lines = head.lines();
                    let first = lines.next().unwrap_or("");
                    let mut parts = first.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();
                    let headers: Vec<(String, String)> = lines
                        .filter_map(|l| {
                            l.split_once(':')
                                .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
                        })
                        .collect();
                    let len = headers
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, v)| v.parse::<usize>().ok())
                        .unwrap_or(0);
                    if buf.len() < h + 4 + len {
                        continue;
                    }
                    let body = String::from_utf8_lossy(&buf[h + 4..h + 4 + len]).to_string();
                    let req = Req {
                        method,
                        path,
                        headers,
                        body,
                    };
                    log.lock().unwrap().push(req.clone());
                    let mut extra = String::new();
                    let (code, ctype, body) = match router(&req) {
                        Resp::With(c, h, b) => {
                            extra = h.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
                            (c, "application/json", b)
                        }
                        Resp::Json(c, b) => (c, "application/json", b),
                        Resp::Text(c, b) => (c, "text/plain", b),
                        Resp::Sse(b) => (200, "text/event-stream", b),
                        Resp::Hang => {
                            tokio::time::sleep(Duration::from_secs(600)).await;
                            return;
                        }
                    };
                    let resp = format!(
                        "HTTP/1.1 {code} {}\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\nconnection: close\r\n{extra}\r\n{body}",
                        reason(code),
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                    return;
                }
            });
        }
    });
    Server {
        base: format!("http://127.0.0.1:{}", addr.port()),
        port: addr.port(),
        log,
    }
}

/// OpenAI-style SSE for a plain text answer.
pub fn sse_text(text: &str) -> String {
    let chunk = serde_json::json!({"choices": [{"index": 0, "delta": {"content": text}}]});
    let done = serde_json::json!({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 3, "completion_tokens": 1}});
    format!("data: {chunk}\n\ndata: {done}\n\ndata: [DONE]\n\n")
}

/// SSE from raw JSON chunks.
pub fn sse(chunks: &[serde_json::Value]) -> String {
    let mut s = String::new();
    for c in chunks {
        s.push_str(&format!("data: {c}\n\n"));
    }
    s.push_str("data: [DONE]\n\n");
    s
}

/// `/v1/models` body.
pub fn models(ids: &[&str]) -> serde_json::Value {
    serde_json::json!({"object": "list", "data": ids.iter().map(|id| serde_json::json!({"id": id, "object": "model"})).collect::<Vec<_>>()})
}

/// In-memory key store; optionally failing writes.
#[derive(Default)]
pub struct MemKeys {
    pub keys: Mutex<std::collections::HashMap<String, String>>,
    pub fail_writes: std::sync::atomic::AtomicBool,
}

impl prism_config::KeyStore for MemKeys {
    fn enabled(&self) -> bool {
        true
    }
    fn get(&self, id: &str) -> prism_config::Result<Option<String>> {
        Ok(self.keys.lock().unwrap().get(id).cloned())
    }
    fn set(&self, id: &str, key: &str) -> prism_config::Result<()> {
        if self.fail_writes.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(prism_config::ConfigError::Keyring(
                "keychain locked (test)".into(),
            ));
        }
        self.keys
            .lock()
            .unwrap()
            .insert(id.to_string(), key.to_string());
        Ok(())
    }
    fn delete(&self, id: &str) -> prism_config::Result<()> {
        if self.fail_writes.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(prism_config::ConfigError::Keyring(
                "keychain locked (test)".into(),
            ));
        }
        self.keys.lock().unwrap().remove(id);
        Ok(())
    }
}

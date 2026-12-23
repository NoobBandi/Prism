//! What browser sign-ins share (ChatGPT, MCP servers): the loopback listener
//! the browser returns to, PKCE, and the owner-only credential files.

use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine as _;
use reqwest::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

/// The query of the browser's answer.
pub(crate) type Params = Vec<(String, String)>;

pub(crate) fn param<'a>(p: &'a [(String, String)], key: &str) -> Option<&'a str> {
    p.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

/// Listen on 127.0.0.1 on the first free one of `ports` (0: any).
pub(crate) async fn bind(ports: &[u16]) -> Result<(TcpListener, u16), String> {
    let mut last = String::new();
    for p in ports {
        match TcpListener::bind(("127.0.0.1", *p)).await {
            Ok(l) => {
                let port = l.local_addr().map_err(|e| e.to_string())?.port();
                return Ok((l, port));
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(format!("could not open a local port for sign-in: {last}"))
}

/// Serve the loopback until a request to `path` carries our `state`. Other
/// requests (favicon, stray tabs) get a 404. `accept` says whether the answer
/// is a completed sign-in, for the page the browser shows.
pub(crate) async fn wait_callback(listener: &TcpListener, path: &str, state: &str, accept: impl Fn(&Params) -> bool) -> Result<Params, String> {
    let (tx, mut rx) = mpsc::channel::<(TcpStream, String)>(8);
    loop {
        tokio::select! {
            conn = listener.accept() => {
                let (mut sock, _) = conn.map_err(|e| e.to_string())?;
                // Browsers open connections ahead of time and leave them idle:
                // one must not hold up the next.
                let tx = tx.clone();
                tokio::spawn(async move {
                    if let Some(target) = read_target(&mut sock).await {
                        let _ = tx.send((sock, target)).await;
                    }
                });
            }
            Some((mut sock, target)) = rx.recv() => {
                let url = Url::parse(&format!("http://127.0.0.1{target}")).ok();
                let Some(url) = url.filter(|u| u.path() == path) else {
                    let _ = respond(&mut sock, 404, "Not found", "").await;
                    continue;
                };
                let params: Params = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
                if param(&params, "state") != Some(state) {
                    // A stale or forged callback: keep waiting for the real one.
                    let _ = respond(&mut sock, 400, "Prism", PAGE_MISMATCH).await;
                    continue;
                }
                let _ = respond(&mut sock, 200, "Prism", if accept(&params) { PAGE_DONE } else { PAGE_DENIED }).await;
                return Ok(params);
            }
        }
    }
}

/// The path and query of a GET request ("" for anything else).
async fn read_target(sock: &mut TcpStream) -> Option<String> {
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
    if !matches!(read, Ok(Ok(()))) || buf.is_empty() {
        return None;
    }
    let head = String::from_utf8_lossy(&buf);
    let mut it = head.lines().next()?.split_whitespace();
    Some((it.next() == Some("GET")).then(|| it.next()).flatten().unwrap_or("").to_string())
}

const PAGE_DONE: &str = "Signed in. You can close this tab and return to Prism.<br>已登入，可以關閉這個分頁並回到 Prism。";
const PAGE_DENIED: &str = "Sign-in was not completed. You can close this tab.<br>登入未完成，可以關閉這個分頁。";
const PAGE_MISMATCH: &str = "This sign-in link is out of date. Start again from Prism.<br>這個登入連結已失效，請從 Prism 重新開始。";

async fn respond(sock: &mut TcpStream, status: u16, title: &str, text: &str) -> std::io::Result<()> {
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

pub(crate) fn random_token() -> String {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 32];
    ring::rand::SystemRandom::new().fill(&mut b).expect("system random");
    B64.encode(b)
}

/// The S256 code challenge of a PKCE verifier.
pub(crate) fn challenge(verifier: &str) -> String {
    B64.encode(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()))
}

/// Write `bytes` to `path` atomically, readable by the owner only.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let tmp = dir.join(format!(".{}.{}.tmp", path.file_name().and_then(|n| n.to_str()).unwrap_or("auth"), std::process::id()));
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
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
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
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("auth").join("x.json");
        write_private(&p, b"{}").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
    }

    /// Chrome opens a spare connection it may never use.
    #[tokio::test]
    async fn an_idle_connection_does_not_hold_up_the_answer() {
        let (l, port) = bind(&[0]).await.unwrap();
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let wait = tokio::spawn(async move { wait_callback(&l, "/cb", "s1", |p| param(p, "code").is_some()).await });
        let get = |q: &str| reqwest::get(format!("http://127.0.0.1:{port}{q}"));
        let t = std::time::Instant::now();
        assert_eq!(get("/favicon.ico").await.unwrap().status(), 404);
        assert_eq!(get("/cb?state=other&code=x").await.unwrap().status(), 400);
        assert!(get("/cb?state=s1&code=ok").await.unwrap().text().await.unwrap().contains("Signed in"));
        assert_eq!(param(&wait.await.unwrap().unwrap(), "code"), Some("ok"));
        assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    }
}

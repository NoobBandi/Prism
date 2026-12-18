//! The askpass bridge: every question ssh asks (trust a host key, a key
//! passphrase, a password, a one-time code) becomes a Prism dialog.
//!
//! 1. The engine listens on `127.0.0.1:<random port>` with a random token.
//! 2. ssh runs with `SSH_ASKPASS=<Prism's own executable>` and
//!    `SSH_ASKPASS_REQUIRE=force`; the env tells the helper where Prism
//!    listens, the token and the host.
//! 3. The helper ([`helper_if_requested`], called first thing in `main`)
//!    sends `{token, host, prompt}`, prints the answer for ssh and exits 0,
//!    or exits 1 when the user cancelled.
//!
//! The answer goes straight from the dialog to ssh: never into an event, a
//! log, a thread or a model message.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use prism_protocol::SshPromptKind;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

/// Env vars of the helper.
pub const ENV_ADDR: &str = "PRISM_ASKPASS_ADDR";
pub const ENV_TOKEN: &str = "PRISM_ASKPASS_TOKEN";
pub const ENV_HOST: &str = "PRISM_ASKPASS_HOST";
/// How long a prompt waits for the user.
pub const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Serialize, Deserialize)]
struct Request {
    token: String,
    host: String,
    prompt: String,
}

#[derive(Serialize, Deserialize, Default)]
struct Reply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    answer: Option<String>,
}

/// What a prompt asks, from ssh's own text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
    pub kind: SshPromptKind,
    pub fingerprint: Option<String>,
    pub key_type: Option<String>,
    pub key_path: Option<String>,
}

fn regex(re: &'static OnceLock<regex::Regex>, pat: &str) -> &'static regex::Regex {
    re.get_or_init(|| regex::Regex::new(pat).expect("valid regex"))
}

/// Parse an OpenSSH prompt (8.x – 10.x wording).
pub fn parse_prompt(text: &str) -> Parsed {
    static FP: OnceLock<regex::Regex> = OnceLock::new();
    static KT: OnceLock<regex::Regex> = OnceLock::new();
    static KP: OnceLock<regex::Regex> = OnceLock::new();
    let lower = text.to_lowercase();
    let mut p = Parsed { kind: SshPromptKind::Other, fingerprint: None, key_type: None, key_path: None };
    if lower.contains("authenticity of host") || lower.contains("continue connecting") {
        p.kind = SshPromptKind::HostKey;
        p.fingerprint = regex(&FP, r"(SHA256:[A-Za-z0-9+/=]+|MD5(?::[0-9a-f]{2}){16})").find(text).map(|m| m.as_str().to_string());
        p.key_type = regex(&KT, r"(?m)\b([A-Z0-9-]+) key fingerprint is").captures(text).map(|c| c[1].to_string());
    } else if lower.contains("passphrase") {
        p.kind = SshPromptKind::Passphrase;
        p.key_path = regex(&KP, r#"passphrase for (?:key )?'?([^':]+?)'?:"#).captures(text).map(|c| c[1].trim().to_string());
    } else if lower.contains("password") {
        p.kind = SshPromptKind::Password;
    } else if ["verification code", "one-time", "otp", "token", "passcode", "duo", "code:", "two-factor", "2fa"].iter().any(|k| lower.contains(k)) {
        p.kind = SshPromptKind::Otp;
    }
    p
}

/// Answers one prompt: `(host id, prompt text) → answer` (`None` = cancel).
pub type Handler = Arc<dyn Fn(String, String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

/// The loopback listener helpers talk to.
pub struct Server {
    pub addr: std::net::SocketAddr,
    pub token: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// 32 random bytes as hex.
fn random_token() -> String {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 32];
    ring::rand::SystemRandom::new().fill(&mut b).expect("system randomness");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Compare without leaking where they differ.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Server {
    /// Start listening (inside the tokio runtime).
    pub async fn start(handler: Handler) -> std::io::Result<Server> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let token = random_token();
        let tok = token.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, peer)) = listener.accept().await else { continue };
                if !peer.ip().is_loopback() {
                    continue;
                }
                let handler = handler.clone();
                let tok = tok.clone();
                tokio::spawn(async move {
                    let (rd, mut wr) = stream.into_split();
                    let mut line = String::new();
                    let mut rd = BufReader::new(rd.take(64 * 1024));
                    if tokio::time::timeout(Duration::from_secs(10), rd.read_line(&mut line)).await.is_err() {
                        return;
                    }
                    let Ok(req) = serde_json::from_str::<Request>(line.trim()) else { return };
                    if !same(&req.token, &tok) {
                        return;
                    }
                    let answer = handler(req.host, req.prompt).await;
                    let mut out = serde_json::to_vec(&Reply { answer }).unwrap_or_default();
                    out.push(b'\n');
                    let _ = wr.write_all(&out).await;
                    let _ = wr.shutdown().await;
                });
            }
        });
        Ok(Server { addr, token, task })
    }

    /// The environment ssh needs to use the helper for `host`.
    pub fn env(&self, program: &std::path::Path, host: &str) -> Vec<(String, String)> {
        vec![
            ("SSH_ASKPASS".into(), program.display().to_string()),
            ("SSH_ASKPASS_REQUIRE".into(), "force".into()),
            // Some OpenSSH builds only use askpass when a display is set.
            ("DISPLAY".into(), std::env::var("DISPLAY").unwrap_or_else(|_| ":0".into())),
            (ENV_ADDR.into(), self.addr.to_string()),
            (ENV_TOKEN.into(), self.token.clone()),
            (ENV_HOST.into(), host.into()),
        ]
    }
}

/// Ask Prism at `addr` (the helper side; blocking). `Ok(None)`: cancelled.
pub fn ask(addr: &str, token: &str, host: &str, prompt: &str) -> std::io::Result<Option<String>> {
    use std::io::{BufRead, Write};
    let mut s = std::net::TcpStream::connect(addr)?;
    s.set_read_timeout(Some(PROMPT_TIMEOUT + Duration::from_secs(30)))?;
    let mut req = serde_json::to_vec(&Request { token: token.into(), host: host.into(), prompt: prompt.into() })?;
    req.push(b'\n');
    s.write_all(&req)?;
    let mut line = String::new();
    std::io::BufReader::new(s).read_line(&mut line)?;
    let reply: Reply = serde_json::from_str(line.trim()).unwrap_or_default();
    Ok(reply.answer)
}

/// Askpass helper mode: when this process was started by ssh as
/// `SSH_ASKPASS`, ask the running Prism and return the exit code (0 with
/// the answer on stdout, 1 when cancelled). `None`: a normal start.
///
/// Call it first thing in `main`, before any UI starts.
pub fn helper_if_requested() -> Option<i32> {
    let addr = std::env::var(ENV_ADDR).ok().filter(|a| !a.is_empty())?;
    let token = std::env::var(ENV_TOKEN).unwrap_or_default();
    let host = std::env::var(ENV_HOST).unwrap_or_default();
    let prompt = std::env::args().nth(1).unwrap_or_default();
    match ask(&addr, &token, &host, &prompt) {
        Ok(Some(answer)) => {
            use std::io::Write;
            let mut out = std::io::stdout();
            let _ = writeln!(out, "{answer}");
            let _ = out.flush();
            Some(0)
        }
        _ => Some(1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openssh_prompts_parse() {
        let hk = "The authenticity of host 'web.example.com (203.0.113.10)' can't be established.\nED25519 key fingerprint is SHA256:p2ZJ5X9cNIGHpCxw0GUu6Ggp4o3CEVv9y/9Zcv1qt3Y.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ";
        let p = parse_prompt(hk);
        assert_eq!(p.kind, SshPromptKind::HostKey);
        assert_eq!(p.fingerprint.as_deref(), Some("SHA256:p2ZJ5X9cNIGHpCxw0GUu6Ggp4o3CEVv9y/9Zcv1qt3Y"));
        assert_eq!(p.key_type.as_deref(), Some("ED25519"));
        // OpenSSH 8.x wording.
        let old = "The authenticity of host '[10.0.0.5]:2222 ([10.0.0.5]:2222)' can't be established.\nECDSA key fingerprint is SHA256:abcDEF123+/=.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?";
        assert_eq!(parse_prompt(old).key_type.as_deref(), Some("ECDSA"));
        let pp = parse_prompt("Enter passphrase for key '/Users/me/.ssh/id_ed25519': ");
        assert_eq!((pp.kind, pp.key_path.as_deref()), (SshPromptKind::Passphrase, Some("/Users/me/.ssh/id_ed25519")));
        let pp2 = parse_prompt("Enter passphrase for /Users/me/.ssh/id_rsa: ");
        assert_eq!(pp2.key_path.as_deref(), Some("/Users/me/.ssh/id_rsa"));
        assert_eq!(parse_prompt("deploy@web.example.com's password: ").kind, SshPromptKind::Password);
        assert_eq!(parse_prompt("(deploy@web) Password: ").kind, SshPromptKind::Password);
        assert_eq!(parse_prompt("Verification code: ").kind, SshPromptKind::Otp);
        assert_eq!(parse_prompt("Duo two-factor login for deploy\nPasscode or option (1-3): ").kind, SshPromptKind::Otp);
        assert_eq!(parse_prompt("Something else? ").kind, SshPromptKind::Other);
    }

    #[tokio::test]
    async fn loopback_round_trip_and_token_check() {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let handler: Handler = Arc::new(move |host, prompt| {
            s2.lock().unwrap().push((host.clone(), prompt.clone()));
            Box::pin(async move { if prompt.contains("password") { Some("hunter2".to_string()) } else { None } })
        });
        let server = Server::start(handler).await.unwrap();
        let addr = server.addr.to_string();
        let token = server.token.clone();
        assert_eq!(token.len(), 64);
        let (a, t) = (addr.clone(), token.clone());
        let got = tokio::task::spawn_blocking(move || ask(&a, &t, "web", "deploy@web's password: ")).await.unwrap().unwrap();
        assert_eq!(got.as_deref(), Some("hunter2"));
        let (a, t) = (addr.clone(), token.clone());
        let cancel = tokio::task::spawn_blocking(move || ask(&a, &t, "web", "Are you sure (yes/no)?")).await.unwrap().unwrap();
        assert_eq!(cancel, None);
        // A wrong token gets nothing, and the handler never hears of it.
        let a = addr.clone();
        let bad = tokio::task::spawn_blocking(move || ask(&a, "0000", "web", "password")).await.unwrap();
        assert!(matches!(bad, Ok(None) | Err(_)));
        assert_eq!(seen.lock().unwrap().len(), 2);
        let env = server.env(std::path::Path::new("/Applications/Prism.app/Contents/MacOS/prism-app"), "web");
        assert!(env.contains(&("SSH_ASKPASS_REQUIRE".into(), "force".into())));
        assert!(env.iter().any(|(k, v)| k == ENV_HOST && v == "web"));
    }
}

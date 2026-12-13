//! stdio transport: the server is a child process; one JSON-RPC message per
//! line on its stdin / stdout. stderr is kept (last lines) for error messages.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use prism_config::McpServerConfig;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;

use super::client::{classify, id_key, response_result, server_reply, Incoming, Transport};
use super::{McpError, SHUTDOWN_GRACE, STDERR_TAIL_LINES};

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;

pub struct StdioTransport {
    stdin: Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    pending: Pending,
    stderr: Arc<Mutex<VecDeque<String>>>,
    child: Mutex<Option<Child>>,
    pid: Option<u32>,
    /// stdout reached EOF: the server is gone.
    closed: Arc<AtomicBool>,
}

/// Removes a pending request when its future is dropped (timeout, cancel).
struct PendingGuard<'a> {
    pending: &'a Pending,
    key: String,
}
impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.key);
    }
}

impl StdioTransport {
    /// Start `cfg.command` with `cfg.args`. A bare command name is looked up
    /// on the user's login-shell PATH as well, since an app started from the
    /// Dock gets a minimal PATH without `npx`, `uvx`, Homebrew and so on.
    pub async fn spawn(cfg: &McpServerConfig) -> Result<Arc<Self>, McpError> {
        let command = cfg
            .command
            .clone()
            .ok_or_else(|| McpError::Failed("no command configured".into()))?;
        let path = match cfg.env.get("PATH") {
            Some(p) => p.clone(),
            None => tokio::task::spawn_blocking(search_path).await.unwrap_or_default(),
        };
        let program = resolve_program(&command, &path).ok_or_else(|| {
            McpError::Failed(format!("command not found: {command} (searched PATH: {path})"))
        })?;
        let mut cmd = Command::new(&program);
        cmd.args(&cfg.args)
            .env("PATH", &path)
            .envs(&cfg.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = &cfg.cwd {
            let dir = expand_home(dir);
            if !dir.is_dir() {
                return Err(McpError::Failed(format!("folder does not exist: {}", dir.display())));
            }
            cmd.current_dir(dir);
        }
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd
            .spawn()
            .map_err(|e| McpError::Failed(format!("could not start {command}: {e}")))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr_pipe = child.stderr.take().expect("piped stderr");
        let me = Arc::new(Self {
            stdin: Arc::new(tokio::sync::Mutex::new(stdin)),
            pending: Arc::default(),
            stderr: Arc::default(),
            pid: child.id(),
            child: Mutex::new(Some(child)),
            closed: Arc::default(),
        });

        // stderr → ring buffer.
        let ring = me.stderr.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr_pipe).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "mcp", "stderr: {line}");
                let mut r = ring.lock().unwrap();
                if r.len() == STDERR_TAIL_LINES {
                    r.pop_front();
                }
                r.push_back(line);
            }
        });

        // stdout → responses / server requests / notifications.
        let (pending, stdin, closed) = (me.pending.clone(), me.stdin.clone(), me.closed.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(line) else {
                    // Some servers print banners or logs on stdout; skip them.
                    tracing::debug!(target: "mcp", "non-JSON stdout line: {line}");
                    continue;
                };
                match classify(&msg) {
                    Incoming::Response(m) => {
                        let key = m.get("id").map(id_key).unwrap_or_default();
                        if let Some(tx) = pending.lock().unwrap().remove(&key) {
                            let _ = tx.send(m);
                        }
                    }
                    Incoming::Request(r) => {
                        if let Some(reply) = server_reply(&r) {
                            let _ = write_line(&stdin, &reply).await;
                        }
                    }
                    Incoming::Notification(n) => {
                        tracing::trace!(target: "mcp", "notification: {n}");
                    }
                }
            }
            closed.store(true, Ordering::SeqCst);
            // Waiting requests fail at once instead of timing out.
            pending.lock().unwrap().clear();
        });
        Ok(me)
    }

    fn exited(&self) -> McpError {
        McpError::Failed("the server process exited".into())
    }
}

async fn write_line(stdin: &tokio::sync::Mutex<Option<ChildStdin>>, msg: &Value) -> Result<(), McpError> {
    let mut line = serde_json::to_string(msg).map_err(|e| McpError::Failed(e.to_string()))?;
    line.push('\n');
    let mut guard = stdin.lock().await;
    let w = guard.as_mut().ok_or_else(|| McpError::Failed("the server's input is closed".into()))?;
    w.write_all(line.as_bytes()).await.map_err(write_error)?;
    w.flush().await.map_err(write_error)
}

/// A failed write to the server. A broken pipe means the process closed its
/// input — it exited (a server that crashes at start often does so before
/// the first message is written): say that, not "Broken pipe".
fn write_error(e: std::io::Error) -> McpError {
    if e.kind() == std::io::ErrorKind::BrokenPipe {
        McpError::Failed("the server process exited".into())
    } else {
        McpError::Failed(format!("could not write to the server: {e}"))
    }
}

#[async_trait]
impl Transport for StdioTransport {
    async fn request(&self, id: i64, msg: &Value) -> Result<Value, McpError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(self.exited());
        }
        let key = id_key(&json!(id));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(key.clone(), tx);
        let _guard = PendingGuard { pending: &self.pending, key };
        write_line(&self.stdin, msg).await?;
        match rx.await {
            Ok(resp) => response_result(&resp),
            Err(_) => Err(self.exited()),
        }
    }

    async fn notify(&self, msg: &Value) -> Result<(), McpError> {
        write_line(&self.stdin, msg).await
    }

    async fn shutdown(&self) {
        // Closing stdin asks the server to exit; then wait, then kill the group.
        self.stdin.lock().await.take();
        let child = self.child.lock().unwrap().take();
        if let Some(mut child) = child {
            if tokio::time::timeout(SHUTDOWN_GRACE, child.wait()).await.is_err() {
                kill_group(self.pid);
                let _ = child.kill().await;
            }
            // Grandchildren (npx → node) may outlive the leader.
            kill_group(self.pid);
        }
    }

    fn stderr_tail(&self) -> Vec<String> {
        self.stderr.lock().unwrap().iter().cloned().collect()
    }
}

impl Drop for StdioTransport {
    fn drop(&mut self) {
        kill_group(self.pid);
    }
}

#[cfg(unix)]
fn kill_group(pid: Option<u32>) {
    if let Some(pid) = pid {
        // Negative pid: the whole process group (the child is its leader).
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}
#[cfg(not(unix))]
fn kill_group(_pid: Option<u32>) {}

fn expand_home(p: &str) -> PathBuf {
    match (p.strip_prefix("~/"), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest),
        _ => PathBuf::from(p),
    }
}

/// `command` as given when it contains a path separator, else the first
/// executable of that name on `path`.
fn resolve_program(command: &str, path: &str) -> Option<PathBuf> {
    if command.contains('/') || command.contains('\\') {
        let p = expand_home(command);
        return p.exists().then_some(p);
    }
    // Windows: `npx` is `npx.cmd`, and spawning does not add extensions.
    let exts: Vec<String> = if cfg!(windows) && Path::new(command).extension().is_none() {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';')
            .filter(|e| !e.is_empty())
            .map(|e| e.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(path)
        .flat_map(|dir| exts.iter().map(move |e| dir.join(format!("{command}{e}"))))
        .find(|p| is_executable(p))
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        p.metadata().map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// Prism's PATH followed by the login shell's PATH and the usual install
/// folders (computed once).
pub fn search_path() -> String {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let mut dirs: Vec<PathBuf> = Vec::new();
        let mut add = |list: &str| {
            for d in std::env::split_paths(list) {
                if !d.as_os_str().is_empty() && !dirs.contains(&d) {
                    dirs.push(d);
                }
            }
        };
        if let Ok(p) = std::env::var("PATH") {
            add(&p);
        }
        #[cfg(unix)]
        {
            if let Some(p) = login_shell_path() {
                add(&p);
            }
            let home = dirs::home_dir().unwrap_or_default();
            let extra = [
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
                home.join(".local/bin"),
                home.join(".cargo/bin"),
                home.join(".bun/bin"),
                home.join(".volta/bin"),
            ];
            add(&std::env::join_paths(extra).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default());
        }
        std::env::join_paths(dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
    })
    .clone()
}

/// PATH as the user's interactive login shell sets it (nvm, Homebrew, …).
#[cfg(unix)]
fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").ok().filter(|s| Path::new(s).exists())?;
    let mut child = std::process::Command::new(shell)
        .args(["-ilc", "printf '\\n__PRISM_PATH__%s\\n' \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // A broken shell profile must not hang server start-up.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    out.lines().find_map(|l| l.strip_prefix("__PRISM_PATH__")).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_broken_pipe_says_the_server_exited() {
        let e = write_error(std::io::Error::from(std::io::ErrorKind::BrokenPipe));
        assert_eq!(e.to_string(), McpError::Failed("the server process exited".into()).to_string());
        let other = write_error(std::io::Error::other("disk on fire"));
        assert!(other.to_string().contains("could not write to the server: disk on fire"));
    }
}

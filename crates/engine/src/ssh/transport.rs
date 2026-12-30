//! How Prism reaches a host: the [`Transport`] trait, and its implementation
//! with the system `ssh` ([`OpenSsh`]).
//!
//! On macOS and Linux Prism keeps one ControlMaster process per host: it
//! owns the child, so it knows when it dies and it dies with Prism. Every
//! command runs as its own `ssh` over that master in `BatchMode`, so only
//! connecting can ask anything. Windows' OpenSSH has no ControlMaster:
//! each command opens its own connection there.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use prism_protocol::{SshErrorCode, SshErrorInfo};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use super::argv::{self, Comfort, ResolvedHost};
use super::classify::classify;
use super::remote::{Opening, PidFilter, RemoteOp};

/// Which of a command's streams a chunk came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stream {
    Out,
    Err,
}

/// Receives a command's output as it arrives.
pub type Sink = Arc<dyn Fn(Stream, &[u8]) + Send + Sync>;

/// Asks the user something ssh wants to know (`None` = cancelled).
pub type Asker = Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

/// What a connection needs to ask the user.
#[derive(Clone)]
pub struct ConnectCtx {
    /// Environment for the ssh process (the askpass helper and how it reaches Prism).
    pub env: Vec<(String, String)>,
    /// Ask directly (transports without a helper process: the fake one).
    pub ask: Asker,
}

/// One command started on a host.
pub struct ExecRequest {
    pub op: RemoteOp,
    pub stdin: Option<Vec<u8>>,
}

/// A running remote command.
pub struct ExecHandle {
    /// Its pid on the host, once the wrapper has reported it.
    pub remote_pid: Arc<OnceLock<u32>>,
    /// Its exit code, or the transport failure.
    pub exit: Pin<Box<dyn Future<Output = Result<i32, SshErrorInfo>> + Send>>,
    /// Stop the local side (the remote side needs a `Kill` op).
    pub abort: Box<dyn FnOnce() + Send>,
}

/// Called when an open connection goes away by itself.
pub type LostHook = Arc<dyn Fn(&str, Option<SshErrorInfo>) + Send + Sync>;

#[async_trait]
pub trait Transport: Send + Sync {
    /// Make sure a usable connection exists (may ask through `ctx`).
    async fn connect(&self, host: &ResolvedHost, ctx: &ConnectCtx) -> Result<(), SshErrorInfo>;
    /// Start a command (call [`Transport::connect`] first).
    async fn exec(&self, host: &ResolvedHost, req: ExecRequest, sink: Sink) -> Result<ExecHandle, SshErrorInfo>;
    async fn disconnect(&self, host_id: &str);
    fn connected(&self, host_id: &str) -> bool;
    /// The settings ssh would use (`ssh -G`; no connection is made).
    async fn effective(&self, host: &ResolvedHost) -> Result<BTreeMap<String, String>, SshErrorInfo>;
    /// Hear about connections that went away by themselves.
    fn set_lost_hook(&self, hook: LostHook);
}

/// Output and exit code of a finished command.
#[derive(Debug, Clone, Default)]
pub struct ExecResult {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

/// Run a command to its end, collecting stdout and stderr apart.
pub async fn collect(t: &dyn Transport, host: &ResolvedHost, req: ExecRequest, timeout: Duration) -> Result<ExecResult, SshErrorInfo> {
    let out = Arc::new(Mutex::new((Vec::new(), Vec::new())));
    let o = out.clone();
    let sink: Sink = Arc::new(move |s, b| {
        let mut g = o.lock().unwrap();
        if s == Stream::Out {
            g.0.extend_from_slice(b);
        } else if g.1.len() < 64 * 1024 {
            g.1.extend_from_slice(b);
        }
    });
    let h = t.exec(host, req, sink).await?;
    let ExecHandle { exit, abort, .. } = h;
    let code = match tokio::time::timeout(timeout, exit).await {
        Ok(r) => r?,
        Err(_) => {
            abort();
            return Err(SshErrorInfo::new(SshErrorCode::Timeout, format!("The host didn't finish within {}s.", timeout.as_secs())));
        }
    };
    let (stdout, stderr) = std::mem::take(&mut *out.lock().unwrap());
    Ok(ExecResult { code, stdout, stderr: String::from_utf8_lossy(&stderr).into_owned() })
}

// ── OpenSSH ─────────────────────────────────────────────────────────────────

struct Master {
    alive: Arc<AtomicBool>,
    cm: PathBuf,
    comfort: Comfort,
    kill: Option<tokio::sync::oneshot::Sender<()>>,
    host: ResolvedHost,
}

/// The environment and comfort options of a host without a master (Windows).
type HostEnv = (Vec<(String, String)>, Comfort);

/// The system `ssh`.
pub struct OpenSsh {
    program: PathBuf,
    cm_dir: PathBuf,
    /// The Prism home, part of every socket name.
    scope: String,
    /// ControlMaster available (not on Windows).
    multiplex: bool,
    /// `-F` file for `ssh -G` (tests); `None`: the user's config.
    config: Option<PathBuf>,
    masters: Mutex<HashMap<String, Master>>,
    /// Windows: the askpass env per host, for every command's own connection.
    env: Mutex<HashMap<String, HostEnv>>,
    lost: Mutex<Option<LostHook>>,
}

/// The `ssh` program: `[ssh] ssh_path`, else `ssh` on PATH (the login
/// shell's PATH too, for apps started from the Dock), else the usual places.
pub fn find_ssh(configured: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = configured.filter(|p| !p.is_empty()) {
        let p = PathBuf::from(p);
        return p.exists().then_some(p);
    }
    let exe = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    let path = crate::mcp::stdio::search_path();
    let sep = if cfg!(windows) { ';' } else { ':' };
    for dir in path.split(sep).filter(|d| !d.is_empty()) {
        let p = Path::new(dir).join(exe);
        if p.is_file() {
            return Some(p);
        }
    }
    let usual: &[&str] = if cfg!(windows) { &[r"C:\Windows\System32\OpenSSH\ssh.exe"] } else { &["/usr/bin/ssh", "/usr/local/bin/ssh", "/opt/homebrew/bin/ssh"] };
    usual.iter().map(PathBuf::from).find(|p| p.is_file())
}

fn not_found() -> SshErrorInfo {
    SshErrorInfo::new(
        SshErrorCode::SshNotFound,
        if cfg!(windows) {
            "No ssh program was found. Turn on Windows' optional feature \"OpenSSH Client\" (Settings › System › Optional features)."
        } else if cfg!(target_os = "macos") {
            "No ssh program was found (macOS normally has /usr/bin/ssh)."
        } else {
            "No ssh program was found. Install the openssh-client package."
        },
    )
}

/// The last 8 KB of what came on stderr.
fn keep_tail(tail: &Mutex<Vec<u8>>, b: &[u8]) {
    let mut t = tail.lock().unwrap();
    t.extend_from_slice(b);
    let cut = t.len().saturating_sub(8192);
    t.drain(..cut);
}

async fn pump<R: AsyncRead + Unpin>(mut r: R, f: impl Fn(&[u8])) {
    let mut chunk = [0u8; 8192];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => f(&chunk[..n]),
        }
    }
}

impl OpenSsh {
    /// `home`: `$PRISM_HOME` (sockets go to `home/ssh/cm` when the path is short enough).
    pub fn new(program: PathBuf, home: &Path, config: Option<PathBuf>) -> Self {
        #[cfg(unix)]
        let uid = unsafe { libc::getuid() };
        #[cfg(not(unix))]
        let uid = 0u32;
        let tmp = std::env::var_os("TMPDIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        OpenSsh {
            program,
            cm_dir: argv::socket_dir(home, &tmp, uid),
            scope: home.display().to_string(),
            multiplex: !cfg!(windows),
            config,
            masters: Mutex::new(HashMap::new()),
            env: Mutex::new(HashMap::new()),
            lost: Mutex::new(None),
        }
    }

    fn command(&self, args: &[String]) -> tokio::process::Command {
        let mut c = tokio::process::Command::new(&self.program);
        if let Some(f) = &self.config {
            c.arg("-F").arg(f);
        }
        c.args(args).kill_on_drop(true);
        #[cfg(windows)]
        {
            // No console window for each command.
            c.creation_flags(0x0800_0000);
        }
        c
    }

    async fn run_quiet(&self, args: &[String], timeout: Duration) -> Option<std::process::Output> {
        let mut c = self.command(args);
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        tokio::time::timeout(timeout, c.output()).await.ok()?.ok()
    }

    fn socket(&self, host_id: &str) -> PathBuf {
        self.cm_dir.join(argv::socket_name(&self.scope, host_id))
    }

    async fn comfort(&self, host: &ResolvedHost) -> Comfort {
        match self.effective(host).await {
            Ok(eff) => Comfort::from_effective(&eff),
            Err(_) => Comfort { connect_timeout: true, server_alive: true },
        }
    }

    async fn check(&self, host: &ResolvedHost, cm: &Path) -> bool {
        self.run_quiet(&argv::control_cmd(host, cm, "check"), Duration::from_secs(5)).await.is_some_and(|o| o.status.success())
    }

    fn ensure_dir(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.cm_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.cm_dir, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    async fn connect_master(&self, host: &ResolvedHost, ctx: &ConnectCtx) -> Result<(), SshErrorInfo> {
        let cm = self.socket(&host.id);
        // An old master (or a stale socket) for this host goes first.
        self.disconnect(&host.id).await;
        let _ = std::fs::remove_file(&cm);
        self.ensure_dir().map_err(|e| SshErrorInfo::new(SshErrorCode::Other, format!("Could not create {}: {e}", self.cm_dir.display())))?;
        let comfort = self.comfort(host).await;
        let mut c = self.command(&argv::master(host, &cm, comfort));
        c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        for (k, v) in &ctx.env {
            c.env(k, v);
        }
        #[cfg(unix)]
        c.process_group(0);
        let mut child = c.spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { not_found() } else { SshErrorInfo::new(SshErrorCode::Other, format!("Could not start ssh: {e}")) })?;
        let stderr = Arc::new(Mutex::new(Vec::<u8>::new()));
        if let Some(err) = child.stderr.take() {
            let buf = stderr.clone();
            tokio::spawn(pump(err, move |b| {
                let mut g = buf.lock().unwrap();
                if g.len() < 64 * 1024 {
                    g.extend_from_slice(b);
                }
            }));
        }
        // Up when the socket answers; failed when ssh exits first. Prompts
        // (host key, passphrase) happen meanwhile, each with its own limit.
        let started = Instant::now();
        loop {
            if let Some(st) = child.try_wait().ok().flatten() {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let text = String::from_utf8_lossy(&stderr.lock().unwrap()).into_owned();
                return Err(classify(&text, Some(255)).unwrap_or_else(|| SshErrorInfo::new(SshErrorCode::Other, format!("ssh exited ({st})")).with_detail(text)));
            }
            if cm.exists() && self.check(host, &cm).await {
                break;
            }
            if started.elapsed() > Duration::from_secs(600) {
                let _ = child.start_kill();
                return Err(SshErrorInfo::new(SshErrorCode::Timeout, "Connecting took too long."));
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        let alive = Arc::new(AtomicBool::new(true));
        let (kill_tx, kill_rx) = tokio::sync::oneshot::channel::<()>();
        self.masters.lock().unwrap().insert(host.id.clone(), Master { alive: alive.clone(), cm: cm.clone(), comfort, kill: Some(kill_tx), host: host.clone() });
        // Watch it: a master that dies by itself (network change, sleep) is reported.
        let hook = self.lost.lock().unwrap().clone();
        let id = host.id.clone();
        tokio::spawn(async move {
            let by_us = tokio::select! {
                _ = child.wait() => false,
                _ = kill_rx => {
                    let _ = child.start_kill();
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                    true
                }
            };
            alive.store(false, Ordering::SeqCst);
            let _ = std::fs::remove_file(&cm);
            if !by_us {
                if let Some(h) = hook {
                    let text = String::from_utf8_lossy(&stderr.lock().unwrap()).into_owned();
                    let err = classify(&text, Some(255)).map(|mut e| {
                        if e.code == SshErrorCode::Other {
                            e.code = SshErrorCode::ConnectionLost;
                        }
                        e
                    });
                    h(&id, err);
                }
            }
        });
        Ok(())
    }
}

#[async_trait]
impl Transport for OpenSsh {
    async fn connect(&self, host: &ResolvedHost, ctx: &ConnectCtx) -> Result<(), SshErrorInfo> {
        if !self.multiplex {
            // Each command connects by itself: try one now (it may ask).
            let comfort = self.comfort(host).await;
            self.env.lock().unwrap().insert(host.id.clone(), (ctx.env.clone(), comfort));
            let r = collect(self, host, ExecRequest { op: RemoteOp::Facts, stdin: None }, Duration::from_secs(600)).await?;
            return if r.code == 0 { Ok(()) } else { Err(SshErrorInfo::new(SshErrorCode::Other, "The test command failed.").with_detail(r.stderr)) };
        }
        let existing = {
            let m = self.masters.lock().unwrap();
            m.get(&host.id).filter(|m| m.alive.load(Ordering::SeqCst) && m.host == *host).map(|m| m.cm.clone())
        };
        if let Some(cm) = existing {
            if self.check(host, &cm).await {
                return Ok(());
            }
        }
        self.connect_master(host, ctx).await
    }

    async fn exec(&self, host: &ResolvedHost, req: ExecRequest, sink: Sink) -> Result<ExecHandle, SshErrorInfo> {
        let remote = req.op.remote_command();
        let tty = req.op.wants_terminal();
        let (args, env) = if self.multiplex {
            let m = self.masters.lock().unwrap();
            let Some(master) = m.get(&host.id).filter(|m| m.alive.load(Ordering::SeqCst)) else {
                return Err(SshErrorInfo::new(SshErrorCode::ConnectionLost, "Not connected to the host."));
            };
            (argv::exec(host, Some(&master.cm), master.comfort, tty, &remote), Vec::new())
        } else {
            let (env, comfort) = self.env.lock().unwrap().get(&host.id).cloned().unwrap_or_default();
            (argv::exec(host, None, comfort, tty, &remote), env)
        };
        let mut c = self.command(&args);
        c.stdin(if req.stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
        for (k, v) in &env {
            c.env(k, v);
        }
        let mut child = c.spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { not_found() } else { SshErrorInfo::new(SshErrorCode::Other, format!("Could not start ssh: {e}")) })?;
        // On a terminal, stdin (the password) waits until the host says that
        // nothing shows it; when it never does, nothing is sent.
        let (ready_tx, ready_rx) = tokio::sync::watch::channel(!tty);
        if let (Some(data), Some(mut stdin)) = (req.stdin.map(zeroize::Zeroizing::new), child.stdin.take()) {
            let mut ready = ready_rx;
            tokio::spawn(async move {
                if ready.wait_for(|r| *r).await.is_err() {
                    return;
                }
                let _ = stdin.write_all(&data).await;
                let _ = stdin.shutdown().await;
            });
        }
        let remote_pid = Arc::new(OnceLock::new());
        let tail = Arc::new(Mutex::new(Vec::<u8>::new()));
        let mut readers = Vec::new();
        if tty {
            let opening = Arc::new(Mutex::new(Opening::default()));
            let ready = Arc::new(ready_tx);
            let streams: [(Stream, Option<Box<dyn AsyncRead + Unpin + Send>>); 2] = [(Stream::Out, child.stdout.take().map(|s| Box::new(s) as _)), (Stream::Err, child.stderr.take().map(|s| Box::new(s) as _))];
            for (n, (which, from)) in streams.into_iter().enumerate() {
                let Some(from) = from else { continue };
                let (s, pid, tail, opening, ready) = (sink.clone(), remote_pid.clone(), tail.clone(), opening.clone(), ready.clone());
                readers.push(tokio::spawn(async move {
                    let own = |b: Vec<u8>| {
                        if b.is_empty() {
                            return;
                        }
                        if which == Stream::Err {
                            keep_tail(&tail, &b);
                        }
                        s(which, &b);
                    };
                    pump(from, |b| {
                        let mut o = opening.lock().unwrap();
                        let out = o.push(n, b);
                        if let Some(p) = o.pid {
                            let _ = pid.set(p);
                        }
                        if o.ready && !*ready.borrow() {
                            let _ = ready.send(true);
                        }
                        drop(o);
                        own(out);
                    })
                    .await;
                    let rest = opening.lock().unwrap().finish(n);
                    own(rest);
                }));
            }
        }
        if let Some(out) = child.stdout.take() {
            let s = sink.clone();
            readers.push(tokio::spawn(pump(out, move |b| s(Stream::Out, b))));
        }
        if let Some(err) = child.stderr.take() {
            let s = sink.clone();
            let pid = remote_pid.clone();
            let tail = tail.clone();
            let filter = Arc::new(Mutex::new(PidFilter::default()));
            let f2 = filter.clone();
            let s2 = sink.clone();
            readers.push(tokio::spawn(async move {
                pump(err, move |b| {
                    let mut f = filter.lock().unwrap();
                    let out = f.push(b);
                    if let Some(p) = f.pid {
                        let _ = pid.set(p);
                    }
                    drop(f);
                    if !out.is_empty() {
                        keep_tail(&tail, &out);
                        s(Stream::Err, &out);
                    }
                })
                .await;
                let rest = f2.lock().unwrap().finish();
                if !rest.is_empty() {
                    s2(Stream::Err, &rest);
                }
            }));
        }
        let (kill_tx, kill_rx) = tokio::sync::oneshot::channel::<()>();
        let multiplex = self.multiplex;
        let alive = self.masters.lock().unwrap().get(&host.id).map(|m| m.alive.clone());
        let exit = Box::pin(async move {
            let status = tokio::select! {
                st = child.wait() => st.ok(),
                _ = kill_rx => {
                    let _ = child.start_kill();
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                    None
                }
            };
            for r in readers {
                let abort = r.abort_handle();
                if tokio::time::timeout(Duration::from_secs(2), r).await.is_err() {
                    abort.abort();
                }
            }
            let Some(status) = status else {
                return Err(SshErrorInfo::new(SshErrorCode::Other, "stopped"));
            };
            let code = status.code().unwrap_or(-1);
            if code == 255 {
                // ssh's own failures exit 255, and so does a remote command
                // killed by a signal (with the master still up and nothing
                // from ssh on stderr): only the first is an error here.
                let text = String::from_utf8_lossy(&tail.lock().unwrap()).into_owned();
                if multiplex && alive.as_ref().is_some_and(|a| !a.load(Ordering::SeqCst)) {
                    return Err(SshErrorInfo::new(SshErrorCode::ConnectionLost, "The connection to the host was lost.").with_detail(text));
                }
                if let Some(e) = classify(&text, Some(255)) {
                    let ssh_said = text.lines().any(|l| l.starts_with("ssh:") || l.contains("mux_client") || l.starts_with("Control socket"));
                    if e.code != SshErrorCode::Other || ssh_said {
                        return Err(e);
                    }
                }
            }
            Ok(code)
        });
        Ok(ExecHandle {
            remote_pid,
            exit,
            abort: Box::new(move || {
                let _ = kill_tx.send(());
            }),
        })
    }

    async fn disconnect(&self, host_id: &str) {
        let m = self.masters.lock().unwrap().remove(host_id);
        if let Some(mut m) = m {
            if m.alive.load(Ordering::SeqCst) {
                let _ = self.run_quiet(&argv::control_cmd(&m.host, &m.cm, "exit"), Duration::from_secs(3)).await;
            }
            if let Some(k) = m.kill.take() {
                let _ = k.send(());
            }
            let _ = std::fs::remove_file(&m.cm);
        }
        self.env.lock().unwrap().remove(host_id);
    }

    fn connected(&self, host_id: &str) -> bool {
        if !self.multiplex {
            return self.env.lock().unwrap().contains_key(host_id);
        }
        self.masters.lock().unwrap().get(host_id).is_some_and(|m| m.alive.load(Ordering::SeqCst))
    }

    async fn effective(&self, host: &ResolvedHost) -> Result<BTreeMap<String, String>, SshErrorInfo> {
        let mut c = self.command(&argv::effective(host));
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = match tokio::time::timeout(Duration::from_secs(10), c.output()).await {
            Ok(Ok(o)) => o,
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => return Err(not_found()),
            Ok(Err(e)) => return Err(SshErrorInfo::new(SshErrorCode::Other, format!("ssh -G failed: {e}"))),
            Err(_) => return Err(SshErrorInfo::new(SshErrorCode::Timeout, "ssh -G took too long")),
        };
        if !out.status.success() {
            let text = String::from_utf8_lossy(&out.stderr).into_owned();
            return Err(SshErrorInfo::new(SshErrorCode::Other, "ssh could not read its configuration for this host.").with_detail(text));
        }
        Ok(argv::parse_effective(&String::from_utf8_lossy(&out.stdout)))
    }

    fn set_lost_hook(&self, hook: LostHook) {
        *self.lost.lock().unwrap() = Some(hook);
    }
}

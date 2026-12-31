//! A scripted [`Transport`] for tests: hosts with an in-memory file system,
//! commands matched by substring, login prompts, connection failures and
//! long-running commands that stop when killed. No network, no `ssh`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use prism_protocol::{SshErrorCode, SshErrorInfo};
use tokio_util::sync::CancellationToken;

use super::argv::ResolvedHost;
use super::remote::{RemoteOp, RemotePath, EXIT_NO_DIR, EXIT_STALE, EXIT_SUDO};
use super::transport::{ConnectCtx, ExecHandle, ExecRequest, LostHook, Sink, Stream, Transport};

/// A command the fake host answers.
#[derive(Debug, Clone, Default)]
pub struct FakeCommand {
    /// Matches a command that contains this text (the first match wins).
    pub pattern: String,
    pub output: String,
    pub code: i32,
    /// Wait this long before answering.
    pub delay_ms: u64,
    /// Keep running (after printing `output`) until killed.
    pub forever: bool,
}

/// One scripted host.
#[derive(Debug, Clone)]
pub struct FakeHost {
    /// `$HOME` of the remote user.
    pub home: String,
    /// Absolute path → content.
    pub files: BTreeMap<String, Vec<u8>>,
    pub dirs: HashSet<String>,
    pub commands: Vec<FakeCommand>,
    /// What connecting fails with (`None`: it connects).
    pub fail: Option<SshErrorInfo>,
    /// Prompts asked on connect. A host-key prompt is asked until trusted
    /// (answer `yes` or the fingerprint); any cancelled prompt fails.
    pub prompts: Vec<String>,
    /// The `Facts` output.
    pub facts: String,
    /// sudo wants this password (`None`: none).
    pub sudo: Option<String>,
    /// What sudo says to every password instead (not in the sudoers file …).
    pub sudo_refuses: Option<String>,
}

impl Default for FakeHost {
    fn default() -> Self {
        let mut dirs = HashSet::new();
        for d in ["/", "/home", "/home/deploy", "/srv", "/srv/app", "/etc", "/tmp"] {
            dirs.insert(d.to_string());
        }
        FakeHost {
            home: "/home/deploy".into(),
            files: BTreeMap::new(),
            dirs,
            commands: Vec::new(),
            fail: None,
            prompts: Vec::new(),
            sudo: None,
            sudo_refuses: None,
            facts: "os=Linux\narch=x86_64\npretty=Ubuntu 24.04 LTS\nshell=/bin/bash\nhas=git\nhas=sudo\nhas=sha256sum\n".into(),
        }
    }
}

impl FakeHost {
    pub fn file(mut self, path: &str, content: &str) -> Self {
        let mut p = std::path::Path::new(path).parent();
        while let Some(d) = p {
            let s = d.to_string_lossy().into_owned();
            self.dirs.insert(if s.is_empty() { "/".into() } else { s });
            p = d.parent();
        }
        self.files.insert(path.to_string(), content.as_bytes().to_vec());
        self
    }
    pub fn command(mut self, pattern: &str, output: &str, code: i32) -> Self {
        self.commands.push(FakeCommand { pattern: pattern.into(), output: output.into(), code, ..Default::default() });
        self
    }
    pub fn with(mut self, c: FakeCommand) -> Self {
        self.commands.push(c);
        self
    }

    fn abs(&self, p: &RemotePath) -> String {
        if p.home {
            if p.path.is_empty() {
                self.home.clone()
            } else {
                format!("{}/{}", self.home, p.path)
            }
        } else {
            p.path.clone()
        }
    }
}

/// The fake's file hash (stable for the same content).
pub fn fake_hash(b: &[u8]) -> String {
    format!("sha256:{:016x}", crate::mcp::fnv1a64(b))
}

/// The scripted transport.
#[derive(Default)]
pub struct FakeTransport {
    hosts: Mutex<HashMap<String, FakeHost>>,
    connected: Mutex<HashSet<String>>,
    trusted: Mutex<HashSet<String>>,
    /// (host, what ran) in order.
    pub log: Mutex<Vec<(String, String)>>,
    /// (pid, signal) of every `Kill`.
    pub kills: Mutex<Vec<(u32, String)>>,
    running: Mutex<HashMap<u32, CancellationToken>>,
    pids: AtomicU32,
    lost: Mutex<Option<LostHook>>,
}

impl FakeTransport {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { pids: AtomicU32::new(4000), ..Default::default() })
    }
    pub fn add(&self, id: &str, host: FakeHost) {
        self.hosts.lock().unwrap().insert(id.to_string(), host);
    }
    /// A host's file now.
    pub fn file(&self, id: &str, path: &str) -> Option<String> {
        self.hosts.lock().unwrap().get(id)?.files.get(path).map(|b| String::from_utf8_lossy(b).into_owned())
    }
    /// Change a file behind Prism's back.
    pub fn set_file(&self, id: &str, path: &str, content: &str) {
        if let Some(h) = self.hosts.lock().unwrap().get_mut(id) {
            h.files.insert(path.into(), content.as_bytes().to_vec());
        }
    }
    /// The connection drops by itself.
    pub fn drop_connection(&self, id: &str) {
        self.connected.lock().unwrap().remove(id);
        let hook = self.lost.lock().unwrap().clone();
        if let Some(h) = hook {
            h(id, Some(SshErrorInfo::new(SshErrorCode::ConnectionLost, "The connection to the host was lost.")));
        }
    }
    pub fn ran(&self) -> Vec<String> {
        self.log.lock().unwrap().iter().map(|(_, c)| c.clone()).collect()
    }
}

fn done(code: i32) -> ExecHandle {
    ExecHandle { remote_pid: Arc::new(OnceLock::new()), exit: Box::pin(async move { Ok(code) }), abort: Box::new(|| {}) }
}

#[async_trait]
impl Transport for FakeTransport {
    async fn connect(&self, host: &ResolvedHost, ctx: &ConnectCtx) -> Result<(), SshErrorInfo> {
        let h = self.hosts.lock().unwrap().get(&host.id).cloned().ok_or_else(|| SshErrorInfo::new(SshErrorCode::Dns, "no such fake host"))?;
        if let Some(e) = h.fail {
            return Err(e);
        }
        if self.connected.lock().unwrap().contains(&host.id) {
            return Ok(());
        }
        for p in &h.prompts {
            let is_key = p.contains("authenticity of host");
            if is_key && self.trusted.lock().unwrap().contains(&host.id) {
                continue;
            }
            let Some(answer) = (ctx.ask)(p.clone()).await else {
                return Err(SshErrorInfo::new(SshErrorCode::PromptCancelled, "The login prompt was cancelled."));
            };
            if is_key {
                let fp = super::askpass::parse_prompt(p).fingerprint.unwrap_or_default();
                if answer != "yes" && answer != fp {
                    return Err(SshErrorInfo::new(SshErrorCode::HostKeyUnknown, "Host key verification failed."));
                }
                self.trusted.lock().unwrap().insert(host.id.clone());
            }
        }
        self.connected.lock().unwrap().insert(host.id.clone());
        Ok(())
    }

    async fn exec(&self, host: &ResolvedHost, req: ExecRequest, sink: Sink) -> Result<ExecHandle, SshErrorInfo> {
        if !self.connected.lock().unwrap().contains(&host.id) {
            return Err(SshErrorInfo::new(SshErrorCode::ConnectionLost, "Not connected to the host."));
        }
        self.log.lock().unwrap().push((host.id.clone(), req.op.label()));
        let mut hosts = self.hosts.lock().unwrap();
        let h = hosts.get_mut(&host.id).expect("connected hosts exist");
        match req.op {
            RemoteOp::Facts => {
                sink(Stream::Out, h.facts.as_bytes());
                Ok(done(0))
            }
            RemoteOp::Read { path, max } => {
                let p = h.abs(&path);
                let out = if h.dirs.contains(&p) {
                    let mut l = String::from("PRISM-DIR\ntotal 0\ndrwxr-xr-x 2 deploy deploy 4096 Dec 18 10:00 .\n");
                    for f in h.files.keys().filter(|f| std::path::Path::new(f).parent().map(|x| x.to_string_lossy() == p).unwrap_or(false)) {
                        l.push_str(&format!("-rw-r--r-- 1 deploy deploy 0 Dec 18 10:00 {}\n", f.rsplit('/').next().unwrap_or(f)));
                    }
                    l.into_bytes()
                } else if let Some(b) = h.files.get(&p) {
                    let hash = if b.len() <= max { fake_hash(b) } else { "-".into() };
                    let mut o = format!("PRISM-FILE {} {hash}\n", b.len()).into_bytes();
                    o.extend_from_slice(&b[..b.len().min(max)]);
                    o
                } else {
                    b"PRISM-MISSING\n".to_vec()
                };
                sink(Stream::Out, &out);
                Ok(done(0))
            }
            RemoteOp::Write { path, expect, create_dirs } => {
                let p = h.abs(&path);
                let cur = h.files.get(&p).cloned();
                if let Some(e) = expect.as_deref() {
                    let ok = match &cur {
                        Some(b) => e != "absent" && fake_hash(b) == e,
                        None => e == "absent",
                    };
                    if !ok {
                        sink(Stream::Err, b"prism: the file changed on the host after it was read\n");
                        return Ok(done(EXIT_STALE));
                    }
                }
                let parent = std::path::Path::new(&p).parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|| "/".into());
                if !h.dirs.contains(&parent) {
                    if !create_dirs {
                        sink(Stream::Err, format!("prism: no such directory: {parent}\n").as_bytes());
                        return Ok(done(EXIT_NO_DIR));
                    }
                    let mut d = Some(std::path::Path::new(&parent).to_path_buf());
                    while let Some(x) = d {
                        h.dirs.insert(x.to_string_lossy().into_owned());
                        d = x.parent().map(|y| y.to_path_buf());
                    }
                }
                let data = req.stdin.unwrap_or_default();
                let reply = format!("PRISM-WROTE {} {}\n", data.len(), fake_hash(&data));
                h.files.insert(p, data);
                sink(Stream::Out, reply.as_bytes());
                Ok(done(0))
            }
            RemoteOp::Remove { path, expect } => {
                let p = h.abs(&path);
                let cur = h.files.get(&p).cloned();
                if let Some(e) = expect.as_deref() {
                    let ok = match &cur {
                        Some(b) => fake_hash(b) == e,
                        None => e == "absent",
                    };
                    if !ok {
                        sink(Stream::Err, b"prism: the file changed on the host after it was read\n");
                        return Ok(done(EXIT_STALE));
                    }
                }
                h.files.remove(&p);
                sink(Stream::Out, b"PRISM-REMOVED\n");
                Ok(done(0))
            }
            RemoteOp::Sudo { password } => {
                let typed = req.stdin.map(|b| String::from_utf8_lossy(&b).trim_end_matches('\n').to_string());
                let (code, says) = match (&h.sudo, password) {
                    (None, _) => (0, String::new()),
                    (Some(_), false) => (1, "sudo: a password is required\n".to_string()),
                    (Some(_), true) if h.sudo_refuses.is_some() => (1, h.sudo_refuses.clone().unwrap_or_default()),
                    (Some(p), true) if typed.as_ref() == Some(p) => (0, String::new()),
                    _ => (1, "Sorry, try again.\nsudo: no password was provided\nsudo: 1 incorrect password attempt\n".to_string()),
                };
                sink(Stream::Err, says.as_bytes());
                Ok(done(code))
            }
            RemoteOp::Kill { pid, signal, .. } => {
                self.kills.lock().unwrap().push((pid, signal.to_string()));
                if let Some(t) = self.running.lock().unwrap().get(&pid) {
                    t.cancel();
                }
                Ok(done(0))
            }
            RemoteOp::Command { command, cwd, sudo, .. } => {
                if let Some(p) = h.sudo.as_ref().filter(|_| command.contains("sudo ")) {
                    if !sudo {
                        sink(Stream::Err, b"sudo: a password is required\n");
                        return Ok(done(1));
                    }
                    if req.stdin.as_deref() != Some(format!("{p}\n").as_bytes()) {
                        sink(Stream::Err, b"prism: sudo refused the password\n");
                        return Ok(done(EXIT_SUDO));
                    }
                }
                let dir = h.abs(&cwd);
                if !h.dirs.contains(&dir) {
                    sink(Stream::Err, format!("prism: no such directory: {}\n", cwd.display()).as_bytes());
                    return Ok(done(EXIT_NO_DIR));
                }
                let script = h.commands.iter().find(|c| command.contains(&c.pattern)).cloned().unwrap_or_default();
                drop(hosts);
                let pid = self.pids.fetch_add(1, Ordering::SeqCst);
                let remote_pid = Arc::new(OnceLock::new());
                let _ = remote_pid.set(pid);
                let stop = CancellationToken::new();
                self.running.lock().unwrap().insert(pid, stop.clone());
                let abort_tok = stop.clone();
                let exit = Box::pin(async move {
                    if script.delay_ms > 0 {
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(script.delay_ms)) => {}
                            _ = stop.cancelled() => return Ok(143),
                        }
                    }
                    if !script.output.is_empty() {
                        sink(Stream::Out, script.output.as_bytes());
                    }
                    if script.forever {
                        stop.cancelled().await;
                        return Ok(143);
                    }
                    Ok(script.code)
                });
                Ok(ExecHandle { remote_pid, exit, abort: Box::new(move || abort_tok.cancel()) })
            }
        }
    }

    async fn disconnect(&self, host_id: &str) {
        self.connected.lock().unwrap().remove(host_id);
    }

    fn connected(&self, host_id: &str) -> bool {
        self.connected.lock().unwrap().contains(host_id)
    }

    async fn effective(&self, host: &ResolvedHost) -> Result<BTreeMap<String, String>, SshErrorInfo> {
        let mut m = BTreeMap::new();
        m.insert("hostname".into(), host.target.clone());
        m.insert("user".into(), host.user.clone().unwrap_or_else(|| "deploy".into()));
        m.insert("port".into(), host.port.unwrap_or(22).to_string());
        if let Some(j) = &host.proxy_jump {
            m.insert("proxyjump".into(), j.clone());
        }
        Ok(m)
    }

    fn set_lost_hook(&self, hook: LostHook) {
        *self.lost.lock().unwrap() = Some(hook);
    }
}

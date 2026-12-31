//! SSH hosts the agent can work on (one [`SshManager`] per engine).
//!
//! - `argv`      — ssh command lines (forced safety options, `--` before the host).
//! - `transport` — [`Transport`] and the system-`ssh` implementation ([`OpenSsh`]).
//! - `askpass`   — every ssh prompt becomes a Prism dialog.
//! - `remote`    — the POSIX scripts that run on the host, and their parsing.
//! - `classify`  — ssh's stderr → a stable error code.
//! - `audit`     — the audit log and the backups of overwritten remote files.
//! - `fake`      — a scripted transport for tests.
//!
//! The manager keeps the hosts from config, connects on demand (prompts go
//! out as [`SshEvent::SshPrompt`]), reports each host's state, caches what
//! it learned about a host (`ssh/facts.json`), closes idle connections and
//! writes the audit log. The `ssh_*` tools ([`crate::tools::ssh`]) use it.

pub mod argv;
pub mod askpass;
pub mod audit;
pub mod classify;
pub mod fake;
pub mod remote;
pub mod transport;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};

use prism_config::{SshConfig, SshHost};
use prism_protocol::{SshErrorCode, SshErrorInfo, SshEvent, SshFacts, SshHostStatus, SshPrompt, SshPromptKind, SshState};
use serde::Serialize;
use tokio::sync::{broadcast, oneshot};
use zeroize::Zeroizing;

pub use argv::ResolvedHost;
pub use audit::{AuditEntry, BackupMeta};
pub use remote::{RemoteOp, RemotePath};
pub use transport::{ExecHandle, ExecRequest, ExecResult, OpenSsh, Sink, Stream, Transport};

/// How long a file read / write / facts probe may take.
pub const OP_TIMEOUT: Duration = Duration::from_secs(60);

/// How long a sudo password that worked is kept, in memory only (sudo itself
/// also asks again after 15 minutes).
pub const SUDO_KEEP: Duration = Duration::from_secs(15 * 60);
/// How often a wrong sudo password can be typed again.
const SUDO_TRIES: usize = 3;
/// How long Prism waits for a sudo password. Nothing on the host waits with
/// it (unlike a login), so there is time to look something up.
const SUDO_WAIT: Duration = Duration::from_secs(10 * 60);

/// A password the user typed; wiped when dropped.
pub type Secret = Arc<Zeroizing<String>>;

/// What stdin starts with for an operation that takes the sudo password.
fn sudo_line(p: &Secret) -> Vec<u8> {
    format!("{}\n", p.as_str()).into_bytes()
}

/// Why there is no sudo password to run a command with.
#[derive(Debug)]
pub enum NoSudo {
    /// The user closed the prompt, or nobody answered it.
    Cancelled,
    /// Wrong every time.
    Wrong,
    /// sudo says no whatever the password (not in the sudoers file …).
    Refused(String),
    Host(SshErrorInfo),
}

/// What "Test connection" found.
#[derive(Debug, Clone, Default, Serialize)]
pub struct TestResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub facts: Option<SshFacts>,
    /// `ssh -G`'s view: hostname, user, port, proxyjump, identityfile.
    pub effective: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SshErrorInfo>,
}

/// A prompt waiting for the user: (host, kind, where the answer goes).
type Waiting = (String, SshPromptKind, oneshot::Sender<Option<String>>);

/// Takes a prompt back when nobody waits for its answer any more (also when
/// the turn that asked was stopped).
struct Asking<'a> {
    mgr: &'a SshManager,
    request_id: String,
}

impl Drop for Asking<'_> {
    fn drop(&mut self) {
        self.mgr.prompts.lock().unwrap().remove(&self.request_id);
        let _ = self.mgr.events.send(SshEvent::SshPromptClosed { request_id: std::mem::take(&mut self.request_id) });
    }
}

/// Decrements a host's running-command count when dropped.
struct Busy {
    mgr: Weak<SshManager>,
    host: String,
}

impl Drop for Busy {
    fn drop(&mut self) {
        if let Some(m) = self.mgr.upgrade() {
            let mut b = m.busy.lock().unwrap();
            if let Some(n) = b.get_mut(&self.host) {
                *n = n.saturating_sub(1);
            }
            drop(b);
            m.touch(&self.host);
        }
    }
}

pub struct SshManager {
    me: Weak<SshManager>,
    dir: PathBuf,
    transport: Arc<dyn Transport>,
    config: RwLock<(SshConfig, BTreeMap<String, SshHost>)>,
    status: Mutex<HashMap<String, SshHostStatus>>,
    events: broadcast::Sender<SshEvent>,
    /// request id → (host, kind, answer channel).
    prompts: Mutex<HashMap<String, Waiting>>,
    /// Hosts whose last prompt was cancelled (and of what kind), per connect.
    cancelled: Mutex<HashMap<String, SshPromptKind>>,
    /// Time spent waiting for the user in prompts, per host, this connect
    /// (left out of the connection's latency).
    waited: Mutex<HashMap<String, Duration>>,
    askpass: tokio::sync::OnceCell<Option<askpass::Server>>,
    askpass_program: Mutex<Option<PathBuf>>,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    last_used: Mutex<HashMap<String, Instant>>,
    busy: Mutex<HashMap<String, usize>>,
    /// Hosts being tested before they are saved (for prompt labels).
    transient: Mutex<HashMap<String, ResolvedHost>>,
    facts: Mutex<BTreeMap<String, SshFacts>>,
    /// The sudo password of a host and when it was last used.
    sudo: Mutex<HashMap<String, (Secret, Instant)>>,
    /// One sudo prompt per host at a time: the next command uses its answer.
    sudo_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    idle_started: AtomicBool,
    pub audit: audit::Audit,
    pub backups: audit::Backups,
}

impl SshManager {
    /// `home`: `$PRISM_HOME` (files go to `home/ssh/`).
    pub fn new(home: &Path, transport: Arc<dyn Transport>, ssh: &SshConfig, hosts: &BTreeMap<String, SshHost>) -> Arc<Self> {
        let dir = home.join("ssh");
        let facts = std::fs::read(dir.join("facts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mgr = Arc::new_cyclic(|me: &Weak<SshManager>| SshManager {
            me: me.clone(),
            audit: audit::Audit::new(&dir),
            backups: audit::Backups::new(&dir),
            dir,
            transport,
            config: RwLock::new((ssh.clone(), hosts.clone())),
            status: Mutex::new(HashMap::new()),
            events: broadcast::channel(256).0,
            prompts: Mutex::new(HashMap::new()),
            cancelled: Mutex::new(HashMap::new()),
            waited: Mutex::new(HashMap::new()),
            askpass: tokio::sync::OnceCell::new(),
            askpass_program: Mutex::new(None),
            locks: Mutex::new(HashMap::new()),
            last_used: Mutex::new(HashMap::new()),
            busy: Mutex::new(HashMap::new()),
            transient: Mutex::new(HashMap::new()),
            facts: Mutex::new(facts),
            sudo: Mutex::new(HashMap::new()),
            sudo_locks: Mutex::new(HashMap::new()),
            idle_started: AtomicBool::new(false),
        });
        let weak = mgr.me.clone();
        mgr.transport.set_lost_hook(Arc::new(move |id: &str, err: Option<SshErrorInfo>| {
            if let Some(m) = weak.upgrade() {
                m.forget_sudo(id);
                m.set_status(id, SshState::Idle, None, err);
            }
        }));
        mgr
    }

    /// The system `ssh` (`[ssh] ssh_path`, else found on PATH). `$PRISM_SSH_CONFIG`
    /// makes every ssh call read that file instead of `~/.ssh/config` (tests).
    pub fn with_openssh(home: &Path, ssh: &SshConfig, hosts: &BTreeMap<String, SshHost>) -> Arc<Self> {
        let program = transport::find_ssh(ssh.ssh_path.as_deref()).unwrap_or_else(|| PathBuf::from("ssh"));
        let config = std::env::var_os("PRISM_SSH_CONFIG").filter(|v| !v.is_empty()).map(PathBuf::from);
        Self::new(home, Arc::new(OpenSsh::new(program, home, config)), ssh, hosts)
    }

    /// The program ssh runs as `SSH_ASKPASS` (default: this executable).
    pub fn set_askpass_program(&self, p: PathBuf) {
        *self.askpass_program.lock().unwrap() = Some(p);
    }

    pub fn transport(&self) -> &Arc<dyn Transport> {
        &self.transport
    }

    // ── Config ──────────────────────────────────────────────────────────────

    /// New settings: hosts that were removed, or whose connection settings
    /// changed, are disconnected.
    pub fn set_config(&self, ssh: &SshConfig, hosts: &BTreeMap<String, SshHost>) {
        let old = std::mem::replace(&mut *self.config.write().unwrap(), (ssh.clone(), hosts.clone()));
        let conn = |h: &SshHost| (h.alias.clone(), h.hostname.clone(), h.user.clone(), h.port, h.identity_file.clone(), h.proxy_jump.clone());
        let gone: Vec<String> = old.1.iter().filter(|(id, h)| hosts.get(*id).map(|n| conn(n) != conn(h)).unwrap_or(true)).map(|(id, _)| id.clone()).collect();
        if gone.is_empty() {
            return;
        }
        for id in &gone {
            self.forget_sudo(id);
            if !hosts.contains_key(id) {
                self.status.lock().unwrap().remove(id);
                self.facts.lock().unwrap().remove(id);
            }
        }
        if let (Ok(rt), Some(me)) = (tokio::runtime::Handle::try_current(), self.me.upgrade()) {
            rt.spawn(async move {
                for id in gone {
                    if me.transport.connected(&id) {
                        me.disconnect(&id).await;
                    }
                }
            });
        }
    }

    pub fn host(&self, id: &str) -> Option<SshHost> {
        self.config.read().unwrap().1.get(id).cloned()
    }

    pub fn hosts(&self) -> BTreeMap<String, SshHost> {
        self.config.read().unwrap().1.clone()
    }

    pub fn ssh_config(&self) -> SshConfig {
        self.config.read().unwrap().0.clone()
    }

    pub fn resolved(&self, id: &str) -> Result<ResolvedHost, SshErrorInfo> {
        if let Some(h) = self.host(id) {
            return Ok(ResolvedHost::from_config(id, &h));
        }
        self.transient.lock().unwrap().get(id).cloned().ok_or_else(|| SshErrorInfo::new(SshErrorCode::Other, format!("There is no host '{id}' in Settings › SSH Hosts.")))
    }

    pub fn facts(&self, id: &str) -> Option<SshFacts> {
        self.facts.lock().unwrap().get(id).cloned()
    }

    /// sudo on host `id` asked for a password (`true`), or worked
    /// (`false`, say after NOPASSWD was set up): remembered with its facts.
    pub fn note_sudo_password(&self, id: &str, needs: bool) {
        let changed = match self.facts.lock().unwrap().get_mut(id) {
            Some(f) if f.sudo_password != needs => {
                f.sudo_password = needs;
                true
            }
            _ => false,
        };
        if changed {
            self.save_facts();
        }
    }

    fn save_facts(&self) {
        let f = self.facts.lock().unwrap().clone();
        let _ = std::fs::create_dir_all(&self.dir);
        let _ = std::fs::write(self.dir.join("facts.json"), serde_json::to_vec_pretty(&f).unwrap_or_default());
    }

    // ── Events and state ────────────────────────────────────────────────────

    pub fn subscribe(&self) -> broadcast::Receiver<SshEvent> {
        self.events.subscribe()
    }

    fn set_status(&self, id: &str, state: SshState, latency_ms: Option<u64>, error: Option<SshErrorInfo>) {
        if id.starts_with("__test") {
            return;
        }
        let st = SshHostStatus { host: id.to_string(), state, latency_ms, error };
        self.status.lock().unwrap().insert(id.to_string(), st.clone());
        let _ = self.events.send(SshEvent::SshStatus { status: st });
    }

    /// The state of every configured host.
    pub fn statuses(&self) -> Vec<SshHostStatus> {
        let ids: Vec<String> = self.config.read().unwrap().1.keys().cloned().collect();
        let map = self.status.lock().unwrap();
        ids.into_iter()
            .map(|id| {
                let mut st = map.get(&id).cloned().unwrap_or_else(|| SshHostStatus { host: id.clone(), ..Default::default() });
                if st.state == SshState::Connected && !self.transport.connected(&id) {
                    st.state = SshState::Idle;
                }
                st
            })
            .collect()
    }

    pub fn status(&self, id: &str) -> SshHostStatus {
        self.statuses().into_iter().find(|s| s.host == id).unwrap_or_else(|| SshHostStatus { host: id.into(), ..Default::default() })
    }

    fn touch(&self, id: &str) {
        self.last_used.lock().unwrap().insert(id.to_string(), Instant::now());
    }

    // ── Prompts ─────────────────────────────────────────────────────────────

    /// Ask the user what ssh asks for `host` (waits at most two minutes).
    pub async fn ask(&self, host: &str, text: &str) -> Option<String> {
        let parsed = askpass::parse_prompt(text);
        let kind = parsed.kind;
        let t0 = Instant::now();
        let answer = self.ask_user(host, parsed, text).await;
        *self.waited.lock().unwrap().entry(host.to_string()).or_default() += t0.elapsed();
        if answer.is_none() {
            self.cancelled.lock().unwrap().insert(host.to_string(), kind);
        }
        answer
    }

    async fn ask_user(&self, host: &str, parsed: askpass::Parsed, text: &str) -> Option<String> {
        let mut prompt = self.prompt(host, parsed.kind, text);
        prompt.fingerprint = parsed.fingerprint;
        prompt.key_type = parsed.key_type;
        prompt.key_path = parsed.key_path;
        let _asking = Asking { mgr: self, request_id: prompt.request_id.clone() };
        self.put(prompt, askpass::PROMPT_TIMEOUT).await
    }

    fn prompt(&self, host: &str, kind: SshPromptKind, text: &str) -> SshPrompt {
        let rh = self.resolved(host).ok();
        SshPrompt {
            request_id: uuid::Uuid::new_v4().to_string(),
            host: host.to_string(),
            host_label: rh.as_ref().map(|r| r.label.clone()).unwrap_or_else(|| host.to_string()),
            target: rh.as_ref().map(|r| r.display.clone()).unwrap_or_default(),
            kind,
            text: text.trim().to_string(),
            thread_id: None,
            retry: false,
            fingerprint: None,
            key_type: None,
            key_path: None,
        }
    }

    /// Show a prompt and wait for its answer. The caller holds its [`Asking`].
    async fn put(&self, prompt: SshPrompt, wait: Duration) -> Option<String> {
        let (tx, rx) = oneshot::channel();
        self.prompts.lock().unwrap().insert(prompt.request_id.clone(), (prompt.host.clone(), prompt.kind, tx));
        let _ = self.events.send(SshEvent::SshPrompt { prompt });
        tokio::time::timeout(wait, rx).await.ok().and_then(|r| r.ok()).flatten()
    }

    // ── sudo ────────────────────────────────────────────────────────────────

    /// The password kept for sudo on host `id`, if it was used lately.
    pub fn kept_sudo(&self, id: &str) -> Option<Secret> {
        let mut all = self.sudo.lock().unwrap();
        all.retain(|_, (_, used)| used.elapsed() < SUDO_KEEP);
        let (p, used) = all.get_mut(id)?;
        *used = Instant::now();
        Some(p.clone())
    }

    /// Whether a sudo command on host `id` will have the user asked for a
    /// password, as far as is known before it runs.
    pub fn will_ask_sudo(&self, id: &str) -> bool {
        let kept = self.sudo.lock().unwrap().get(id).is_some_and(|(_, used)| used.elapsed() < SUDO_KEEP);
        !kept && self.facts(id).is_some_and(|f| f.sudo_password)
    }

    pub fn forget_sudo(&self, id: &str) {
        self.sudo.lock().unwrap().remove(id);
    }

    /// Whether sudo on host `id` wants a password (tried with `sudo -n true`).
    pub async fn sudo_wants_password(&self, id: &str) -> Result<bool, SshErrorInfo> {
        let r = self.run(id, RemoteOp::Sudo { password: false }, None, OP_TIMEOUT).await?;
        Ok(r.code != 0 && remote::sudo_needs_password(&r.stderr))
    }

    /// The user's sudo password for host `id`, which sudo there accepted:
    /// the one kept, else the user is asked in `conversation`, seeing
    /// `command`. One request for all the tries: it closes when they end.
    pub async fn sudo_password(&self, id: &str, conversation: &str, command: &str) -> Result<Secret, NoSudo> {
        let lock = self.sudo_locks.lock().unwrap().entry(id.to_string()).or_default().clone();
        let _one = lock.lock().await;
        if let Some(p) = self.kept_sudo(id) {
            return Ok(p);
        }
        let mut prompt = self.prompt(id, SshPromptKind::Sudo, command);
        prompt.thread_id = Some(conversation.to_string());
        let _asking = Asking { mgr: self, request_id: prompt.request_id.clone() };
        for _ in 0..SUDO_TRIES {
            let typed = self.put(prompt.clone(), SUDO_WAIT).await.ok_or(NoSudo::Cancelled)?;
            prompt.retry = true;
            let p: Secret = Arc::new(Zeroizing::new(typed));
            let r = self.run(id, RemoteOp::Sudo { password: true }, Some(sudo_line(&p)), OP_TIMEOUT).await.map_err(NoSudo::Host)?;
            if r.code == 0 {
                self.sudo.lock().unwrap().insert(id.to_string(), (p.clone(), Instant::now()));
                return Ok(p);
            }
            if !remote::sudo_wrong_password(&r.stderr) {
                return Err(NoSudo::Refused(r.stderr.trim().to_string()));
            }
        }
        Err(NoSudo::Wrong)
    }

    /// The user answered a prompt (`None`: cancelled). False when it no longer waits.
    pub fn answer_prompt(&self, request_id: &str, answer: Option<String>) -> bool {
        match self.prompts.lock().unwrap().remove(request_id) {
            Some((_, _, tx)) => tx.send(answer).is_ok(),
            None => false,
        }
    }

    /// Prompts still waiting (a UI that opens late shows them).
    pub fn pending_prompts(&self) -> usize {
        self.prompts.lock().unwrap().len()
    }

    async fn connect_ctx(&self, host: &str) -> transport::ConnectCtx {
        let me = self.me.clone();
        let server = self
            .askpass
            .get_or_init(|| async {
                let me2 = me.clone();
                let handler: askpass::Handler = Arc::new(move |host: String, prompt: String| {
                    let me = me2.clone();
                    Box::pin(async move {
                        match me.upgrade() {
                            Some(m) => m.ask(&host, &prompt).await,
                            None => None,
                        }
                    })
                });
                askpass::Server::start(handler).await.ok()
            })
            .await;
        let program = self.askpass_program.lock().unwrap().clone().or_else(|| std::env::current_exe().ok()).unwrap_or_else(|| PathBuf::from("prism"));
        let env = server.as_ref().map(|s| s.env(&program, host)).unwrap_or_default();
        let ask_me = me.clone();
        let h = host.to_string();
        transport::ConnectCtx {
            env,
            ask: Arc::new(move |text: String| {
                let me = ask_me.clone();
                let h = h.clone();
                Box::pin(async move {
                    match me.upgrade() {
                        Some(m) => m.ask(&h, &text).await,
                        None => None,
                    }
                })
            }),
        }
    }

    // ── Connections ─────────────────────────────────────────────────────────

    fn lock_for(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().unwrap().entry(id.to_string()).or_default().clone()
    }

    /// Connect a configured host (prompts may appear). Returns its state.
    pub async fn connect(&self, id: &str) -> Result<SshHostStatus, SshErrorInfo> {
        let rh = self.resolved(id)?;
        self.ensure(&rh).await?;
        Ok(self.status(id))
    }

    /// Make sure `rh` is connected; a fresh connection is probed for facts.
    /// Returns how long connecting took (prompt time left out; 0 when it
    /// was already connected).
    async fn ensure(&self, rh: &ResolvedHost) -> Result<u64, SshErrorInfo> {
        let lock = self.lock_for(&rh.id);
        let _g = lock.lock().await;
        if self.transport.connected(&rh.id) {
            self.touch(&rh.id);
            return Ok(0);
        }
        self.set_status(&rh.id, SshState::Connecting, None, None);
        self.cancelled.lock().unwrap().remove(&rh.id);
        self.waited.lock().unwrap().remove(&rh.id);
        let ctx = self.connect_ctx(&rh.id).await;
        let t0 = Instant::now();
        if let Err(mut e) = self.transport.connect(rh, &ctx).await {
            if let Some(kind) = self.cancelled.lock().unwrap().remove(&rh.id) {
                if kind == SshPromptKind::HostKey {
                    e.code = SshErrorCode::HostKeyUnknown;
                    e.message = "The host's key wasn't trusted, so Prism didn't connect.".into();
                } else {
                    e.code = SshErrorCode::PromptCancelled;
                    e.message = "The login prompt was cancelled.".into();
                }
            }
            self.set_status(&rh.id, SshState::Failed, None, Some(e.clone()));
            return Err(e);
        }
        let waited = self.waited.lock().unwrap().remove(&rh.id).unwrap_or_default();
        let latency = t0.elapsed().saturating_sub(waited).as_millis() as u64;
        self.touch(&rh.id);
        // What the host is: also tells a POSIX host from one that isn't.
        let probe = transport::collect(&*self.transport, rh, ExecRequest { op: RemoteOp::Facts, stdin: None }, OP_TIMEOUT).await;
        let mut facts = match probe {
            Ok(r) => remote::parse_facts(&String::from_utf8_lossy(&r.stdout)),
            Err(e) => {
                self.transport.disconnect(&rh.id).await;
                self.set_status(&rh.id, SshState::Failed, None, Some(e.clone()));
                return Err(e);
            }
        };
        if facts.os.is_empty() {
            self.transport.disconnect(&rh.id).await;
            let e = SshErrorInfo::new(SshErrorCode::UnsupportedOs, "This host doesn't look like Linux, macOS or BSD (no POSIX shell answered). Prism supports POSIX hosts only for now.");
            self.set_status(&rh.id, SshState::Failed, None, Some(e.clone()));
            return Err(e);
        }
        facts.latency_ms = Some(latency);
        facts.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        if !rh.id.starts_with("__test") {
            let mut all = self.facts.lock().unwrap();
            // Learned while running commands, not probed: kept across connections.
            facts.sudo_password = all.get(&rh.id).is_some_and(|f| f.sudo_password);
            all.insert(rh.id.clone(), facts);
            drop(all);
            self.save_facts();
        }
        self.set_status(&rh.id, SshState::Connected, Some(latency), None);
        self.start_idle_close();
        Ok(latency)
    }

    pub async fn disconnect(&self, id: &str) {
        self.forget_sudo(id);
        self.transport.disconnect(id).await;
        self.set_status(id, SshState::Idle, None, None);
    }

    /// Close every connection (Prism quits).
    pub async fn shutdown(&self) {
        let ids: Vec<String> = self.config.read().unwrap().1.keys().cloned().collect();
        self.sudo.lock().unwrap().clear();
        for id in ids {
            if self.transport.connected(&id) {
                self.transport.disconnect(&id).await;
            }
        }
    }

    /// Close connections nothing used for `[ssh] idle_close_mins` (not while
    /// a command still runs on them).
    fn start_idle_close(&self) {
        if self.idle_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.me.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(30));
            loop {
                tick.tick().await;
                let Some(m) = me.upgrade() else { return };
                m.sudo.lock().unwrap().retain(|_, (_, used)| used.elapsed() < SUDO_KEEP);
                let mins = m.ssh_config().idle_close_mins;
                if mins == 0 {
                    continue;
                }
                let limit = Duration::from_secs(mins * 60);
                let idle: Vec<String> = {
                    let used = m.last_used.lock().unwrap();
                    let busy = m.busy.lock().unwrap();
                    used.iter().filter(|(id, at)| at.elapsed() > limit && busy.get(*id).copied().unwrap_or(0) == 0).map(|(id, _)| id.clone()).collect()
                };
                for id in idle {
                    if m.transport.connected(&id) {
                        m.disconnect(&id).await;
                    }
                    m.last_used.lock().unwrap().remove(&id);
                }
            }
        });
    }

    // ── Commands ────────────────────────────────────────────────────────────

    /// [`Self::start`] a command that uses sudo, with the user's password.
    pub async fn start_sudo(&self, id: &str, op: RemoteOp, password: &Secret, sink: Sink) -> Result<ExecHandle, SshErrorInfo> {
        self.start(id, op, Some(sudo_line(password)), sink).await
    }

    /// Start an operation on a configured host (connecting first; a lost
    /// connection is made again once). Output goes to `sink`.
    pub async fn start(&self, id: &str, op: RemoteOp, stdin: Option<Vec<u8>>, sink: Sink) -> Result<ExecHandle, SshErrorInfo> {
        let rh = self.resolved(id)?;
        self.ensure(&rh).await?;
        let req = || ExecRequest { op: op.clone(), stdin: stdin.clone() };
        let h = match self.transport.exec(&rh, req(), sink.clone()).await {
            Err(e) if e.code == SshErrorCode::ConnectionLost => {
                self.set_status(id, SshState::Idle, None, None);
                self.ensure(&rh).await?;
                self.transport.exec(&rh, req(), sink).await?
            }
            r => r?,
        };
        *self.busy.lock().unwrap().entry(id.to_string()).or_default() += 1;
        self.touch(id);
        let guard = Busy { mgr: self.me.clone(), host: id.to_string() };
        let ExecHandle { remote_pid, exit, abort } = h;
        Ok(ExecHandle {
            remote_pid,
            exit: Box::pin(async move {
                let _g = guard;
                exit.await
            }),
            abort,
        })
    }

    /// Run an operation to its end and collect its output.
    pub async fn run(&self, id: &str, op: RemoteOp, stdin: Option<Vec<u8>>, timeout: Duration) -> Result<ExecResult, SshErrorInfo> {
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
        let h = self.start(id, op, stdin, sink).await?;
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

    /// Signal a command's process group on the host: TERM, then KILL after
    /// three seconds if it is still there.
    pub async fn kill(&self, id: &str, pid: u32) {
        // What it started with sudo belongs to root.
        let p = self.sudo.lock().unwrap().get(id).map(|(p, _)| sudo_line(p));
        let _ = self.run(id, RemoteOp::Kill { pid, signal: "TERM", sudo: p.is_some() }, p, Duration::from_secs(10)).await;
        let me = self.me.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if let Some(m) = me.upgrade() {
                if m.transport.connected(&id) {
                    let p = m.sudo.lock().unwrap().get(&id).map(|(p, _)| sudo_line(p));
                    let _ = m.run(&id, RemoteOp::Kill { pid, signal: "KILL", sudo: p.is_some() }, p, Duration::from_secs(10)).await;
                }
            }
        });
    }

    // ── Settings › SSH Hosts ────────────────────────────────────────────────────

    /// Test a saved host (it stays connected) or an unsaved one (closed after).
    pub async fn test(&self, id: Option<&str>, unsaved: Option<&SshHost>) -> TestResult {
        let rh = match (id, unsaved) {
            (_, Some(h)) => {
                if let Err((_, m)) = h.check() {
                    return TestResult { error: Some(SshErrorInfo::new(SshErrorCode::Other, m)), ..Default::default() };
                }
                let tid = format!("__test{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                let mut rh = ResolvedHost::from_config(&tid, h);
                rh.label = h.label.clone().unwrap_or_else(|| h.target());
                self.transient.lock().unwrap().insert(tid, rh.clone());
                rh
            }
            (Some(id), None) => match self.resolved(id) {
                Ok(rh) => rh,
                Err(e) => return TestResult { error: Some(e), ..Default::default() },
            },
            (None, None) => return TestResult { error: Some(SshErrorInfo::new(SshErrorCode::Other, "Nothing to test.")), ..Default::default() },
        };
        let mut out = TestResult { effective: self.transport.effective(&rh).await.unwrap_or_default(), ..Default::default() };
        out.effective.retain(|k, _| matches!(k.as_str(), "hostname" | "user" | "port" | "proxyjump" | "identityfile" | "hostkeyalias"));
        if unsaved.is_none() && self.transport.connected(&rh.id) {
            // A fresh measurement: reconnect.
            self.transport.disconnect(&rh.id).await;
        }
        match self.ensure(&rh).await {
            Ok(latency) => {
                out.ok = true;
                out.latency_ms = Some(latency);
                out.facts = if unsaved.is_some() { None } else { self.facts(&rh.id) };
                if unsaved.is_some() {
                    // Ask once more for an unsaved host (not cached).
                    if let Ok(r) = transport::collect(&*self.transport, &rh, ExecRequest { op: RemoteOp::Facts, stdin: None }, OP_TIMEOUT).await {
                        out.facts = Some(remote::parse_facts(&String::from_utf8_lossy(&r.stdout)));
                    }
                }
            }
            Err(e) => out.error = Some(e),
        }
        if unsaved.is_some() {
            self.transport.disconnect(&rh.id).await;
            self.transient.lock().unwrap().remove(&rh.id);
        }
        out
    }

    /// Hosts of an ssh config that can be imported, with what `ssh -G` says
    /// (the user's `~/.ssh/config`, or `$PRISM_SSH_CONFIG`).
    pub async fn import_candidates(&self, config: Option<&Path>) -> Vec<serde_json::Value> {
        let path = config.map(Path::to_path_buf).or_else(prism_config::ssh::user_ssh_config_path);
        let Some(path) = path else { return Vec::new() };
        let cands = prism_config::ssh::import_candidates(&path);
        let have: HashSet<String> = self.hosts().values().filter_map(|h| h.alias.clone()).collect();
        let mut out = Vec::new();
        for c in cands {
            let rh = ResolvedHost::from_config("__import", &SshHost { alias: Some(c.alias.clone()), ..Default::default() });
            let eff = self.transport.effective(&rh).await.unwrap_or_default();
            out.push(serde_json::json!({
                "alias": c.alias,
                "hostname": eff.get("hostname").cloned().or(c.hostname),
                "user": eff.get("user").cloned().or(c.user),
                "port": eff.get("port").and_then(|p| p.parse::<u16>().ok()).or(c.port).unwrap_or(22),
                "proxy_jump": eff.get("proxyjump").filter(|j| j.as_str() != "none").cloned().or(c.proxy_jump),
                "already": have.contains(&c.alias),
                "file": c.file,
            }));
        }
        out
    }

    // ── Audit ───────────────────────────────────────────────────────────────

    /// Append to the audit log (when `[ssh] audit` is on).
    pub fn record(&self, e: AuditEntry) {
        if self.ssh_config().audit {
            self.audit.append(&e);
        }
    }

    /// A conversation was deleted: its backups go too (the audit log stays).
    pub fn forget_conversation(&self, conversation: &str) {
        self.backups.forget(conversation);
    }
}

#[cfg(test)]
mod tests {
    use super::fake::{FakeHost, FakeTransport};
    use super::*;

    fn cfg(hosts: &[(&str, SshHost)]) -> BTreeMap<String, SshHost> {
        hosts.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    fn web() -> SshHost {
        SshHost { alias: Some("web".into()), label: Some("Web".into()), ..Default::default() }
    }

    #[tokio::test]
    async fn host_key_prompt_is_asked_through_events_and_trusted_once() {
        let dir = tempfile::tempdir().unwrap();
        let fake = FakeTransport::new();
        let host = FakeHost { prompts: vec!["The authenticity of host 'web (10.0.0.5)' can't be established.\nED25519 key fingerprint is SHA256:abcdef.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?".into()], ..Default::default() };
        fake.add("web", host);
        let m = SshManager::new(dir.path(), fake.clone(), &SshConfig::default(), &cfg(&[("web", web())]));
        let mut ev = m.subscribe();
        // Answer the prompt as the UI would.
        let m2 = m.clone();
        let ui = tokio::spawn(async move {
            loop {
                match ev.recv().await.unwrap() {
                    SshEvent::SshPrompt { prompt } => {
                        assert_eq!(prompt.kind, SshPromptKind::HostKey);
                        assert_eq!(prompt.fingerprint.as_deref(), Some("SHA256:abcdef"));
                        assert_eq!((prompt.host_label.as_str(), prompt.key_type.as_deref()), ("Web", Some("ED25519")));
                        assert!(m2.answer_prompt(&prompt.request_id, Some("yes".into())));
                    }
                    SshEvent::SshStatus { status } if status.state == SshState::Connected => return status,
                    _ => {}
                }
            }
        });
        let st = m.connect("web").await.unwrap();
        assert_eq!(st.state, SshState::Connected);
        let seen = ui.await.unwrap();
        assert!(seen.latency_ms.is_some());
        assert_eq!(m.facts("web").unwrap().summary(), "Ubuntu 24.04 LTS x86_64, bash");
        assert!(dir.path().join("ssh/facts.json").exists());
        // Reconnecting asks nothing (the key is known now).
        m.disconnect("web").await;
        assert_eq!(m.status("web").state, SshState::Idle);
        m.connect("web").await.unwrap();
        assert_eq!(m.pending_prompts(), 0);
    }

    #[tokio::test]
    async fn a_cancelled_or_refused_key_fails_and_a_changed_key_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let fake = FakeTransport::new();
        let host = FakeHost { prompts: vec!["The authenticity of host 'web' can't be established.\nED25519 key fingerprint is SHA256:k.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?".into()], ..Default::default() };
        fake.add("web", host);
        let bad = FakeHost { fail: Some(classify::classify("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nOffending ED25519 key in /home/me/.ssh/known_hosts:3\nHost key verification failed.\n", Some(255)).unwrap()), ..Default::default() };
        fake.add("old", bad);
        let m = SshManager::new(dir.path(), fake.clone(), &SshConfig::default(), &cfg(&[("web", web()), ("old", SshHost { hostname: Some("old.example".into()), ..Default::default() })]));
        let mut ev = m.subscribe();
        let m2 = m.clone();
        tokio::spawn(async move {
            while let Ok(e) = ev.recv().await {
                if let SshEvent::SshPrompt { prompt } = e {
                    m2.answer_prompt(&prompt.request_id, None);
                }
            }
        });
        let e = m.connect("web").await.unwrap_err();
        assert_eq!(e.code, SshErrorCode::HostKeyUnknown);
        assert_eq!(m.status("web").state, SshState::Failed);
        let e = m.connect("old").await.unwrap_err();
        assert_eq!(e.code, SshErrorCode::HostKeyChanged);
        assert_eq!(e.known_hosts_line.as_deref(), Some("/home/me/.ssh/known_hosts:3"));
    }

    #[tokio::test]
    async fn lost_connections_turn_idle_and_reconnect_on_use() {
        let dir = tempfile::tempdir().unwrap();
        let fake = FakeTransport::new();
        fake.add("web", FakeHost::default().command("uptime", "up 3 days\n", 0));
        let m = SshManager::new(dir.path(), fake.clone(), &SshConfig::default(), &cfg(&[("web", web())]));
        m.connect("web").await.unwrap();
        fake.drop_connection("web");
        assert_eq!(m.status("web").state, SshState::Idle);
        let r = m.run("web", RemoteOp::Command { command: "uptime".into(), cwd: RemotePath::dir(""), login_shell: false, path: None, sudo: false }, None, OP_TIMEOUT).await.unwrap();
        assert_eq!(String::from_utf8_lossy(&r.stdout), "up 3 days\n");
        assert_eq!(m.status("web").state, SshState::Connected);
        // Removing the host from settings forgets it.
        m.set_config(&SshConfig::default(), &BTreeMap::new());
        assert!(m.statuses().is_empty());
    }

    #[tokio::test]
    async fn test_reports_facts_and_errors_and_leaves_unsaved_hosts_closed() {
        let dir = tempfile::tempdir().unwrap();
        let fake = FakeTransport::new();
        fake.add("web", FakeHost::default());
        let m = SshManager::new(dir.path(), fake.clone(), &SshConfig::default(), &cfg(&[("web", web())]));
        let r = m.test(Some("web"), None).await;
        assert!(r.ok && r.latency_ms.is_some(), "{r:?}");
        assert_eq!(r.facts.unwrap().os, "Linux");
        assert_eq!(r.effective["hostname"], "web");
        let bad = m.test(None, Some(&SshHost { hostname: Some("-oProxyCommand=x".into()), ..Default::default() })).await;
        assert!(!bad.ok && bad.error.is_some());
        let unknown = m.test(Some("nope"), None).await;
        assert!(!unknown.ok);
    }
}

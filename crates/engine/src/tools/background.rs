//! Background processes: commands the agent leaves running — dev servers,
//! watchers, long builds — while the conversation goes on. Modelled on Claude
//! Code's background Bash tasks (`run_in_background`, `TaskStop`, `/tasks`)
//! and Codex's background terminals (`/ps`):
//!
//! - `shell` with `background: true` starts one and returns at once with its
//!   id and its first lines; a foreground command that reaches its timeout is
//!   moved here instead of being killed (unless it is a `sleep`).
//! - [`ShellOutput`] reads what it printed since the agent last looked;
//!   [`ShellStop`] stops it. Neither needs approval.
//! - They outlive the turn (interrupting the agent leaves them running) and
//!   stop when the user stops them, the conversation is deleted or Prism
//!   quits. One a subagent started stops when that subagent finishes.
//! - Output is kept in memory, the newest [`RING_BYTES`] per process.
//!   Every state change is broadcast ([`Background::subscribe`]) so the UI
//!   can show it; the UI reads the output on demand.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use prism_protocol::{ApprovalKind, BackgroundJob, BackgroundStatus};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use super::util::parse_args;
use super::{Tool, ToolContext, ToolError, ToolOutput};

/// Output kept per background process (the newest bytes).
pub const RING_BYTES: usize = 1024 * 1024;
/// Background processes one conversation may have running at once.
pub const MAX_RUNNING: usize = 8;
/// Most new output `shell_output` returns at a time (the newest part).
pub const READ_LIMIT: usize = 12 * 1024;
/// How long a stopped process gets to exit before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(3);

/// Where a tool call runs, for background processes: the conversation shown
/// to the user, and the run that owns them (the conversation itself, or a
/// subagent of it).
#[derive(Clone)]
pub struct BackgroundScope {
    pub jobs: Arc<Background>,
    pub conversation: String,
    pub owner: String,
    pub call_id: Option<String>,
}

impl BackgroundScope {
    fn by_subagent(&self) -> bool {
        self.owner != self.conversation
    }
}

// ── Output ──────────────────────────────────────────────────────────────────

/// A process's output. `Head` keeps the first `cap` bytes (a foreground
/// command: its result shows how it started); `Tail` keeps the newest (a
/// background one).
#[derive(Debug)]
pub struct Output {
    buf: Vec<u8>,
    /// Bytes dropped before `buf[0]` (tail mode).
    start: u64,
    /// Bytes not kept after the cap (head mode).
    dropped: u64,
    cap: usize,
    tail: bool,
    url: Option<String>,
    url_at: Option<Instant>,
    /// The end of the last chunk, so an address split across chunks is found.
    carry: String,
}

impl Output {
    pub fn head(cap: usize) -> Self {
        Self { buf: Vec::new(), start: 0, dropped: 0, cap, tail: false, url: None, url_at: None, carry: String::new() }
    }

    pub fn tail(cap: usize) -> Self {
        Self { tail: true, ..Self::head(cap) }
    }

    pub fn push(&mut self, data: &[u8]) {
        if self.url.is_none() {
            let text = format!("{}{}", self.carry, String::from_utf8_lossy(data));
            let found = find_local_url(&text);
            if found.is_some() && self.url.is_none() {
                self.url_at = Some(Instant::now());
            }
            self.url = found;
            let keep = text.char_indices().rev().nth(199).map(|(i, _)| i).unwrap_or(0);
            self.carry = text[keep..].to_string();
        }
        if self.tail {
            self.buf.extend_from_slice(data);
            if self.buf.len() > self.cap {
                // Drop a little more than needed, so this doesn't run on every chunk.
                let cut = (self.buf.len() - self.cap + self.cap / 8).min(self.buf.len());
                self.buf.drain(..cut);
                self.start += cut as u64;
            }
        } else {
            let take = self.cap.saturating_sub(self.buf.len()).min(data.len());
            self.buf.extend_from_slice(&data[..take]);
            self.dropped += (data.len() - take) as u64;
        }
    }

    /// From now on keep the newest bytes (a foreground command moved to the background).
    pub fn into_tail(&mut self, cap: usize) {
        self.tail = true;
        self.cap = cap;
    }

    /// Total bytes written so far.
    pub fn total(&self) -> u64 {
        self.start + self.buf.len() as u64 + self.dropped
    }

    /// Bytes not kept in head mode.
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub fn url(&self) -> Option<&str> {
        self.url.as_deref()
    }

    /// When it printed its address (a start may be worth waiting a moment
    /// longer, until it exited or has settled).
    pub fn url_at(&self) -> Option<Instant> {
        self.url_at
    }

    /// Everything kept, as text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.buf).into_owned()
    }

    /// Text written at or after `from` (absolute offset), at most `max` bytes
    /// (the newest), cleaned of terminal escapes. Returns (text, end offset,
    /// bytes skipped because they were dropped or over `max`).
    pub fn read_from(&self, from: u64, max: usize) -> (String, u64, u64) {
        let end = self.start + self.buf.len() as u64;
        let mut skipped = self.start.saturating_sub(from);
        let mut at = from.max(self.start).min(end);
        if (end - at) as usize > max {
            skipped += end - at - max as u64;
            at = end - max as u64;
        }
        let slice = &self.buf[(at - self.start) as usize..];
        (clean(&String::from_utf8_lossy(slice)), end, skipped)
    }

    /// The last `n` non-empty lines.
    pub fn last_lines(&self, n: usize) -> Vec<String> {
        let from = self.buf.len().saturating_sub(16 * 1024);
        let text = clean(&String::from_utf8_lossy(&self.buf[from..]));
        let mut out: Vec<String> = text
            .lines()
            .map(|l| l.rsplit('\r').next().unwrap_or(l).trim_end())
            .filter(|l| !l.trim().is_empty())
            .rev()
            .take(n)
            .map(|l| l.chars().take(300).collect())
            .collect();
        out.reverse();
        out
    }
}

/// Text without terminal colour / cursor escapes.
pub fn clean(s: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]").unwrap());
    re.replace_all(s, "").into_owned()
}

/// The first local address in `text` (`http://localhost:5173/`): what a dev
/// server prints when it is ready. `0.0.0.0` becomes `localhost`.
pub fn find_local_url(text: &str) -> Option<String> {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r#"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[A-Za-z0-9-]+\.local|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3})(?::\d{2,5})?(?:/[^\s"'<>)\]\x1b]*)?"#).unwrap()
    });
    let text = clean(text);
    re.find(&text).map(|m| {
        m.as_str()
            .trim_end_matches(['.', ',', ';', ':'])
            .replacen("://0.0.0.0", "://localhost", 1)
            .replacen("://[::]", "://localhost", 1)
    })
}

// ── Jobs ────────────────────────────────────────────────────────────────────

struct Job {
    id: String,
    conversation: String,
    owner: String,
    call_id: Option<String>,
    command: String,
    cwd: String,
    pid: Option<u32>,
    started_at: String,
    started: Instant,
    status: BackgroundStatus,
    exit_code: Option<i32>,
    ended_at: Option<String>,
    out: Arc<Mutex<Output>>,
    /// Where the agent last read up to.
    model_read: u64,
    stop: CancellationToken,
    url_sent: bool,
    by_subagent: bool,
    /// SSH host id of a remote job (its `pid` is then on the host, learned
    /// once the command reports it, and never signalled locally).
    host: Option<String>,
    remote_pid: Option<Arc<OnceLock<u32>>>,
}

impl Job {
    /// The process Prism may signal itself (a local job's group leader).
    fn local_pid(&self) -> Option<u32> {
        if self.host.is_some() {
            None
        } else {
            self.pid
        }
    }

    fn info(&self) -> BackgroundJob {
        let out = self.out.lock().unwrap();
        BackgroundJob {
            id: self.id.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            pid: self.remote_pid.as_ref().and_then(|p| p.get().copied()).or(self.pid),
            status: self.status,
            exit_code: self.exit_code,
            started_at: self.started_at.clone(),
            ended_at: self.ended_at.clone(),
            url: out.url().map(str::to_string),
            tail: out.last_lines(3),
            output_bytes: out.total(),
            call_id: self.call_id.clone(),
            by_subagent: self.by_subagent,
            host: self.host.clone(),
        }
    }
}

/// Output read for the UI.
#[derive(Debug, Clone, serde::Serialize)]
pub struct OutputChunk {
    pub text: String,
    /// Offset to ask from next time.
    pub next: u64,
    /// Bytes no longer kept (or over the limit) before `text`.
    pub skipped: u64,
    pub job: BackgroundJob,
}

/// How a background job ends: resolves with its final state once it ended
/// by itself or (after its stop token fired) was stopped.
pub type Watch = Pin<Box<dyn Future<Output = (BackgroundStatus, Option<i32>)> + Send>>;

/// What a new background job starts with (see [`Background::adopt_with`]).
pub struct JobStart<'a> {
    pub command: &'a str,
    pub cwd: &'a str,
    pub out: Arc<Mutex<Output>>,
    /// Output the agent has already seen (a foreground command moved here).
    pub model_read: u64,
    /// The local process (its group is signalled on stop / at quit).
    pub pid: Option<u32>,
    /// SSH host id of a remote job.
    pub host: Option<String>,
    /// A remote job's pid on the host, once known.
    pub remote_pid: Option<Arc<OnceLock<u32>>>,
}

/// Every background process of the app.
pub struct Background {
    jobs: Mutex<Vec<Job>>,
    seq: AtomicU64,
    tx: broadcast::Sender<(String, BackgroundJob)>,
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn ago(since: Instant) -> String {
    fmt_secs(since.elapsed().as_secs())
}

fn fmt_secs(s: u64) -> String {
    if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m {}s", s / 60, s % 60)
    } else {
        format!("{}h {}m", s / 3600, (s % 3600) / 60)
    }
}

#[cfg(unix)]
fn signal_group(pid: u32, sig: i32) {
    // Negative pid: the whole process group (the command is a group leader).
    unsafe {
        libc::kill(-(pid as i32), sig);
    }
}

impl Background {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { jobs: Mutex::new(Vec::new()), seq: AtomicU64::new(0), tx: broadcast::channel(256).0 })
    }

    /// (conversation id, job) on every change.
    pub fn subscribe(&self) -> broadcast::Receiver<(String, BackgroundJob)> {
        self.tx.subscribe()
    }

    fn send(&self, j: &Job) {
        let _ = self.tx.send((j.conversation.clone(), j.info()));
    }

    /// Jobs of a conversation (all when `None`), oldest first.
    pub fn list(&self, conversation: Option<&str>) -> Vec<BackgroundJob> {
        self.jobs.lock().unwrap().iter().filter(|j| conversation.is_none_or(|c| j.conversation == c)).map(Job::info).collect()
    }

    pub fn info(&self, id: &str) -> Option<BackgroundJob> {
        self.jobs.lock().unwrap().iter().find(|j| j.id == id).map(Job::info)
    }

    /// Conversation a job belongs to.
    pub fn conversation_of(&self, id: &str) -> Option<String> {
        self.jobs.lock().unwrap().iter().find(|j| j.id == id).map(|j| j.conversation.clone())
    }

    pub fn running(&self, conversation: &str) -> usize {
        self.jobs.lock().unwrap().iter().filter(|j| j.conversation == conversation && j.status == BackgroundStatus::Running).count()
    }

    /// Output from `from` (for the UI).
    pub fn output(&self, id: &str, from: u64, max: usize) -> Option<OutputChunk> {
        let jobs = self.jobs.lock().unwrap();
        let j = jobs.iter().find(|j| j.id == id)?;
        let (text, next, skipped) = j.out.lock().unwrap().read_from(from, max);
        Some(OutputChunk { text, next, skipped, job: j.info() })
    }

    /// What the agent hasn't read yet; marks it read.
    pub(crate) fn read_for_model(&self, id: &str, max: usize) -> Option<(String, u64, BackgroundJob, String)> {
        let mut jobs = self.jobs.lock().unwrap();
        let j = jobs.iter_mut().find(|j| j.id == id)?;
        let (text, next, skipped) = j.out.lock().unwrap().read_from(j.model_read, max);
        j.model_read = next;
        let age = ago(j.started);
        Some((text, skipped, j.info(), age))
    }

    /// Take over a started process: watch it until it ends or is stopped.
    pub(crate) fn adopt(self: &Arc<Self>, scope: &BackgroundScope, command: &str, cwd: &str, mut child: tokio::process::Child, out: Arc<Mutex<Output>>, model_read: u64) -> String {
        let pid = child.id();
        let start = JobStart { command, cwd, out, model_read, pid, host: None, remote_pid: None };
        self.adopt_with(scope, start, move |stop| {
            Box::pin(async move {
                tokio::select! {
                    st = child.wait() => match st {
                        Ok(s) => (BackgroundStatus::Exited, s.code()),
                        Err(_) => (BackgroundStatus::Failed, None),
                    },
                    _ = stop.cancelled() => {
                        #[cfg(unix)]
                        if let Some(p) = pid {
                            signal_group(p, libc::SIGTERM);
                        }
                        #[cfg(not(unix))]
                        let _ = child.start_kill();
                        if tokio::time::timeout(STOP_GRACE, child.wait()).await.is_err() {
                            #[cfg(unix)]
                            if let Some(p) = pid {
                                signal_group(p, libc::SIGKILL);
                            }
                            let _ = child.start_kill();
                            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                        }
                        (BackgroundStatus::Stopped, None)
                    }
                }
            })
        })
    }

    /// Take over a job whose end `watch` reports: it gets the job's stop
    /// token, and resolves when the process ended or was stopped. Remote
    /// jobs (`ssh_exec`) come in this way.
    pub(crate) fn adopt_with<F>(self: &Arc<Self>, scope: &BackgroundScope, start: JobStart<'_>, watch: F) -> String
    where
        F: FnOnce(CancellationToken) -> Watch,
    {
        let n = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let id = format!("bg{n}");
        let stop = CancellationToken::new();
        {
            let job = Job {
                id: id.clone(),
                conversation: scope.conversation.clone(),
                owner: scope.owner.clone(),
                call_id: scope.call_id.clone(),
                command: start.command.to_string(),
                cwd: start.cwd.to_string(),
                pid: start.pid,
                started_at: now(),
                started: Instant::now(),
                status: BackgroundStatus::Running,
                exit_code: None,
                ended_at: None,
                out: start.out.clone(),
                model_read: start.model_read,
                stop: stop.clone(),
                url_sent: false,
                by_subagent: scope.by_subagent(),
                host: start.host,
                remote_pid: start.remote_pid,
            };
            self.send(&job);
            self.jobs.lock().unwrap().push(job);
        }
        let me = Arc::clone(self);
        let jid = id.clone();
        let mut ended = watch(stop);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(500));
            let (status, code) = loop {
                tokio::select! {
                    r = &mut ended => break r,
                    _ = tick.tick() => me.url_check(&jid),
                }
            };
            me.url_check(&jid);
            let mut jobs = me.jobs.lock().unwrap();
            if let Some(j) = jobs.iter_mut().find(|j| j.id == jid) {
                j.status = status;
                j.exit_code = code;
                j.ended_at = Some(now());
                me.send(j);
            }
        });
        id
    }

    /// Tell the UI once a job has printed its address.
    fn url_check(&self, id: &str) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(j) = jobs.iter_mut().find(|j| j.id == id && !j.url_sent) {
            if j.out.lock().unwrap().url().is_some() {
                j.url_sent = true;
                self.send(j);
            }
        }
    }

    fn request_stop(&self, pick: impl Fn(&Job) -> bool) -> Vec<String> {
        let jobs = self.jobs.lock().unwrap();
        jobs.iter()
            .filter(|j| j.status == BackgroundStatus::Running && pick(j))
            .map(|j| {
                j.stop.cancel();
                j.id.clone()
            })
            .collect()
    }

    /// Wait (at most `limit`) until none of `ids` is running.
    async fn wait_ended(&self, ids: &[String], limit: Duration) {
        let until = Instant::now() + limit;
        while Instant::now() < until {
            let running = self.jobs.lock().unwrap().iter().any(|j| ids.contains(&j.id) && j.status == BackgroundStatus::Running);
            if !running {
                return;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    /// Stop one job and wait for it to end.
    pub async fn stop(&self, id: &str) -> Option<BackgroundJob> {
        let ids = self.request_stop(|j| j.id == id);
        self.wait_ended(&ids, STOP_GRACE + Duration::from_secs(3)).await;
        self.info(id)
    }

    /// Stop every job a run (a subagent) started.
    pub async fn stop_owner(&self, owner: &str) {
        let ids = self.request_stop(|j| j.owner == owner);
        self.wait_ended(&ids, STOP_GRACE + Duration::from_secs(3)).await;
    }

    /// Stop every job of a conversation.
    pub async fn stop_conversation(&self, conversation: &str) {
        let ids = self.request_stop(|j| j.conversation == conversation);
        self.wait_ended(&ids, STOP_GRACE + Duration::from_secs(3)).await;
    }

    /// Stop a deleted conversation's jobs and forget them (without waiting).
    pub fn forget_conversation(self: &Arc<Self>, conversation: &str) {
        self.request_stop(|j| j.conversation == conversation);
        let me = Arc::clone(self);
        let conv = conversation.to_string();
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(async move {
                tokio::time::sleep(STOP_GRACE + Duration::from_secs(3)).await;
                me.jobs.lock().unwrap().retain(|j| j.conversation != conv || j.status == BackgroundStatus::Running);
            });
        }
    }

    /// Prism is quitting: stop everything, kill what doesn't stop in `grace`.
    pub async fn stop_all(&self, grace: Duration) {
        let ids = self.request_stop(|_| true);
        self.wait_ended(&ids, grace).await;
        #[cfg(unix)]
        for j in self.jobs.lock().unwrap().iter().filter(|j| j.status == BackgroundStatus::Running) {
            if let Some(p) = j.local_pid() {
                signal_group(p, libc::SIGKILL);
            }
        }
    }
}

fn status_line(j: &BackgroundJob, age: &str) -> String {
    let state = match j.status {
        BackgroundStatus::Running => format!("running for {age}"),
        BackgroundStatus::Exited => match j.exit_code {
            Some(c) => format!("exited with code {c}"),
            None => "exited (killed by a signal)".into(),
        },
        BackgroundStatus::Stopped => "stopped".into(),
        BackgroundStatus::Failed => "lost (its exit could not be read)".into(),
    };
    let url = j.url.as_deref().map(|u| format!("\nAddress: {u}")).unwrap_or_default();
    format!("{} · {state} · {}{url}", j.id, j.command)
}

// ── Tools ───────────────────────────────────────────────────────────────────

fn scope(ctx: &ToolContext) -> Result<&BackgroundScope, ToolError> {
    ctx.background.as_ref().ok_or_else(|| ToolError::Failed("background processes are not available here".into()))
}

/// A job of this conversation, or a helpful error listing the others.
fn own(s: &BackgroundScope, id: &str) -> Result<(), ToolOutput> {
    if s.jobs.conversation_of(id).as_deref() == Some(s.conversation.as_str()) {
        return Ok(());
    }
    let ids: Vec<String> = s.jobs.list(Some(&s.conversation)).into_iter().map(|j| j.id).collect();
    Err(ToolOutput::err(if ids.is_empty() {
        format!("No background process '{id}': this conversation has none.")
    } else {
        format!("No background process '{id}' in this conversation. Its processes: {}.", ids.join(", "))
    }))
}

#[derive(Deserialize)]
struct IdArg {
    #[serde(default)]
    id: Option<String>,
}

/// `shell_output`: what a background process printed since the last look,
/// or the list of this conversation's processes.
pub struct ShellOutput;

#[async_trait]
impl Tool for ShellOutput {
    fn name(&self) -> &str {
        "shell_output"
    }
    fn description(&self) -> &str {
        "Read a background process started with `shell` (background: true, or moved there at its timeout): its state \
         and what it printed since you last read it (the newest 12 KB at most). Without `id`, lists this conversation's \
         background processes with their state and last lines. Use it to check that a server started, see request logs \
         or errors, or wait for a build in the background to finish."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "The process id from shell's result, e.g. \"bg1\". Leave out to list them all."}
            },
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        unreachable!("read-only")
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: IdArg = parse_args(&args)?;
        let s = scope(ctx)?;
        let Some(id) = a.id.filter(|i| !i.trim().is_empty()) else {
            let list = s.jobs.list(Some(&s.conversation));
            if list.is_empty() {
                return Ok(ToolOutput::ok("This conversation has no background processes."));
            }
            let mut out = String::from("Background processes of this conversation:\n");
            for j in list {
                let age = chrono::DateTime::parse_from_rfc3339(&j.started_at)
                    .map(|t| fmt_secs((chrono::Utc::now() - t.with_timezone(&chrono::Utc)).num_seconds().max(0) as u64))
                    .unwrap_or_default();
                out.push_str(&format!("- {}\n", status_line(&j, &age).replace('\n', "\n  ")));
                for l in &j.tail {
                    out.push_str(&format!("    | {l}\n"));
                }
            }
            return Ok(ToolOutput::ok(out.trim_end()));
        };
        let id = id.trim().to_string();
        if let Err(e) = own(s, &id) {
            return Ok(e);
        }
        let Some((text, skipped, job, age)) = s.jobs.read_for_model(&id, READ_LIMIT) else {
            return Ok(ToolOutput::err(format!("No background process '{id}'.")));
        };
        let mut out = status_line(&job, &age);
        if text.trim().is_empty() {
            out.push_str("\n(no new output since the last read)");
        } else {
            if skipped > 0 {
                out.push_str(&format!("\n[{skipped} earlier bytes not shown]"));
            }
            out.push_str("\n--- new output ---\n");
            out.push_str(text.trim_end());
        }
        Ok(ToolOutput::ok(out))
    }
}

/// `shell_stop`: stop a background process (its whole process group).
pub struct ShellStop;

#[async_trait]
impl Tool for ShellStop {
    fn name(&self) -> &str {
        "shell_stop"
    }
    fn description(&self) -> &str {
        "Stop a background process this conversation started (`id` from shell's result): its whole process tree gets \
         SIGTERM, then SIGKILL after 3 seconds. Stop servers and watchers you no longer need, for example before \
         starting them again on the same port."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "The process id, e.g. \"bg1\"."}
            },
            "required": ["id"],
            "additionalProperties": false
        })
    }
    /// It only ends a process the agent itself started: no approval, as Claude Code's TaskStop.
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _: &serde_json::Value, _: &ToolContext) -> Result<ApprovalKind, ToolError> {
        unreachable!("read-only")
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: IdArg = parse_args(&args)?;
        let s = scope(ctx)?;
        let id = a.id.unwrap_or_default().trim().to_string();
        if id.is_empty() {
            return Err(ToolError::InvalidArgs("missing `id`".into()));
        }
        if let Err(e) = own(s, &id) {
            return Ok(e);
        }
        let before = s.jobs.info(&id);
        if let Some(b) = before.as_ref().filter(|b| b.status != BackgroundStatus::Running) {
            return Ok(ToolOutput::ok(format!("{} had already ended: {}", b.id, status_line(b, ""))));
        }
        let Some(j) = s.jobs.stop(&id).await else {
            return Ok(ToolOutput::err(format!("No background process '{id}'.")));
        };
        let mut out = format!("Stopped {} ({}).", j.id, j.command);
        if j.status == BackgroundStatus::Running {
            out = format!("Asked {} to stop, but it is still running.", j.id);
        }
        if !j.tail.is_empty() {
            out.push_str("\nLast output:\n");
            out.push_str(&j.tail.join("\n"));
        }
        Ok(ToolOutput::ok(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_output_keeps_the_newest_and_counts_offsets() {
        let mut o = Output::tail(16);
        o.push(b"0123456789");
        o.push(b"abcdefghij");
        assert_eq!(o.total(), 20);
        let (t, next, skipped) = o.read_from(0, 100);
        assert_eq!(next, 20);
        assert!(skipped > 0);
        assert!(t.ends_with("abcdefghij"));
        let (t, _, skipped) = o.read_from(18, 100);
        assert_eq!((t.as_str(), skipped), ("ij", 0));
        let (t, _, skipped) = o.read_from(10, 4);
        assert_eq!((t.as_str(), skipped), ("ghij", 6));
    }

    #[test]
    fn head_output_keeps_the_first() {
        let mut o = Output::head(4);
        o.push(b"abcdef");
        assert_eq!((o.text().as_str(), o.dropped()), ("abcd", 2));
    }

    #[test]
    fn local_addresses_are_found() {
        assert_eq!(find_local_url("  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m").as_deref(), Some("http://localhost:5173/"));
        assert_eq!(find_local_url("Listening on http://0.0.0.0:8000.").as_deref(), Some("http://localhost:8000"));
        assert_eq!(find_local_url("ready - started server on 127.0.0.1:3000, url: http://127.0.0.1:3000").as_deref(), Some("http://127.0.0.1:3000"));
        assert_eq!(find_local_url("Network: http://192.168.1.20:5173/").as_deref(), Some("http://192.168.1.20:5173/"));
        assert_eq!(find_local_url("see https://example.com/docs"), None);
        // Split across two chunks.
        let mut o = Output::tail(1024);
        o.push(b"Local: http://local");
        assert!(o.url().is_none());
        o.push(b"host:4321/\n");
        assert_eq!(o.url(), Some("http://localhost:4321/"));
    }

    #[test]
    fn last_lines_skip_blanks_and_escapes() {
        let mut o = Output::tail(1024);
        o.push(b"one\n\n\x1b[32mtwo\x1b[0m\nprogress 10%\rprogress 100%\n\n");
        assert_eq!(o.last_lines(3), ["one", "two", "progress 100%"]);
    }
}

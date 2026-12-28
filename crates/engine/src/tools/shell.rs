//! `shell`: run a shell command in the workspace.
//!
//! Unix: `$SHELL -lc` when it is zsh or bash, else `/bin/sh -c`; the child gets
//! its own process group so the whole tree is killed on timeout/cancel.
//! Windows: `cmd /C`.
//! Output is stdout and stderr interleaved (chunk-wise), capped at
//! [`MAX_CAPTURE_BYTES`].
//!
//! `background: true` leaves the command running (a dev server, a watcher):
//! the call returns after its first lines with an id for `shell_output` and
//! `shell_stop` (see [`super::background`]). A foreground command that reaches
//! its timeout is moved to the background too, unless it is a `sleep`.
//!
//! With [`ToolContext::sandbox`] set the command (foreground or background)
//! runs inside the OS sandbox ([`crate::sandbox`]); when it fails the way a
//! sandbox denial does, the result says so in `sandbox_denied`.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt};

use super::background::{Output, BackgroundScope, RING_BYTES};
use super::util::{canonical_root, display_rel, parse_args, resolve_in_workspace};
use super::{Tool, ToolContext, ToolError, ToolOutput};
use crate::sandbox::SandboxPolicy;

/// Maximum captured output (bytes); the rest is drained and dropped.
pub const MAX_CAPTURE_BYTES: usize = 1024 * 1024;
/// Upper bound for a model-requested timeout.
pub const MAX_TIMEOUT_SECS: u64 = 3600;
/// How long a background start waits for the first lines (less when the
/// command exits or prints its address).
pub const BACKGROUND_WAIT: Duration = Duration::from_secs(3);

pub struct Shell;

#[derive(Deserialize)]
struct Args {
    command: String,
    #[serde(default)]
    timeout_secs: Option<u64>,
    #[serde(default)]
    workdir: Option<String>,
    #[serde(default)]
    background: bool,
}

async fn pump<R: AsyncRead + Unpin>(mut r: R, cap: Arc<Mutex<Output>>) {
    let mut chunk = [0u8; 8192];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => cap.lock().unwrap().push(&chunk[..n]),
        }
    }
}

/// The shell and its arguments for `command`.
fn shell_argv(command: &str) -> Vec<std::ffi::OsString> {
    #[cfg(windows)]
    {
        vec!["cmd".into(), "/C".into(), command.into()]
    }
    #[cfg(not(windows))]
    {
        let user_shell = std::env::var("SHELL").ok().filter(|s| {
            let name = std::path::Path::new(s).file_name().and_then(|n| n.to_str()).unwrap_or("");
            (name == "zsh" || name == "bash") && std::path::Path::new(s).exists()
        });
        match user_shell {
            Some(sh) if is_zsh(&sh) => {
                let mut argv: Vec<std::ffi::OsString> = vec![sh.into()];
                argv.extend(ZSH_LIKE_BASH.iter().map(Into::into));
                argv.extend(["-lc".into(), command.into()]);
                argv
            }
            Some(sh) => vec![sh.into(), "-lc".into(), command.into()],
            None => vec!["/bin/sh".into(), "-c".into(), command.into()],
        }
    }
}

/// zsh options that make it read commands the way bash does, as models write
/// them. Without them zsh stops the whole command line at `echo ===` ("==
/// not found": `=word` expands to a program's path), at `[ "$a" == b ]`, and
/// at a glob that matches nothing ("no matches found") — the commands after
/// them never run.
#[cfg(not(windows))]
const ZSH_LIKE_BASH: [&str; 4] = ["-o", "NO_EQUALS", "-o", "NO_NOMATCH"];

#[cfg(not(windows))]
fn is_zsh(shell: &str) -> bool {
    std::path::Path::new(shell).file_name().and_then(|n| n.to_str()) == Some("zsh")
}

/// The shell `shell` commands run in, for the system prompt: the user's zsh
/// or bash (as a login shell), else `/bin/sh`.
pub fn shell_label() -> String {
    #[cfg(windows)]
    {
        "cmd.exe".into()
    }
    #[cfg(not(windows))]
    {
        let argv = shell_argv("");
        let sh = argv[0].to_string_lossy().into_owned();
        if is_zsh(&sh) {
            format!("{sh} (with bash-style globbing: a glob that matches nothing is passed on as is, and `=word` is not expanded)")
        } else {
            sh
        }
    }
}

/// The process for `command`, inside `sandbox` when one is given (and this
/// system has a sandbox).
fn shell_command(command: &str, sandbox: Option<&SandboxPolicy>) -> tokio::process::Command {
    let mut argv = shell_argv(command);
    let backend = sandbox.and_then(|p| crate::sandbox::backend().map(|b| (b, p)));
    if let Some((b, policy)) = backend {
        argv = b.wrap(policy, argv);
    }
    let mut c = tokio::process::Command::new(&argv[0]);
    c.args(&argv[1..]);
    if let Some((b, policy)) = backend {
        c.env("PRISM_SANDBOX", b.name());
        if !policy.network {
            c.env("PRISM_SANDBOX_NETWORK_DISABLED", "1");
        }
    }
    #[cfg(unix)]
    c.process_group(0);
    c
}

#[cfg(unix)]
fn kill_tree(child: &tokio::process::Child) {
    if let Some(pid) = child.id() {
        // Negative pid: whole process group (we made the child a group leader).
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn kill_tree(_child: &tokio::process::Child) {}

enum Outcome {
    Exited(std::process::ExitStatus),
    TimedOut,
    Cancelled,
}

impl Shell {
    fn resolve_workdir(ctx: &ToolContext, workdir: Option<&str>) -> Result<PathBuf, ToolError> {
        let dir = resolve_in_workspace(&ctx.cwd, workdir.unwrap_or("."))?;
        if !dir.is_dir() {
            return Err(ToolError::InvalidArgs(format!("workdir {} is not a directory", workdir.unwrap_or("."))));
        }
        Ok(dir)
    }
}

#[async_trait]
impl Tool for Shell {
    fn name(&self) -> &str {
        "shell"
    }
    fn description(&self) -> &str {
        "Run a shell command in the workspace and return its combined stdout/stderr and exit code. \
         The command runs non-interactively (no stdin; do not start editors, pagers or prompts) in the \
         workspace root, or in `workdir` (a subdirectory). Use it to build, run tests, use git, or run \
         project scripts. Prefer read_file/list_dir/grep for reading and searching files, and apply_patch \
         for editing. \
         For commands that keep running — dev servers, watchers, long builds — set `background: true`: \
         the call returns after the first few seconds with an id; read later output with shell_output and \
         stop it with shell_stop. Background processes keep running after your turn, until stopped. \
         A foreground command that reaches `timeout_secs` (default 120) is moved to the background \
         instead of being killed, unless it is a `sleep`. Don't add `&` or `nohup` yourself. \
         Avoid chaining with ;, && or pipes unless needed: simple commands are more likely to be approved. \
         For SSH hosts attached to the conversation use the ssh_* tools: ssh, scp and rsync to a host from here \
         always wait for the user's approval."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The command line to run, e.g. \"cargo test\"."},
                "timeout_secs": {"type": "integer", "minimum": 1, "description": "Kill the command after this many seconds (default 120)."},
                "workdir": {"type": "string", "description": "Working directory relative to the workspace root. Default \".\"."},
                "background": {"type": "boolean", "description": "Leave the command running in the background (dev servers, watchers). Default false."}
            },
            "required": ["command"],
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let a: Args = parse_args(args)?;
        let dir = Self::resolve_workdir(ctx, a.workdir.as_deref())?;
        let ssh = crate::policy::reaches_host(&a.command);
        Ok(ApprovalKind::Command { command: a.command, cwd: dir.to_string_lossy().into_owned(), sandbox_denied: None, always: vec![], ssh })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        if a.command.trim().is_empty() {
            return Err(ToolError::InvalidArgs("empty command".into()));
        }
        // Defense in depth: the agent loop already consults the policy.
        if let Some(reason) = crate::policy::denied_reason(&a.command, &ctx.shell_rules) {
            return Ok(ToolOutput::err(format!("Rejected by policy: {}", crate::policy::refusal_message(&reason))));
        }
        let dir = Self::resolve_workdir(ctx, a.workdir.as_deref())?;
        let timeout_secs = a.timeout_secs.unwrap_or(ctx.shell_rules.timeout_secs).clamp(1, MAX_TIMEOUT_SECS);
        if a.background {
            let Some(scope) = ctx.background.as_ref() else {
                return Ok(ToolOutput::err("Background processes are not available here; run the command without `background`."));
            };
            let running = scope.jobs.running(&scope.conversation);
            if running >= super::background::MAX_RUNNING {
                return Ok(ToolOutput::err(format!(
                    "{running} background processes are already running in this conversation. Stop one with shell_stop first (list them with shell_output)."
                )));
            }
        }

        let sandbox = ctx.sandbox.as_deref().filter(|_| crate::sandbox::backend().is_some());
        let mut cmd = shell_command(&a.command, sandbox);
        cmd.current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("PAGER", "cat")
            .env("GIT_PAGER", "cat")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("NO_COLOR", "1")
            .env("TERM", "dumb");
        let mut child = cmd.spawn().map_err(|e| ToolError::Failed(format!("failed to start shell: {e}")))?;

        let cap = Arc::new(Mutex::new(if a.background { Output::tail(RING_BYTES) } else { Output::head(MAX_CAPTURE_BYTES) }));
        let mut readers = Vec::new();
        if let Some(out) = child.stdout.take() {
            readers.push(tokio::spawn(pump(out, cap.clone())));
        }
        if let Some(err) = child.stderr.take() {
            readers.push(tokio::spawn(pump(err, cap.clone())));
        }
        let root = canonical_root(&ctx.cwd)?;
        let where_ = display_rel(&root, &dir);

        if a.background {
            let scope = ctx.background.as_ref().expect("checked above");
            return Ok(start_background(scope, &a.command, &dir, &where_, child, cap, sandbox).await);
        }

        let started = std::time::Instant::now();
        let outcome = tokio::select! {
            st = child.wait() => match st {
                Ok(s) => Outcome::Exited(s),
                Err(e) => return Err(ToolError::Failed(format!("wait failed: {e}"))),
            },
            _ = tokio::time::sleep(Duration::from_secs(timeout_secs)) => Outcome::TimedOut,
            _ = ctx.cancel.cancelled() => Outcome::Cancelled,
        };
        // At its timeout a command moves to the background instead (like Claude
        // Code), unless it is a sleep or background processes aren't available.
        if let (Outcome::TimedOut, Some(scope)) = (&outcome, ctx.background.as_ref()) {
            let sleep = a.command.trim_start().starts_with("sleep ");
            if !sleep && scope.jobs.running(&scope.conversation) < super::background::MAX_RUNNING {
                return Ok(move_to_background(scope, &a.command, &dir, &where_, child, cap, timeout_secs));
            }
        }
        if !matches!(outcome, Outcome::Exited(_)) {
            kill_tree(&child);
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
        }
        // Background processes may keep the pipes open; don't wait forever.
        for r in readers {
            let abort = r.abort_handle();
            if tokio::time::timeout(Duration::from_secs(2), r).await.is_err() {
                abort.abort();
            }
        }
        if let Outcome::Cancelled = outcome {
            return Err(ToolError::Cancelled);
        }

        let (mut out, dropped) = {
            let c = cap.lock().unwrap();
            (c.text(), c.dropped())
        };
        if dropped > 0 {
            out.push_str(&format!("\n[output capped: {dropped} more bytes not captured]"));
        }
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        let elapsed = started.elapsed().as_secs_f64();
        match outcome {
            Outcome::Exited(status) => {
                let code = status.code();
                let footer = match code {
                    Some(c) => format!("[exit code: {c}; {elapsed:.1}s"),
                    None => format!("[terminated by signal; {elapsed:.1}s"),
                };
                let footer = if where_ == "." { format!("{footer}]") } else { format!("{footer}; in {where_}]") };
                if out.is_empty() {
                    out.push_str("(no output)\n");
                }
                let denied = sandbox.and_then(|p| crate::sandbox::denial(&out, code, p.network));
                out.push_str(&footer);
                let mut result = if code == Some(0) { ToolOutput::ok(out) } else { ToolOutput::err(out) };
                result.sandbox_denied = denied;
                Ok(result)
            }
            Outcome::TimedOut => {
                out.push_str(&format!("[timed out after {timeout_secs}s; process killed]"));
                Ok(ToolOutput::err(out))
            }
            Outcome::Cancelled => unreachable!(),
        }
    }
}

/// Where a command runs, for its result (`in web`).
fn in_dir(where_: &str) -> String {
    if where_ == "." { String::new() } else { format!(" in {where_}") }
}

/// The output so far, for a background start's result.
fn so_far(text: &str) -> String {
    let t = super::background::clean(text);
    let t = t.trim_end();
    if t.is_empty() {
        "(no output yet)".into()
    } else if t.len() > 6000 {
        let cut = t.char_indices().map(|(i, _)| i).find(|&i| i >= t.len() - 6000).unwrap_or(0);
        format!("[…]\n{}", &t[cut..])
    } else {
        t.to_string()
    }
}

/// Start a background process: hand it to the job list, wait for its first
/// lines (until it exits, or shortly after it prints its address, at most
/// [`BACKGROUND_WAIT`]; a command that exits at once gets a little longer).
async fn start_background(
    scope: &BackgroundScope,
    command: &str,
    dir: &std::path::Path,
    where_: &str,
    child: tokio::process::Child,
    cap: Arc<Mutex<Output>>,
    sandbox: Option<&SandboxPolicy>,
) -> ToolOutput {
    const QUIET: Duration = Duration::from_millis(300);
    let id = scope.jobs.adopt(scope, command, &dir.to_string_lossy(), child, cap.clone(), 0);
    let t0 = std::time::Instant::now();
    let mut ended_at: Option<std::time::Instant> = None;
    loop {
        let now = std::time::Instant::now();
        let ended = scope.jobs.info(&id).is_none_or(|j| j.status != prism_protocol::BackgroundStatus::Running);
        if ended {
            let at = *ended_at.get_or_insert(now);
            if at.elapsed() > QUIET {
                break; // its last lines had a moment to arrive
            }
        } else if let Some(at) = cap.lock().unwrap().url_at() {
            if now - at > Duration::from_millis(400) {
                break; // it says where it serves; it may keep running for hours
            }
        } else if now - t0 > BACKGROUND_WAIT {
            // No address, still running: hand it over (a watcher, a build).
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Give the last lines of an exited command a moment to arrive.
    tokio::time::sleep(Duration::from_millis(60)).await;
    // What it printed goes in the result: it counts as read by the agent.
    let Some((text, _, job, _)) = scope.jobs.read_for_model(&id, 64 * 1024) else {
        return ToolOutput::err("The background process could not be started.");
    };
    let output = so_far(&text);
    match job.status {
        prism_protocol::BackgroundStatus::Running => {
            let url = job.url.as_deref().map(|u| format!("\nIt is serving at {u}")).unwrap_or_default();
            ToolOutput::ok(format!(
                "Started in the background{} (id: {}, pid {}).{url}\nOutput so far:\n{output}\n[running; read later output with shell_output {{\"id\":\"{}\"}}, stop it with shell_stop]",
                in_dir(where_),
                job.id,
                job.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into()),
                job.id,
            ))
        }
        _ => {
            let code = job.exit_code.map(|c| format!("exit code: {c}")).unwrap_or_else(|| "terminated by signal".into());
            let out = format!(
                "The background command ended right away (id: {}; {code}){}.\nOutput:\n{output}",
                job.id,
                in_dir(where_)
            );
            let mut result = if job.exit_code == Some(0) { ToolOutput::ok(out) } else { ToolOutput::err(out) };
            result.sandbox_denied = sandbox.and_then(|p| crate::sandbox::denial(&text, job.exit_code, p.network));
            result
        }
    }
}

/// A foreground command at its timeout: keep it running in the background.
fn move_to_background(
    scope: &BackgroundScope,
    command: &str,
    dir: &std::path::Path,
    where_: &str,
    child: tokio::process::Child,
    cap: Arc<Mutex<Output>>,
    timeout_secs: u64,
) -> ToolOutput {
    let (text, read_to) = {
        let mut c = cap.lock().unwrap();
        let t = c.text();
        c.into_tail(RING_BYTES);
        (t, c.total())
    };
    let id = scope.jobs.adopt(scope, command, &dir.to_string_lossy(), child, cap, read_to);
    ToolOutput::ok(format!(
        "Command did not finish within its {timeout_secs}s timeout and was moved to the background{} (id: {id}). It keeps running; read its later output with shell_output {{\"id\":\"{id}\"}} and stop it with shell_stop.\nOutput so far:\n{}",
        in_dir(where_),
        so_far(&text)
    ))
}

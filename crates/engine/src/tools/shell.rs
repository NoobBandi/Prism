//! `shell`: run a shell command in the workspace.
//!
//! Unix: `$SHELL -lc` when it is zsh or bash, else `/bin/sh -c`; the child gets
//! its own process group so the whole tree is killed on timeout/cancel.
//! Windows: `cmd /C`.
//! Output is stdout and stderr interleaved (chunk-wise), capped at
//! [`MAX_CAPTURE_BYTES`].

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt};

use super::util::{canonical_root, display_rel, parse_args, resolve_in_workspace};
use super::{Tool, ToolContext, ToolError, ToolOutput};

/// Maximum captured output (bytes); the rest is drained and dropped.
pub const MAX_CAPTURE_BYTES: usize = 1024 * 1024;
/// Upper bound for a model-requested timeout.
pub const MAX_TIMEOUT_SECS: u64 = 3600;

pub struct Shell;

#[derive(Deserialize)]
struct Args {
    command: String,
    #[serde(default)]
    timeout_secs: Option<u64>,
    #[serde(default)]
    workdir: Option<String>,
}

#[derive(Default)]
struct Capture {
    buf: Vec<u8>,
    dropped: usize,
}

impl Capture {
    fn push(&mut self, data: &[u8]) {
        let room = MAX_CAPTURE_BYTES.saturating_sub(self.buf.len());
        let take = room.min(data.len());
        self.buf.extend_from_slice(&data[..take]);
        self.dropped += data.len() - take;
    }
}

async fn pump<R: AsyncRead + Unpin>(mut r: R, cap: Arc<Mutex<Capture>>) {
    let mut chunk = [0u8; 8192];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => cap.lock().unwrap().push(&chunk[..n]),
        }
    }
}

fn shell_command(command: &str) -> tokio::process::Command {
    #[cfg(windows)]
    {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(command);
        c
    }
    #[cfg(not(windows))]
    {
        let user_shell = std::env::var("SHELL").ok().filter(|s| {
            let name = std::path::Path::new(s).file_name().and_then(|n| n.to_str()).unwrap_or("");
            (name == "zsh" || name == "bash") && std::path::Path::new(s).exists()
        });
        let mut c = match user_shell {
            Some(sh) => {
                let mut c = tokio::process::Command::new(sh);
                c.arg("-lc");
                c
            }
            None => {
                let mut c = tokio::process::Command::new("/bin/sh");
                c.arg("-c");
                c
            }
        };
        c.arg(command);
        c.process_group(0);
        c
    }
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
         for editing. Long-running commands are killed after `timeout_secs` (default 120). \
         Avoid chaining with ;, && or pipes unless needed: simple commands are more likely to be approved."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The command line to run, e.g. \"cargo test\"."},
                "timeout_secs": {"type": "integer", "minimum": 1, "description": "Kill the command after this many seconds (default 120)."},
                "workdir": {"type": "string", "description": "Working directory relative to the workspace root. Default \".\"."}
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
        Ok(ApprovalKind::Command { command: a.command, cwd: dir.to_string_lossy().into_owned() })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        if a.command.trim().is_empty() {
            return Err(ToolError::InvalidArgs("empty command".into()));
        }
        // Defense in depth: the agent loop already consults the policy.
        if let Some(reason) = crate::policy::denied_reason(&a.command, &ctx.shell_rules) {
            return Ok(ToolOutput::err(format!("Command refused: {reason}")));
        }
        let dir = Self::resolve_workdir(ctx, a.workdir.as_deref())?;
        let timeout_secs = a.timeout_secs.unwrap_or(ctx.shell_rules.timeout_secs).clamp(1, MAX_TIMEOUT_SECS);

        let mut cmd = shell_command(&a.command);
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

        let cap = Arc::new(Mutex::new(Capture::default()));
        let mut readers = Vec::new();
        if let Some(out) = child.stdout.take() {
            readers.push(tokio::spawn(pump(out, cap.clone())));
        }
        if let Some(err) = child.stderr.take() {
            readers.push(tokio::spawn(pump(err, cap.clone())));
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

        let cap = std::mem::take(&mut *cap.lock().unwrap());
        let mut out = String::from_utf8_lossy(&cap.buf).into_owned();
        if cap.dropped > 0 {
            out.push_str(&format!("\n[output capped: {} more bytes not captured]", cap.dropped));
        }
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        let root = canonical_root(&ctx.cwd)?;
        let where_ = display_rel(&root, &dir);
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
                out.push_str(&footer);
                if code == Some(0) {
                    Ok(ToolOutput::ok(out))
                } else {
                    Ok(ToolOutput::err(out))
                }
            }
            Outcome::TimedOut => {
                out.push_str(&format!("[timed out after {timeout_secs}s; process killed]"));
                Ok(ToolOutput::err(out))
            }
            Outcome::Cancelled => unreachable!(),
        }
    }
}

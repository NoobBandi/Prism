//! Events emitted by a thread to front-ends.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::errors::ProviderErrorInfo;
use crate::message::{Effort, Usage};
use crate::ops::{AgentMode, ApprovalPolicy};
use crate::thread::ThreadNotice;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnEndReason {
    /// Model finished without further tool calls.
    Completed,
    Interrupted,
    /// Step limit reached.
    MaxSteps,
    Error,
}

/// What the user is asked to approve.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApprovalKind {
    /// Shell command.
    Command {
        command: String,
        cwd: String,
        /// Set when the sandbox blocked this command: the lines of its output
        /// that show it. Approving runs the command again without the sandbox.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sandbox_denied: Option<String>,
        /// With `sandbox_denied`: the kinds of command (`xcrun simctl`) that
        /// can be let out of the sandbox for good (`[sandbox] outside`).
        /// Empty: this command is only ever asked about.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        always: Vec<String>,
        /// The command reaches another computer (`ssh`, `scp`, `rsync host:…`):
        /// it always asks, even in Full auto, and is never remembered for the
        /// conversation, so the hosts' own rules can't be bypassed.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        ssh: bool,
    },
    /// File creation / modification. `diff` is a unified diff (may be empty for binary).
    FileChange { path: String, diff: String },
    /// A change to a note in the documents folder (`notes_write`,
    /// `notes_edit`, `notes_move`). A separate kind: these are the person's
    /// own words, outside the workspace, so more than "dangerous only" asks.
    NoteChange {
        /// Relative to the documents folder; before a move.
        path: String,
        /// Unified diff (empty for a move).
        diff: String,
        /// The note is made new.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        created: bool,
        /// Where it goes, for a move.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<String>,
        /// How many other notes have links that go along with the move, or with
    /// headings that get other words.
        #[serde(default)]
        links: u32,
    },
    /// A command on an attached SSH host (`ssh_exec`). A separate kind so
    /// an older renderer can't show it as a local command.
    RemoteCommand {
        /// Host id (`[ssh_hosts.<id>]`).
        host: String,
        host_label: String,
        /// `user@host:port` as configured.
        target: String,
        command: String,
        /// Directory on the host.
        cwd: String,
        /// "Allow for this chat" may be offered (not for production hosts or `sudo`).
        #[serde(default)]
        session_ok: bool,
        /// It uses `sudo`, which is known to want a password there, and none
        /// is kept: allowed, Prism asks for it next (`ssh_prompt`, `sudo`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        asks_password: bool,
    },
    /// Writing files on an attached host (`ssh_write_file`, `ssh_apply_patch`,
    /// restoring a backup). `path` may be a comma-joined list.
    RemoteFileChange {
        host: String,
        host_label: String,
        target: String,
        path: String,
        diff: String,
        #[serde(default)]
        session_ok: bool,
    },
    /// Reading a sensitive file on an attached host (keys, `.env`, `/etc/shadow` …).
    RemoteFileRead { host: String, host_label: String, target: String, path: String },
    /// MCP tool call. `arguments` is the pretty-printed JSON arguments (clipped).
    McpTool {
        /// Config name of the server (`[mcp_servers.<name>]`).
        server: String,
        /// The server's own tool name.
        tool: String,
        arguments: String,
    },
    /// Any other tool.
    Other { description: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanItem {
    pub step: String,
    pub status: PlanStatus,
}

/// How a file tool changed one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeKind {
    Created,
    Modified,
    Deleted,
}

/// One file written by a tool call, with line counts for the UI (`+12 −3`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChange {
    /// Workspace-relative path.
    pub path: String,
    pub kind: FileChangeKind,
    pub added: u32,
    pub removed: u32,
    /// Unified diff of this change for the UI's diff view (empty when the
    /// file is binary or the diff is over [`FileChange::MAX_DIFF`]).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub diff: String,
    /// Set for a file on an SSH host: its host id (`path` is then the
    /// path on the host).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// A remote file's previous content kept by Prism (`ssh_restore` puts it back).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup: Option<String>,
    /// Set for a note in the documents folder (`path` is relative to it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<NoteUndo>,
}

/// What `docs_undo` needs to take a change to a note back. Neither `version`
/// nor `from`: the note was made new.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteUndo {
    /// The note's time right after the change.
    pub mtime_ms: u64,
    /// The old version with the text before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    /// Where it was before it was moved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Links in other notes that went along with headings that got other words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<NoteLinks>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteLinks {
    /// The notes they are in.
    pub notes: Vec<String>,
    /// What they say now for the heading → what they said.
    pub parts: BTreeMap<String, String>,
}

impl FileChange {
    /// Largest diff kept on a change (bytes); bigger ones open as plain files.
    pub const MAX_DIFF: usize = 192 * 1024;
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckpointInfo {
    pub id: String,
    /// Human label, e.g. "before write_file src/main.rs".
    pub label: String,
    /// RFC3339 timestamp.
    pub created_at: String,
    /// Turn index this checkpoint was taken in.
    pub turn: u32,
}

/// Which subagent asked for an approval (see `Event::ApprovalRequest`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubagentRef {
    /// The subagent's own tool call that needs the approval.
    pub call_id: String,
    /// Short title of the subagent's task.
    pub label: String,
}

/// State of a background process (see [`BackgroundJob`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundStatus {
    Running,
    /// Ended by itself (`exit_code`, if it had one).
    Exited,
    /// Stopped by the user, the agent or Prism.
    Stopped,
    /// Could not be watched any more (the wait failed).
    Failed,
}

/// A command the agent left running in the background (a dev server, a
/// watcher, a long build): `shell` with `background: true`, or a foreground
/// command moved there at its timeout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackgroundJob {
    /// Short id the model and the UI use (`bg1`, `bg2` …).
    pub id: String,
    pub command: String,
    /// Working directory (absolute).
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub status: BackgroundStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// RFC 3339.
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    /// First local address it printed (`http://localhost:5173/`), for "Open".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Its last few non-empty output lines.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tail: Vec<String>,
    /// Bytes of output so far.
    #[serde(default)]
    pub output_bytes: u64,
    /// The `shell` call that started it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    /// Started by a subagent (it stops when the subagent finishes).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_subagent: bool,
    /// Runs on this SSH host (its id); `pid` is then the remote process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

/// One part of the context window (see [`Event::TokenUsage`]). `id`, in the
/// order sent: `system`, `memory`, `skills`, `tools`, `mcp`, `messages` (these
/// add up to `context_tokens`) and `reserved` (the room auto-compact keeps
/// free, not part of the sum). Empty parts are left out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextPart {
    pub id: String,
    pub tokens: u64,
    /// The part by source (`memory`) or MCP server (`mcp`); they add up to `tokens`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<ContextItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextItem {
    pub label: String,
    pub tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    /// First event of every thread (and re-sent after config changes).
    SessionConfigured {
        thread_id: String,
        provider: String,
        model: String,
        cwd: String,
        effort: Effort,
        mode: AgentMode,
        approval_policy: ApprovalPolicy,
        /// Model context window if known.
        context_window: Option<u64>,
        /// SSH hosts attached to the conversation (see `Op::SetHosts`).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        ssh_hosts: Vec<String>,
        /// The conversation's extra system prompt (None: the model's own).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extra_prompt: Option<crate::ExtraPrompt>,
    },
    TurnStarted {
        turn_id: String,
    },
    /// Assistant visible text.
    TextDelta {
        delta: String,
    },
    /// Assistant reasoning/thinking text.
    ReasoningDelta {
        delta: String,
    },
    /// A whole assistant message has finished streaming (one model step).
    AssistantMessageComplete {
        text: String,
    },
    ToolCallBegin {
        call_id: String,
        name: String,
        arguments: serde_json::Value,
        read_only: bool,
    },
    ToolCallEnd {
        call_id: String,
        /// Possibly truncated output as given to the model.
        output: String,
        is_error: bool,
        truncated: bool,
        duration_ms: u64,
    },
    /// Files a tool call wrote; sent just before its `ToolCallEnd`.
    FileChanges {
        call_id: String,
        changes: Vec<FileChange>,
    },
    /// Something a subagent did: `event` is one of the subagent's own events
    /// (text, reasoning, tool calls, usage, turn end …). `call_id` is the
    /// `spawn_agent` call of this thread that started it.
    Subagent {
        call_id: String,
        event: Box<Event>,
    },
    /// Something a group member did while working on an assignment: `event`
    /// is one of the member's own events. `call_id` is the `assign` call of
    /// this thread; `member` the member id.
    GroupMember {
        call_id: String,
        member: String,
        event: Box<Event>,
    },
    /// The group's state changed (members, assignments, budget use, plan).
    GroupUpdate {
        status: crate::group::GroupStatus,
    },
    /// A question from the `ask` tool that waits for the person. Answer with
    /// `Op::Answer`. `call_id`: the lead's `ask` call, or the `assign` call of
    /// the member that asked.
    Question {
        request_id: String,
        call_id: String,
        /// Member id of who asks.
        from: String,
        /// The question; with `items`, a short lead-in (may be empty).
        question: String,
        category: crate::group::AskCategory,
        default: String,
        /// A structured question: the decisions to pick from (answer with
        /// `Op::Answer { picks }`). Empty: a plain question.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        items: Vec<crate::group::AskItem>,
    },
    /// Keep working: the run changed (state, rest, spend, pending requests).
    /// `None`: the conversation has no run.
    Persistent { run: Option<Box<crate::persistent::PersistentRun>> },
    /// Keep working: something worth an OS notification (rate-limited by
    /// the engine). `group`: the group's name (a chat's title for a chat).
    PersistentNotify { kind: crate::persistent::NotifyKind, group: String, text: String },
    /// A background process of this conversation started, printed its
    /// address, ended or was stopped. Its output is read on demand.
    Background { job: BackgroundJob },
    ApprovalRequest {
        request_id: String,
        call_id: String,
        tool: String,
        approval: ApprovalKind,
        /// Set when a subagent asks: `call_id` is then the `spawn_agent` call
        /// that started it. Answer with `Op::Approval` to this thread as usual.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent: Option<SubagentRef>,
    },
    PlanUpdate {
        items: Vec<PlanItem>,
    },
    TokenUsage {
        /// Usage of the last model request.
        last: Usage,
        /// Cumulative usage of this thread.
        total: Usage,
        /// Estimated tokens currently occupying the context window.
        context_tokens: u64,
        context_window: Option<u64>,
        /// Cumulative cost in USD if prices are known.
        cost_usd: Option<f64>,
        /// Set on the usage of a request that finished an assistant reply:
        /// the reply's numbers (also kept on the message, `Message::stats`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply: Option<crate::message::ReplyStats>,
        /// What `context_tokens` is made of, when the engine measured it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        breakdown: Option<Vec<ContextPart>>,
    },
    /// Context was compacted.
    Compacted {
        tokens_before: u64,
        tokens_after: u64,
    },
    CheckpointCreated {
        checkpoint: CheckpointInfo,
    },
    CheckpointRestored {
        checkpoint_id: String,
    },
    TurnComplete {
        turn_id: String,
        reason: TurnEndReason,
    },
    /// The conversation's title: from its first message, then the model's or the person's.
    TitleChanged {
        title: String,
    },
    Warning {
        message: String,
    },
    /// A note kept with the conversation, as it is made (kind `room`).
    Notice {
        notice: ThreadNotice,
    },
    /// A failure. `error` carries a stable code + details for provider /
    /// config failures (absent for other errors).
    Error {
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<ProviderErrorInfo>,
    },
    /// The provider's settings changed (edited in Settings) and this thread
    /// rebuilt its adapter before the next model request.
    ProviderUpdated {
        provider: String,
        generation: u64,
    },
    /// The server said this model takes no images: the turn goes on without
    /// the conversation's pictures (`count`), which stay in its record.
    ImagesRefused {
        provider: String,
        model: String,
        count: usize,
    },
    ShutdownComplete,
}

impl Event {
    /// Plain error event without a code.
    pub fn error(message: impl Into<String>) -> Self {
        Event::Error {
            message: message.into(),
            error: None,
        }
    }

    /// Error event from a structured provider error.
    pub fn provider_error(info: ProviderErrorInfo) -> Self {
        Event::Error {
            message: info.to_string(),
            error: Some(info),
        }
    }
}

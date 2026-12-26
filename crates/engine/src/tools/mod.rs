//! Tool system: `Tool` trait, registry and dispatch, built-in tools.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use prism_protocol::{ApprovalKind, Event, ToolSpec};
use tokio_util::sync::CancellationToken;

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    #[error("invalid arguments: {0}")]
    InvalidArgs(String),
    /// The whole message (path, the workspace, what to do instead).
    #[error("{0}")]
    OutsideWorkspace(String),
    #[error("{0}")]
    Failed(String),
    #[error("cancelled")]
    Cancelled,
}

/// Sink tools can use to emit UI events (e.g. `PlanUpdate`).
pub type EventSink = tokio::sync::mpsc::UnboundedSender<Event>;

/// Everything a tool needs at run time.
#[derive(Clone)]
pub struct ToolContext {
    /// Workspace root; file tools must stay inside it.
    pub cwd: PathBuf,
    pub shell_rules: prism_config::ShellRules,
    pub cancel: CancellationToken,
    pub events: EventSink,
    /// Background processes (`shell` with `background: true`, `shell_output`,
    /// `shell_stop`); `None` where they aren't available (tests).
    pub background: Option<background::BackgroundScope>,
    /// The sandbox `shell` runs commands in; `None`: without one.
    pub sandbox: Option<Arc<crate::sandbox::SandboxPolicy>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutput {
    pub content: String,
    pub is_error: bool,
    /// Files this call wrote (shown as `+N −M` in the UI; not sent to the model).
    pub changes: Vec<prism_protocol::FileChange>,
    /// Set by `shell` when the sandbox seems to have stopped the command: the
    /// output lines that show it. The agent loop then offers to run it again
    /// without the sandbox.
    pub sandbox_denied: Option<String>,
    /// Facts about a call on an SSH host for the audit log (exit code,
    /// bytes, hashes …; never output or file contents).
    pub audit: Option<serde_json::Value>,
}

impl ToolOutput {
    pub fn ok(content: impl Into<String>) -> Self {
        Self {
            content: content.into(),
            is_error: false,
            changes: Vec::new(),
            sandbox_denied: None,
            audit: None,
        }
    }
    pub fn err(content: impl Into<String>) -> Self {
        Self {
            content: content.into(),
            is_error: true,
            changes: Vec::new(),
            sandbox_denied: None,
            audit: None,
        }
    }
    pub fn with_changes(mut self, changes: Vec<prism_protocol::FileChange>) -> Self {
        self.changes = changes;
        self
    }
}

#[async_trait]
pub trait Tool: Send + Sync {
    fn name(&self) -> &str;
    fn description(&self) -> &str;
    /// JSON Schema of the arguments object.
    fn parameters(&self) -> serde_json::Value;
    /// Read-only tools never need approval, may run in parallel and are the
    /// only tools exposed in `AgentMode::Plan`.
    fn is_read_only(&self) -> bool;
    /// Whether a call can change files in the workspace. Tools that can't —
    /// the read-only ones, and ones that only reach outside such as
    /// `web_fetch` (which still asks for approval) — are offered in
    /// `AgentMode::Plan` and to read-only subagents, and run without a
    /// checkpoint before them.
    fn changes_files(&self) -> bool {
        !self.is_read_only()
    }
    /// The MCP server the tool comes from, as named in the settings.
    fn mcp_server(&self) -> Option<&str> {
        None
    }
    /// Whether a local checkpoint is worth taking before a call (the tools
    /// for SSH hosts change nothing locally: no snapshot for them).
    fn local_checkpoint(&self) -> bool {
        self.changes_files()
    }
    /// Describe the effect of this call for an approval dialog (diff preview,
    /// command line ...). Called only for non-read-only tools.
    async fn describe(
        &self,
        args: &serde_json::Value,
        ctx: &ToolContext,
    ) -> Result<ApprovalKind, ToolError>;
    async fn run(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
    ) -> Result<ToolOutput, ToolError>;

    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: self.name().to_string(),
            description: self.description().to_string(),
            parameters: self.parameters(),
        }
    }
}

pub type DynTool = Arc<dyn Tool>;

pub mod apply_patch;
pub mod background;
pub mod grep;
pub mod list_dir;
pub mod notes;
pub mod read_file;
pub mod registry;
pub mod repo_map;
pub mod shell;
pub mod ssh;
pub mod update_plan;
pub mod util;
pub mod web_fetch;
pub mod write_file;

pub use apply_patch::ApplyPatch;
pub use background::{Background, BackgroundScope, ShellOutput, ShellStop};
pub use grep::Grep;
pub use list_dir::ListDir;
pub use read_file::ReadFile;
pub use registry::{ToolFilter, ToolRegistry, ToolSource};
pub use repo_map::RepoMap;
pub use shell::Shell;
pub use update_plan::UpdatePlan;
pub use web_fetch::WebFetch;
pub use write_file::WriteFile;

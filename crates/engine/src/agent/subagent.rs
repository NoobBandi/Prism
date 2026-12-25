//! Subagents: the `spawn_agent` tool.
//!
//! The model hands one task to a separate agent with a fresh context. Only the
//! subagent's final report comes back as the tool result, so search results,
//! file contents and logs stay out of the main conversation. Several
//! `spawn_agent` calls in one assistant message run at the same time (up to
//! `[agents] max_parallel`; the rest wait). Modelled on Claude Code's Agent
//! tool and Codex's subagents:
//!
//! - A subagent is a [`Thread`] of its own (the same loop, tools, compaction
//!   and approvals) that is not saved on its own. It inherits the
//!   conversation's provider, model, effort, approval policy, "allow for this
//!   conversation" answers and working folder. Subagents can't start
//!   subagents (one level, like Codex's default).
//! - Agent types: `general` (every tool) and `explorer` (read-only), plus
//!   custom agents: Markdown files with `name` / `description` frontmatter in
//!   `.prism/agents/` (the project) and `$PRISM_HOME/agents/` (the user), the
//!   format of Claude Code's agent files. A custom agent can limit its tools,
//!   be read-only or use another model of the same provider.
//! - Its events reach the front-end wrapped in [`Event::Subagent`]. Its
//!   approval requests are also sent as this thread's
//!   [`Event::ApprovalRequest`] (with `subagent` set), and the answer is passed
//!   on, so every front-end can answer them without knowing about subagents.
//! - Before subagents that may change files the conversation takes one
//!   checkpoint, so restoring it undoes their edits as well.
//! - The subagent's whole history is kept in the parent's record
//!   (`ThreadRecord::subagents`) so the UI can show its steps later.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use prism_protocol::{
    AgentMode, ApprovalDecision, ApprovalKind, Event, FileChange, FileChangeKind, Op, Part, Role,
    SubagentRecord, SubagentRef, Submission, ThreadRecord, ToolSpec, TurnEndReason,
};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::turn::Call;
use super::{new_id, new_record, user_message, Thread, ThreadEnv};
use crate::tools::{Tool, ToolOutput, ToolRegistry};

/// Name of the tool the model calls.
pub const SPAWN_TOOL: &str = "spawn_agent";
/// Subagents one assistant message may start.
pub const MAX_PER_STEP: usize = 12;
/// Upper bound for `[agents] max_parallel`.
pub const MAX_PARALLEL: u32 = 8;
/// How long interrupted subagents get to stop before they are dropped.
const STOP_GRACE: Duration = Duration::from_secs(10);
/// Largest custom agent file read (bytes).
const MAX_AGENT_BYTES: u64 = 128 * 1024;

/// One kind of subagent the model can start.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentDef {
    pub name: String,
    /// When to use it (shown to the model).
    pub description: String,
    /// Extra system instructions (a custom agent's Markdown body).
    pub instructions: String,
    /// No tools that change files (reading files and web pages is fine).
    pub read_only: bool,
    /// Tool names it may use (`None` = every tool of the conversation).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    /// A model id of the conversation's provider (`None` = the conversation's model).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The file it was read from (`None` = built in).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
}

/// What makes a thread a subagent (see [`Thread::subagent`]).
#[derive(Debug, Clone)]
pub(crate) struct SubagentRole {
    pub agent: String,
    pub instructions: String,
}

const EXPLORER_INSTRUCTIONS: &str = "You explore and explain; you never change anything. \
Get oriented first (repo_map for an outline of the project or of what relates to a file or symbol; grep, list_dir), then read the parts that matter. \
For documentation or anything else on the web, read the pages themselves with web_fetch rather than relying on search snippets. \
Report concrete facts with file paths and line numbers (or URLs), and say what you could not find.";

/// The built-in agents: `general` and `explorer`.
pub fn builtin_agents() -> Vec<AgentDef> {
    vec![
        AgentDef {
            name: "general".into(),
            description: "General-purpose agent for multi-step tasks that need both investigation and changes: implementing a well-specified part of a feature, fixing a bug in a known area, running and fixing tests. Has every tool of this conversation.".into(),
            instructions: String::new(),
            read_only: false,
            tools: None,
            model: None,
            path: None,
        },
        AgentDef {
            name: "explorer".into(),
            description: "Fast read-only agent for finding and understanding things: where code is defined or used, how a feature works, what a log, document or web page says. Can read web pages; cannot change files or run commands that change anything.".into(),
            instructions: EXPLORER_INSTRUCTIONS.into(),
            read_only: true,
            tools: None,
            model: None,
            path: None,
        },
    ]
}

/// Folders custom agents are read from for `cwd`, highest precedence first:
/// `.prism/agents` in the working directory and each parent up to the git
/// repository root, then `$PRISM_HOME/agents`.
pub fn agent_roots(cwd: &Path, prism_home: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![cwd.to_path_buf()];
    if !cwd.join(".git").exists() {
        let mut d = cwd.parent();
        while let Some(p) = d {
            dirs.push(p.to_path_buf());
            if p.join(".git").exists() {
                break;
            }
            d = p.parent();
        }
        if !dirs.last().is_some_and(|p| p.join(".git").exists()) {
            dirs.truncate(1);
        }
    }
    let mut out: Vec<PathBuf> = dirs.into_iter().map(|d| d.join(".prism").join("agents")).collect();
    out.push(prism_home.join("agents"));
    out
}

/// Every agent for `cwd`: the built-ins (or custom agents that replace them by
/// name) first, then the other custom agents. Files that can't be used are
/// skipped (and logged). `prism_home: None` = built-ins only.
pub fn discover(cwd: &Path, prism_home: Option<&Path>) -> Vec<AgentDef> {
    let mut custom: Vec<AgentDef> = Vec::new();
    let mut seen = HashSet::new();
    for root in prism_home.map(|h| agent_roots(cwd, h)).unwrap_or_default() {
        let Ok(rd) = std::fs::read_dir(&root) else { continue };
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("md")) && p.is_file())
            .collect();
        files.sort();
        for file in files {
            let key = file.canonicalize().unwrap_or_else(|_| file.clone());
            if !seen.insert(key) {
                continue;
            }
            match load_agent(&file) {
                Ok(def) if custom.iter().any(|d| d.name == def.name) => {}
                Ok(def) => custom.push(def),
                Err(e) => tracing::warn!(path = %file.display(), "agent file skipped: {e}"),
            }
        }
    }
    let mut out = Vec::new();
    for b in builtin_agents() {
        match custom.iter().position(|d| d.name == b.name) {
            Some(i) => out.push(custom.remove(i)),
            None => out.push(b),
        }
    }
    out.extend(custom);
    out
}

fn load_agent(file: &Path) -> Result<AgentDef, String> {
    let len = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    if len > MAX_AGENT_BYTES {
        return Err(format!("larger than {} KB", MAX_AGENT_BYTES / 1024));
    }
    let text = std::fs::read_to_string(file).map_err(|e| format!("cannot read: {e}"))?;
    let stem = file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    parse_agent(&text, &stem, Some(file.to_path_buf()))
}

/// A custom agent from its file: frontmatter `name` (default: the file name),
/// `description` (required), optional `tools` (a comma list or YAML list;
/// Claude Code's tool names are understood), `read_only: true` and `model`;
/// the Markdown body is the agent's instructions.
pub fn parse_agent(text: &str, stem: &str, path: Option<PathBuf>) -> Result<AgentDef, String> {
    use crate::skills::{body, field, frontmatter};
    let fm = frontmatter(text).ok_or("the file must start with a --- frontmatter block (name, description)")?;
    let name = field(fm, "name").filter(|s| !s.is_empty()).unwrap_or_else(|| stem.to_string());
    if name.is_empty() || name.chars().count() > crate::skills::MAX_NAME_LEN {
        return Err(format!("the name must have 1 to {} characters", crate::skills::MAX_NAME_LEN));
    }
    if !name.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        return Err("use letters, digits, '-', '_' or '.' in the name".into());
    }
    let description = field(fm, "description").unwrap_or_default();
    if description.is_empty() {
        return Err("description is missing (it tells the model when to use the agent)".into());
    }
    if description.chars().count() > crate::skills::MAX_DESCRIPTION_LEN {
        return Err(format!("description is longer than {} characters", crate::skills::MAX_DESCRIPTION_LEN));
    }
    let tools = field(fm, "tools").map(|v| tool_list(&v)).filter(|v| !v.is_empty());
    let flag = |k: &str| field(fm, k).is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "yes" | "on"));
    let read_only = flag("read_only") || flag("read-only") || flag("readonly");
    // Claude Code's model aliases mean nothing to other providers: use the conversation's model.
    let model = field(fm, "model").filter(|m| {
        !m.is_empty() && !matches!(m.to_ascii_lowercase().as_str(), "inherit" | "sonnet" | "opus" | "haiku" | "fable")
    });
    Ok(AgentDef {
        name,
        description,
        instructions: body(text).trim().to_string(),
        read_only,
        tools,
        model,
        path,
    })
}

/// Tool names from a `tools:` value (`read_file, grep`, `[Read, Grep]`,
/// `- Read - Grep`). Claude Code's names map to Prism's.
fn tool_list(v: &str) -> Vec<String> {
    // `Bash(git diff:*)` → `Bash`: drop the parenthesized rules first.
    let mut plain = String::with_capacity(v.len());
    let mut depth = 0u32;
    for c in v.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            c if depth == 0 => plain.push(c),
            _ => {}
        }
    }
    let mut out: Vec<String> = Vec::new();
    for raw in plain.split([',', ' ', '\t']) {
        let t = raw.trim().trim_matches(|c| matches!(c, '[' | ']' | '"' | '\'' | '-'));
        if t.is_empty() {
            continue;
        }
        let name = match t {
            "Read" => "read_file",
            "Write" => "write_file",
            "Edit" | "MultiEdit" | "NotebookEdit" => "apply_patch",
            "Bash" => "shell",
            "Grep" => "grep",
            "Glob" | "LS" => "list_dir",
            "WebFetch" | "WebSearch" => "web_fetch",
            "TodoWrite" => "update_plan",
            "Skill" => "skill",
            other => other,
        };
        if !out.iter().any(|x| x == name) {
            out.push(name.to_string());
        }
    }
    out
}

/// The `spawn_agent` tool as the model sees it.
pub fn spawn_spec(defs: &[AgentDef]) -> ToolSpec {
    let mut description = String::from(
        "Start a subagent: a separate agent with its own fresh context that works on one task and returns only its final report to you.\n\n\
Use it when (a) the work splits into independent parts that can run at the same time: call this tool several times in the same response to run them in parallel; or (b) a side task, such as searching a large codebase or reading many files, would flood this conversation with output you don't need to keep. \
Don't use it for simple tasks you can do with a few tool calls, and don't delegate work that needs the user's input.\n\n\
The subagent knows nothing about this conversation: the prompt must contain everything it needs (goal, relevant files, constraints, what you already know) and say what its report should contain. \
You see only the report, not its steps. Subagents work in the same folder: never give two parallel subagents the same files to edit. Check important claims in a report before you rely on them.\n\nAgents:\n",
    );
    for d in defs {
        let ro = if d.read_only { " (read-only)" } else { "" };
        description.push_str(&format!("- {}{ro}: {}\n", d.name, d.description));
    }
    let names: Vec<&str> = defs.iter().map(|d| d.name.as_str()).collect();
    ToolSpec {
        name: SPAWN_TOOL.into(),
        description: description.trim_end().to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "description": { "type": "string", "description": "A short title of the task (3-6 words), shown to the user." },
                "prompt": { "type": "string", "description": "The complete task for the subagent, with all the context it needs and what its report should contain." },
                "agent": { "type": "string", "enum": names, "description": "Which agent to use. Default: general." }
            },
            "required": ["description", "prompt"]
        }),
    }
}

/// A `spawn_agent` call, checked and resolved.
#[derive(Debug, Clone)]
struct Job {
    def: AgentDef,
    description: String,
    prompt: String,
    read_only: bool,
    model: String,
}

fn clip(s: &str, n: usize) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.chars().count() > n {
        format!("{}…", s.chars().take(n).collect::<String>())
    } else {
        s
    }
}

fn job_from(args: &Value, defs: &[AgentDef], mode: AgentMode, model: &str) -> Result<Job, String> {
    let text = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| args.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
            .map(str::to_string)
    };
    let prompt = text(&["prompt", "task", "instructions"])
        .ok_or_else(|| format!("{SPAWN_TOOL} needs a `prompt`: the complete task for the subagent."))?;
    let name = text(&["agent", "subagent_type", "type"]).unwrap_or_else(|| "general".into());
    let def = defs
        .iter()
        .find(|d| d.name == name)
        .or_else(|| defs.iter().find(|d| d.name.eq_ignore_ascii_case(&name)))
        .ok_or_else(|| {
            let names: Vec<&str> = defs.iter().map(|d| d.name.as_str()).collect();
            format!("Unknown agent '{name}'. Available agents: {}.", names.join(", "))
        })?
        .clone();
    let description = text(&["description", "title"])
        .map(|d| clip(&d, 80))
        .unwrap_or_else(|| clip(prompt.lines().next().unwrap_or(""), 60));
    Ok(Job {
        read_only: def.read_only || mode == AgentMode::Plan,
        model: def.model.clone().unwrap_or_else(|| model.to_string()),
        def,
        description,
        prompt,
    })
}

/// The tools a subagent of `def` gets from the conversation's registry.
fn child_tools(parent: &ToolRegistry, def: &AgentDef) -> ToolRegistry {
    match &def.tools {
        None => parent.clone(),
        Some(names) => {
            let names: HashSet<String> = names.iter().cloned().collect();
            parent.filtered(Arc::new(move |t: &dyn Tool| names.contains(t.name())))
        }
    }
}

/// The subagent's report: the text of its last assistant message that has some.
pub(super) fn final_report(messages: &[prism_protocol::Message]) -> Option<String> {
    messages
        .iter()
        .rev()
        .filter(|m| m.role == Role::Assistant)
        .map(|m| m.text())
        .find(|t| !t.trim().is_empty())
        .map(|t| t.trim().to_string())
}

/// One line per file the subagent changed (merged by path, first-touch order).
fn changes_summary(changes: &[FileChange]) -> String {
    let mut merged: Vec<(String, FileChangeKind, u32, u32)> = Vec::new();
    for c in changes {
        match merged.iter_mut().find(|m| m.0 == c.path) {
            Some(m) => {
                m.2 += c.added;
                m.3 += c.removed;
                if c.kind == FileChangeKind::Deleted || m.1 != FileChangeKind::Created {
                    m.1 = c.kind;
                }
            }
            None => merged.push((c.path.clone(), c.kind, c.added, c.removed)),
        }
    }
    merged
        .iter()
        .map(|(p, k, a, r)| {
            let k = match k {
                FileChangeKind::Created => "created",
                FileChangeKind::Modified => "modified",
                FileChangeKind::Deleted => "deleted",
            };
            format!("- {p} ({k}, +{a} -{r})")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn submission(op: Op) -> Submission {
    Submission { id: new_id(), op }
}

/// How a child's events reach the front-end.
#[derive(Debug, Clone)]
pub(super) enum Wrap {
    /// A `spawn_agent` subagent: `Event::Subagent`.
    Subagent { call_id: String },
    /// A group member working on an assignment: `Event::GroupMember`.
    Member { call_id: String, member: String },
}

impl Wrap {
    pub(super) fn call_id(&self) -> &str {
        match self {
            Wrap::Subagent { call_id } | Wrap::Member { call_id, .. } => call_id,
        }
    }
    fn wrap(&self, event: Event) -> Event {
        match self {
            Wrap::Subagent { call_id } => Event::Subagent { call_id: call_id.clone(), event: Box::new(event) },
            Wrap::Member { call_id, member } => Event::GroupMember { call_id: call_id.clone(), member: member.clone(), event: Box::new(event) },
        }
    }
}

/// A child thread to run: a subagent, or a group member's session.
pub(super) struct ChildSpec {
    pub rec: ThreadRecord,
    pub tools: ToolRegistry,
    pub role: SubagentRole,
    pub prompt: String,
    /// Pictures sent with the prompt.
    pub images: Vec<prism_protocol::ImageInput>,
    /// Sent once more when the first turn ends without a report.
    pub follow_up: Option<String>,
    pub group: Option<crate::agent::group::GroupCtx>,
    /// A group member's own copy of the work folder (its record's folder).
    pub copy: Option<Arc<crate::group::copies::WorkCopy>>,
}

pub(super) type TaskFuture = Pin<Box<dyn Future<Output = Result<Vec<String>, String>> + Send>>;

pub(super) enum ChildWork {
    Thread(Box<ChildSpec>),
    /// Work that is not an agent loop (an image member drawing).
    Task(TaskFuture),
}

pub(super) struct ChildJob {
    pub key: usize,
    pub wrap: Wrap,
    /// Shown with its approval requests ("asked by …").
    pub label: String,
    pub work: ChildWork,
}

/// How a child ended.
#[derive(Default)]
pub(super) struct ChildOutcome {
    /// The child's record and cost (None: it panicked, was dropped or never started).
    pub rec: Option<ThreadRecord>,
    pub cost: Option<f64>,
    pub reason: Option<TurnEndReason>,
    pub error: Option<String>,
    pub changes: Vec<FileChange>,
    pub ms: u64,
    /// A task's result.
    pub task: Option<Result<Vec<String>, String>>,
    /// It never started (the run was stopped).
    pub not_started: bool,
    /// It worked in its own copy of the folder.
    pub copy: Option<Arc<crate::group::copies::WorkCopy>>,
}

/// What [`Thread::run_children`] asks its caller while it runs.
pub(super) trait ChildHooks: Send {
    /// Whether the queued child `key` may start now (one writer at a time).
    fn can_start(&mut self, _key: usize) -> bool {
        true
    }
    fn started(&mut self, _key: usize) {}
    /// A child's event. True: stop every child (a budget ran out).
    fn on_event(&mut self, _key: usize, _ev: &Event) -> bool {
        false
    }
    /// Called about every 250 ms while children run. True: stop every child.
    fn tick(&mut self) -> bool {
        false
    }
    /// A child ended (before its outcome is handed back).
    fn finished(&mut self, _key: usize) {}
}

pub(super) struct NoHooks;
impl ChildHooks for NoHooks {}

/// Messages from the tasks that run the children.
#[allow(clippy::large_enum_variant)] // events pass through; boxing each delta buys nothing
enum Msg {
    Event(usize, Event),
    /// The child's task ended: its record and cost (`None`: it panicked or was dropped).
    Done(usize, Option<Box<(ThreadRecord, Option<f64>)>>),
    TaskDone(usize, Option<Result<Vec<String>, String>>),
}

/// A child that is running.
struct Running {
    /// None for a task (it takes no ops).
    ops: Option<mpsc::UnboundedSender<Submission>>,
    abort: tokio::task::AbortHandle,
    started: Instant,
    wrap: Wrap,
    label: String,
    reason: Option<TurnEndReason>,
    error: Option<String>,
    changes: Vec<FileChange>,
    /// The child's own id: owner of the background processes it starts.
    owner: String,
    copy: Option<Arc<crate::group::copies::WorkCopy>>,
}

#[allow(clippy::large_enum_variant)] // one per select; boxing the message buys nothing
enum Wake {
    Cancel,
    Deadline,
    Tick,
    Op(Option<Submission>),
    Msg(Option<Msg>),
}

/// An approval request of a child that waits for the user: (child key, tool, what).
type Ask = (usize, String, ApprovalKind);

impl Thread {
    /// Whether this thread offers `spawn_agent` (never inside a subagent, nor in a group).
    pub(super) fn subagents_enabled(&self) -> bool {
        self.subagent.is_none() && self.group.is_none() && self.config.agents.enabled
    }

    pub(super) fn agent_defs(&self) -> Vec<AgentDef> {
        discover(&self.cwd, self.skills_home.as_deref())
    }

    /// Run the `spawn_agent` calls `batch` (indices into `calls`) at the same
    /// time. Fills `results`; returns true if the turn was interrupted.
    pub(super) async fn run_subagents(&mut self, calls: &[Call], batch: Vec<usize>, results: &mut [Option<Part>]) -> bool {
        let defs = self.agent_defs();
        let jobs: Vec<(usize, Result<Job, String>)> = batch
            .iter()
            .enumerate()
            .map(|(k, &idx)| {
                let job = match job_from(&calls[idx].args, &defs, self.rec.mode, &self.rec.model) {
                    Ok(_) if k >= MAX_PER_STEP => Err(format!("Too many subagents in one step (at most {MAX_PER_STEP}). Start the rest after these have finished.")),
                    other => other,
                };
                (idx, job)
            })
            .collect();
        // One snapshot before agents that may change files: restoring it undoes their edits too.
        let writers: Vec<&str> = jobs.iter().filter_map(|(_, j)| j.as_ref().ok()).filter(|j| !j.read_only).map(|j| j.description.as_str()).collect();
        if !writers.is_empty() {
            let label = format!("before {SPAWN_TOOL}: {}", clip(&writers.join(", "), 60));
            if self.checkpoint(&label).await.is_err() {
                return true;
            }
        }
        let mut children = Vec::new();
        let mut meta: HashMap<usize, Job> = HashMap::new();
        for (idx, job) in jobs {
            let call = &calls[idx];
            self.emit(Event::ToolCallBegin {
                call_id: call.id.clone(),
                name: call.name.clone(),
                arguments: call.args.clone(),
                read_only: job.as_ref().map(|j| j.read_only).unwrap_or(true),
            });
            match job {
                Ok(job) => {
                    let spec = self.subagent_spec(&job);
                    children.push(ChildJob { key: idx, wrap: Wrap::Subagent { call_id: call.id.clone() }, label: job.description.clone(), work: ChildWork::Thread(Box::new(spec)) });
                    meta.insert(idx, job);
                }
                Err(e) => results[idx] = Some(self.finish_call(call, Ok(ToolOutput::err(e)), 0)),
            }
        }
        if children.is_empty() {
            return false;
        }
        let (outcomes, cancelled) = self.run_children(children, &mut NoHooks).await;
        for (idx, out) in outcomes {
            if let Some(job) = meta.remove(&idx) {
                results[idx] = Some(self.finish_subagent(&calls[idx], &job, out));
            }
        }
        cancelled
    }

    fn subagent_spec(&self, job: &Job) -> ChildSpec {
        let mode = if job.read_only { AgentMode::Plan } else { AgentMode::Build };
        let mut rec = new_record(new_id(), &self.cwd, self.rec.provider.clone(), job.model.clone(), self.rec.effort, mode, self.rec.approval_policy);
        rec.title = job.description.clone();
        // A subagent reaches the conversation's hosts, like the conversation.
        rec.ssh_hosts = self.rec.ssh_hosts.clone();
        ChildSpec {
            rec,
            tools: child_tools(&self.tools, &job.def),
            role: SubagentRole { agent: job.def.name.clone(), instructions: job.def.instructions.clone() },
            prompt: job.prompt.clone(),
            images: vec![],
            follow_up: None,
            group: None,
            copy: None,
        }
    }

    /// Run child threads (and tasks) at the same time, up to `[agents]
    /// max_parallel`; the rest wait (and `hooks.can_start` may hold one back).
    /// Their events are forwarded wrapped, their approval requests and
    /// questions go up to the user and the answers come back down. Returns
    /// each child's outcome by key, and whether the turn was interrupted.
    pub(super) async fn run_children(&mut self, jobs: Vec<ChildJob>, hooks: &mut dyn ChildHooks) -> (Vec<(usize, ChildOutcome)>, bool) {
        let max_parallel = self.config.agents.max_parallel.clamp(1, MAX_PARALLEL) as usize;
        let (tx, mut rx) = mpsc::unbounded_channel::<Msg>();
        let mut queue: VecDeque<ChildJob> = jobs.into();
        let mut running: HashMap<usize, Running> = HashMap::new();
        let mut outcomes: Vec<(usize, ChildOutcome)> = Vec::new();
        let mut asks: HashMap<String, Ask> = HashMap::new();
        let mut questions: HashMap<String, usize> = HashMap::new();
        let mut policy = self.rec.approval_policy;
        let mut cancelled = false;
        let mut stopping = false;
        let mut deadline: Option<tokio::time::Instant> = None;
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            if cancelled || stopping {
                for job in queue.drain(..) {
                    outcomes.push((job.key, ChildOutcome { not_started: true, ..Default::default() }));
                }
            }
            let mut i = 0;
            while running.len() < max_parallel && i < queue.len() {
                if !hooks.can_start(queue[i].key) {
                    i += 1;
                    continue;
                }
                let job = queue.remove(i).expect("index checked");
                hooks.started(job.key);
                let key = job.key;
                let r = self.start_child(job, &tx);
                running.insert(key, r);
            }
            if running.is_empty() && queue.is_empty() {
                break;
            }
            self.tell_members(&running).await;
            let cancel = self.cancel.clone();
            let ops_closed = self.ops_closed;
            let until = deadline.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(86_400));
            let wake = tokio::select! {
                biased;
                _ = cancel.cancelled(), if !cancelled => Wake::Cancel,
                _ = tokio::time::sleep_until(until), if deadline.is_some() => Wake::Deadline,
                op = self.ops.recv(), if !ops_closed => Wake::Op(op),
                m = rx.recv() => Wake::Msg(m),
                _ = tick.tick() => Wake::Tick,
            };
            let mut stop_all = false;
            match wake {
                Wake::Cancel => {
                    cancelled = true;
                    deadline = Some(tokio::time::Instant::now() + STOP_GRACE);
                    for r in running.values() {
                        if let Some(ops) = &r.ops {
                            let _ = ops.send(submission(Op::Interrupt));
                        } else {
                            r.abort.abort();
                        }
                    }
                }
                Wake::Deadline => {
                    // Still not stopped: drop them (each reports `Done(None)`).
                    deadline = None;
                    for r in running.values() {
                        r.abort.abort();
                    }
                }
                Wake::Tick => stop_all = hooks.tick(),
                Wake::Op(op) => {
                    self.handle_turn_op(op).await;
                    self.pass_on_answers(&mut asks, &mut questions, &running);
                    if self.rec.approval_policy != policy {
                        policy = self.rec.approval_policy;
                        for r in running.values() {
                            if let Some(ops) = &r.ops {
                                let _ = ops.send(submission(Op::SetApprovalPolicy { policy }));
                            }
                        }
                    }
                }
                Wake::Msg(Some(Msg::Event(key, ev))) => {
                    stop_all = hooks.on_event(key, &ev);
                    self.on_child_event(key, ev, &mut running, &mut asks, &mut questions);
                }
                Wake::Msg(Some(Msg::Done(key, out))) => {
                    if let Some(r) = running.remove(&key) {
                        asks.retain(|_, a| a.0 != key);
                        questions.retain(|_, k| *k != key);
                        // Like Claude Code: what a subagent left running stops with it.
                        if let Some(bg) = &self.background {
                            bg.stop_owner(&r.owner).await;
                        }
                        hooks.finished(key);
                        let (rec, cost) = match out.map(|b| *b) {
                            Some((rec, cost)) => (Some(rec), cost),
                            None => (None, None),
                        };
                        let ms = r.started.elapsed().as_millis() as u64;
                        outcomes.push((key, ChildOutcome { rec, cost, reason: r.reason, error: r.error, changes: r.changes, ms, task: None, not_started: false, copy: r.copy }));
                    }
                }
                Wake::Msg(Some(Msg::TaskDone(key, res))) => {
                    if let Some(r) = running.remove(&key) {
                        hooks.finished(key);
                        let ms = r.started.elapsed().as_millis() as u64;
                        let res = res.unwrap_or_else(|| Err(if cancelled { "Stopped by the user.".into() } else { "The task stopped before it finished.".into() }));
                        outcomes.push((key, ChildOutcome { ms, task: Some(res), ..Default::default() }));
                    }
                }
                Wake::Msg(None) => break,
            }
            if stop_all && !stopping {
                stopping = true;
                deadline.get_or_insert_with(|| tokio::time::Instant::now() + STOP_GRACE);
                for r in running.values() {
                    if let Some(ops) = &r.ops {
                        let _ = ops.send(submission(Op::Interrupt));
                    } else {
                        r.abort.abort();
                    }
                }
            }
        }
        (outcomes, cancelled)
    }

    /// Members at work hear what the person just said to them in the room, in
    /// the middle of their work (see `agent::group::Say`).
    async fn tell_members(&mut self, running: &HashMap<usize, Running>) {
        for i in 0..self.room_says.len() {
            for who in self.room_says[i].waiting() {
                let ops = running.values().find_map(|r| match &r.wrap {
                    Wrap::Member { member, .. } if *member == who && r.reason.is_none() => r.ops.clone(),
                    _ => None,
                });
                let Some(ops) = ops else { continue };
                let images = if self.member_sees(&who).await { self.room_says[i].images.clone() } else { vec![] };
                let text = self.room_says[i].aside();
                if ops.send(submission(Op::UserMessage { text, images })).is_ok() {
                    self.room_says[i].told.insert(who);
                }
            }
        }
    }

    fn start_child(&mut self, job: ChildJob, tx: &mpsc::UnboundedSender<Msg>) -> Running {
        let ChildJob { key, wrap, label, work } = job;
        let spec = match work {
            ChildWork::Task(fut) => {
                let task = tokio::spawn(fut);
                let abort = task.abort_handle();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let _ = tx.send(Msg::TaskDone(key, task.await.ok()));
                });
                return Running { ops: None, abort, started: Instant::now(), wrap, label, reason: None, error: None, changes: Vec::new(), owner: String::new(), copy: None };
            }
            ChildWork::Thread(spec) => *spec,
        };
        let (op_tx, op_rx) = mpsc::unbounded_channel::<Submission>();
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<Event>();
        let env = ThreadEnv {
            config: self.config.clone(),
            services: self.services.clone(),
            tools: spec.tools,
            store: None,
            checkpoints: None,
            skills_home: self.skills_home.clone(),
            background: self.background.clone(),
            ssh: self.ssh.clone(),
        };
        let owner = spec.rec.id.clone();
        let mut child = Thread::new(env, spec.rec, op_rx, ev_tx);
        // Its background processes show in this conversation (and stop when it ends).
        child.conversation = self.conversation.clone();
        child.subagent = Some(spec.role);
        // A chat's subagent shares its run (spend, the caps, approvals while
        // away); a group's member works in the group's state instead.
        child.chat_run = if spec.group.is_some() { None } else { self.chat_run.clone() };
        child.group = spec.group;
        child.project = spec.copy.as_ref().map(|c| c.main().to_path_buf()).or_else(|| self.project.clone());
        child.copy = spec.copy;
        let (copy, kept) = (child.copy.clone(), child.copy.clone());
        child.session = self.session.clone();
        child.native_search_refused = self.native_search_refused;
        let prompt = spec.prompt;
        let images = spec.images;
        let follow_up = spec.follow_up;
        let task = tokio::spawn(async move {
            child.prepare().await;
            let turn: Pin<Box<dyn Future<Output = ()> + Send + '_>> = Box::pin(child.run_turn(user_message(prompt, images)));
            turn.await;
            // Finished without a word: ask once for the short report.
            if let Some(f) = follow_up {
                let finished = child.rec.messages.last().is_some_and(|m| m.role == Role::Assistant);
                if finished && final_report_since(&child.rec.messages).is_none() && !child.cancel.is_cancelled() {
                    let turn: Pin<Box<dyn Future<Output = ()> + Send + '_>> = Box::pin(child.run_turn(user_message(f, vec![])));
                    turn.await;
                }
            }
            // Its own copy of the folder: bring the work into the real one.
            child.bring_back().await;
            (child.rec, child.cost)
        });
        let abort = task.abort_handle();
        let tx = tx.clone();
        tokio::spawn(async move {
            while let Some(mut ev) = ev_rx.recv().await {
                if let Some(c) = &copy {
                    super::group::event_out_of_copy(c, &mut ev);
                }
                if tx.send(Msg::Event(key, ev)).is_err() {
                    break;
                }
            }
            let out = task.await.ok().map(Box::new);
            let _ = tx.send(Msg::Done(key, out));
        });
        Running { ops: Some(op_tx), abort, started: Instant::now(), wrap, label, reason: None, error: None, changes: Vec::new(), owner, copy: kept }
    }

    /// Pass the user's answers to children's approval requests and questions on.
    fn pass_on_answers(&mut self, asks: &mut HashMap<String, Ask>, questions: &mut HashMap<String, usize>, running: &HashMap<usize, Running>) {
        let ready: Vec<String> = asks.keys().filter(|id| self.approvals.contains_key(*id)).cloned().collect();
        for id in ready {
            let (Some(decision), Some((key, tool, kind))) = (self.approvals.remove(&id), asks.remove(&id)) else { continue };
            // "Allow for this conversation" holds for the conversation too.
            if decision == ApprovalDecision::ApproveForSession {
                self.session.record(&tool, &kind);
            }
            // "Deny and stop" in a turn that is the person's own ends the whole
            // turn: this one stops, its subagents are interrupted and the asking
            // call is closed as cancelled (nothing is passed on, so no subagent
            // takes another step first). In a group's turn or a Keep working
            // wake the work goes on: it is a deny for the subagent.
            let mut decision = decision;
            if decision == ApprovalDecision::Abort {
                if self.group.is_none() && self.subagent.is_none() && !self.run_working() {
                    self.cancel.cancel();
                    continue;
                }
                decision = ApprovalDecision::Deny;
            }
            if let Some(ops) = running.get(&key).and_then(|r| r.ops.as_ref()) {
                let _ = ops.send(submission(Op::Approval { request_id: id, decision }));
            }
        }
        let ready: Vec<String> = questions.keys().filter(|id| self.answers.contains_key(*id)).cloned().collect();
        for id in ready {
            let (Some(answer), Some(key)) = (self.answers.remove(&id), questions.remove(&id)) else { continue };
            if let Some(ops) = running.get(&key).and_then(|r| r.ops.as_ref()) {
                let _ = ops.send(submission(Op::Answer { request_id: id, answer: answer.text, picks: answer.picks }));
            }
        }
    }

    fn on_child_event(&mut self, key: usize, ev: Event, running: &mut HashMap<usize, Running>, asks: &mut HashMap<String, Ask>, questions: &mut HashMap<String, usize>) {
        let Some(r) = running.get_mut(&key) else { return };
        match &ev {
            Event::ShutdownComplete | Event::TitleChanged { .. } => return,
            // The group's state is the conversation's: it goes up as it is.
            Event::GroupUpdate { .. } | Event::Persistent { .. } | Event::PersistentNotify { .. } => {
                self.emit(ev);
                return;
            }
            // A question for the person, from a member (or a member's helper).
            Event::Question { request_id, from, question, category, default, items, .. } => {
                questions.insert(request_id.clone(), key);
                let up = Event::Question {
                    request_id: request_id.clone(),
                    call_id: r.wrap.call_id().to_string(),
                    from: from.clone(),
                    question: question.clone(),
                    category: *category,
                    default: default.clone(),
                    items: items.clone(),
                };
                self.emit(r.wrap.wrap(ev));
                self.emit(up);
                return;
            }
            Event::FileChanges { changes, .. } => r.changes.extend(changes.iter().cloned()),
            Event::TurnComplete { reason, .. } => r.reason = Some(*reason),
            Event::Error { message, .. } => r.error = Some(message.clone()),
            _ => {}
        }
        let ask = match &ev {
            Event::ApprovalRequest { request_id, call_id, tool, approval, .. } => {
                Some((request_id.clone(), call_id.clone(), tool.clone(), approval.clone()))
            }
            _ => None,
        };
        self.emit(r.wrap.wrap(ev));
        if let Some((request_id, sub_call, tool, approval)) = ask {
            asks.insert(request_id.clone(), (key, tool.clone(), approval.clone()));
            self.emit(Event::ApprovalRequest {
                request_id,
                call_id: r.wrap.call_id().to_string(),
                tool,
                approval,
                subagent: Some(SubagentRef { call_id: sub_call, label: r.label.clone() }),
            });
        }
    }

    /// The `spawn_agent` result of a subagent that ended.
    fn finish_subagent(&mut self, call: &Call, job: &Job, out: ChildOutcome) -> Part {
        let ms = out.ms;
        let Some(rec) = out.rec else {
            return self.finish_call(call, Ok(ToolOutput::err("The subagent stopped before it could finish.")), ms);
        };
        let cost = out.cost;
        let reason = out.reason.unwrap_or(TurnEndReason::Error);
        let report = final_report(&rec.messages);
        let last = |prefix: &str| report.as_deref().map(|t| format!("\n\n{prefix}\n\n{t}")).unwrap_or_default();
        let (mut content, is_error) = match reason {
            TurnEndReason::Completed => (report.clone().unwrap_or_else(|| "The subagent finished without writing a report.".into()), false),
            TurnEndReason::MaxSteps => (format!("The subagent reached the step limit before it finished.{}", last("Its last message:")), false),
            TurnEndReason::Interrupted => (format!("The subagent was interrupted by the user.{}", last("Its last message:")), true),
            TurnEndReason::Error => (format!("The subagent failed: {}", out.error.as_deref().unwrap_or("unknown error")), true),
        };
        if !out.changes.is_empty() {
            content.push_str("\n\nFiles changed by the subagent:\n");
            content.push_str(&changes_summary(&out.changes));
        }
        // Its tokens count toward this conversation.
        self.rec.total_usage.add(&rec.total_usage);
        if let Some(c) = cost {
            self.cost = Some(self.cost.unwrap_or(0.0) + c);
        }
        self.emit_token_usage();
        self.rec.subagents.insert(
            call.id.clone(),
            SubagentRecord {
                agent: job.def.name.clone(),
                description: job.description.clone(),
                provider: rec.provider,
                model: rec.model,
                mode: rec.mode,
                messages: rec.messages,
                file_changes: rec.file_changes,
                total_usage: rec.total_usage,
                reason: Some(reason),
                notices: rec.notices,
            },
        );
        self.finish_call(call, Ok(ToolOutput { content, is_error, changes: out.changes, sandbox_denied: None, audit: None }), ms)
    }
}

/// The report of the latest turn: text of an assistant message after the last user prompt.
pub(super) fn final_report_since(messages: &[prism_protocol::Message]) -> Option<String> {
    let from = messages.iter().rposition(|m| m.role == Role::User && m.parts.iter().any(|p| matches!(p, Part::Text { .. }))).map(|i| i + 1).unwrap_or(0);
    final_report(&messages[from..])
}

pub(super) fn changes_summary_of(changes: &[FileChange]) -> String {
    changes_summary(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtins_and_spec() {
        let defs = builtin_agents();
        assert_eq!(defs.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["general", "explorer"]);
        let spec = spawn_spec(&defs);
        assert_eq!(spec.name, SPAWN_TOOL);
        assert!(spec.description.contains("- explorer (read-only):"));
        assert_eq!(spec.parameters["properties"]["agent"]["enum"], json!(["general", "explorer"]));
    }

    #[test]
    fn custom_agent_file() {
        let text = "---\nname: reviewer\ndescription: Reviews code for bugs.\ntools: Read, Grep, Glob, Bash(git diff:*)\nmodel: sonnet\n---\n\nReview like an owner.\n";
        let d = parse_agent(text, "file", None).unwrap();
        assert_eq!(d.name, "reviewer");
        assert_eq!(d.tools.as_deref(), Some(&["read_file".to_string(), "grep".into(), "list_dir".into(), "shell".into()][..]));
        assert_eq!(d.model, None, "Claude aliases fall back to the conversation's model");
        assert_eq!(d.instructions, "Review like an owner.");
        assert!(!d.read_only);

        let d = parse_agent("---\ndescription: x\nread_only: true\nmodel: qwen-small\ntools:\n  - read_file\n  - grep\n---\nbody", "scout", None).unwrap();
        assert_eq!(d.name, "scout");
        assert!(d.read_only);
        assert_eq!(d.model.as_deref(), Some("qwen-small"));
        assert_eq!(d.tools.as_deref(), Some(&["read_file".to_string(), "grep".into()][..]));

        assert!(parse_agent("no frontmatter", "x", None).is_err());
        assert!(parse_agent("---\nname: a b\ndescription: x\n---\n", "x", None).is_err());
        assert!(parse_agent("---\nname: a\n---\n", "x", None).is_err());
    }

    #[test]
    fn discovery_and_precedence() {
        let home = tempfile::tempdir().unwrap();
        let proj = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(proj.path().join(".git")).unwrap();
        let pa = proj.path().join(".prism/agents");
        let ua = home.path().join("agents");
        std::fs::create_dir_all(&pa).unwrap();
        std::fs::create_dir_all(&ua).unwrap();
        std::fs::write(pa.join("explorer.md"), "---\ndescription: project explorer\nread_only: true\n---\nP").unwrap();
        std::fs::write(ua.join("explorer.md"), "---\ndescription: user explorer\n---\nU").unwrap();
        std::fs::write(ua.join("docs.md"), "---\ndescription: writes docs\n---\nD").unwrap();
        std::fs::write(ua.join("broken.md"), "nothing").unwrap();
        std::fs::write(ua.join("notes.txt"), "---\ndescription: not md\n---\n").unwrap();
        let defs = discover(proj.path(), Some(home.path()));
        let names: Vec<&str> = defs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["general", "explorer", "docs"]);
        assert_eq!(defs[1].description, "project explorer", "the project's file wins");
        assert!(defs[1].path.is_some());
        assert_eq!(discover(proj.path(), None).len(), 2);
    }

    #[test]
    fn jobs_from_arguments() {
        let defs = builtin_agents();
        let j = job_from(&json!({"description": "find uses", "prompt": "Find X", "agent": "Explorer"}), &defs, AgentMode::Build, "m").unwrap();
        assert_eq!(j.def.name, "explorer");
        assert!(j.read_only);
        assert_eq!(j.model, "m");
        let j = job_from(&json!({"prompt": "Fix the bug in a.rs\nmore"}), &defs, AgentMode::Build, "m").unwrap();
        assert_eq!(j.def.name, "general");
        assert!(!j.read_only);
        assert_eq!(j.description, "Fix the bug in a.rs");
        let j = job_from(&json!({"prompt": "x", "subagent_type": "general"}), &defs, AgentMode::Plan, "m").unwrap();
        assert!(j.read_only, "plan mode keeps every subagent read-only");
        assert!(job_from(&json!({"description": "d"}), &defs, AgentMode::Build, "m").unwrap_err().contains("prompt"));
        assert!(job_from(&json!({"prompt": "p", "agent": "nope"}), &defs, AgentMode::Build, "m").unwrap_err().contains("general, explorer"));
    }

    #[test]
    fn summary_merges_paths() {
        let fc = |p: &str, k, a, r| FileChange { path: p.into(), kind: k, added: a, removed: r, diff: String::new(), host: None, backup: None, note: None };
        let s = changes_summary(&[fc("a.rs", FileChangeKind::Created, 3, 0), fc("b.rs", FileChangeKind::Modified, 1, 1), fc("a.rs", FileChangeKind::Modified, 2, 1)]);
        assert_eq!(s, "- a.rs (created, +5 -1)\n- b.rs (modified, +1 -1)");
    }
}

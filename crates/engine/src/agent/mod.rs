//! Agent loop. One [`Thread`] per conversation runs in its own tokio task;
//! ops come in through a channel, events go out through another
//! (see [`crate::ThreadHandle`]).
//!
//! Layout:
//! - `mod.rs`    — thread state, task main loop, op handling, cancellation-aware `drive`.
//! - `turn.rs`   — one turn: model streaming, message assembly, tool execution & approvals.
//! - `compact.rs`— driving context compaction (summary model call).
//! - `prompt.rs` — system prompt.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use futures::StreamExt;
use prism_config::Config;
use prism_protocol::{
    AgentMode, ApprovalDecision, ApprovalPolicy, CheckpointInfo, Effort, ErrorCode, Event, Message,
    ModelInfo, ModelRequest, Op, Part, ProviderErrorInfo, StreamEvent, Submission, ThreadRecord,
    Usage,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::context::{self, breakdown};
use crate::engine::ThreadHandle;
use crate::policy::SessionApprovals;
use crate::provider::{Provider, ProviderError};
use crate::store::checkpoint::CheckpointStore;
use crate::store::ThreadStore;
use crate::tools::ToolRegistry;

mod compact;
pub(crate) mod group;
pub mod persist;
pub mod prompt;
mod reply;
pub mod subagent;
mod turn;
mod verify;

/// Workspace snapshotting used before mutating tool calls.
pub trait Checkpointer: Send + Sync {
    /// Blocking.
    fn snapshot(&self, label: &str, turn: u32) -> anyhow::Result<CheckpointInfo>;
    /// Blocking.
    fn restore(&self, checkpoint_id: &str) -> anyhow::Result<()>;
    /// What changed between two snapshots (stat, then the patch), at most
    /// `max` characters. Blocking.
    fn diff(&self, _from: &str, _to: &str, _max: usize) -> anyhow::Result<String> {
        anyhow::bail!("this checkpoint store can't show changes")
    }
}

impl Checkpointer for CheckpointStore {
    fn snapshot(&self, label: &str, turn: u32) -> anyhow::Result<CheckpointInfo> {
        CheckpointStore::snapshot(self, label, turn)
    }
    fn restore(&self, checkpoint_id: &str) -> anyhow::Result<()> {
        CheckpointStore::restore(self, checkpoint_id)
    }
    fn diff(&self, from: &str, to: &str, max: usize) -> anyhow::Result<String> {
        CheckpointStore::diff(self, from, to, max)
    }
}

/// Opens the checkpointer for a workspace (blocking; called via `spawn_blocking`).
pub type CheckpointOpener =
    Arc<dyn Fn(&Path) -> anyhow::Result<Arc<dyn Checkpointer>> + Send + Sync>;

/// The real hidden-git checkpoint store.
pub fn default_checkpoint_opener() -> CheckpointOpener {
    Arc::new(|p: &Path| Ok(Arc::new(CheckpointStore::open(p)?) as Arc<dyn Checkpointer>))
}

/// Services a thread needs from its host (the [`crate::Engine`], or mocks in tests).
#[async_trait]
pub trait Services: Send + Sync {
    /// Build (or fetch a cached) provider adapter for a provider id from config.
    fn provider(&self, provider_id: &str) -> anyhow::Result<Arc<dyn Provider>>;
    /// Model metadata (context window, prices).
    async fn model_info(&self, provider_id: &str, model: &str) -> Option<ModelInfo>;
    /// Current settings generation of a provider; `None` = the provider no
    /// longer exists. Threads rebuild their adapter when it changes.
    fn provider_generation(&self, _provider_id: &str) -> Option<u64> {
        Some(0)
    }
    /// Provider config (for plain-language error context).
    fn provider_config(&self, _provider_id: &str) -> Option<prism_config::ProviderConfig> {
        None
    }
    /// The provider's server said this model takes no images: `model_info`
    /// says so from now on.
    fn images_refused(&self, _provider_id: &str, _model: &str) {}
    /// The host's current settings. Threads re-read them before every model
    /// request, so a change in Settings (step limit, shell rules, output limit,
    /// compaction threshold) reaches conversations that are already open.
    /// `None` = keep the snapshot the thread was built with.
    fn current_config(&self) -> Option<Config> {
        None
    }
    /// Draw pictures for an image member of a group and save them in
    /// `job.out_dir`. Returns the saved files (absolute paths).
    async fn generate_image(&self, _job: crate::group::ImageJob) -> anyhow::Result<Vec<PathBuf>> {
        anyhow::bail!("image generation is not available here")
    }
    /// Have an image model draw icons for a group. Returns once it started
    /// (the room shows the pictures); fails with [`crate::images::icon::NO_MODEL`]
    /// or [`crate::images::icon::BUSY`]. `by`: the member that asks.
    async fn draw_group_icon(&self, _group: &prism_protocol::Group, _text: &str, _by: &str) -> anyhow::Result<()> {
        anyhow::bail!(crate::images::icon::NO_MODEL)
    }
    /// How many reference pictures an image model takes. None: no known limit.
    async fn reference_limit(&self, _provider: &str, _model: &str) -> Option<usize> {
        None
    }
    /// Keep working: the engine's clock, run index, kill file and presence.
    /// None: no Keep working here (runs still work, on the system clock).
    fn persistent_hub(&self) -> Option<Arc<crate::persistent::Hub>> {
        None
    }
}

/// Everything a thread task is constructed with.
pub struct ThreadEnv {
    /// Config snapshot (max_steps, limits, shell rules ...).
    pub config: Config,
    pub services: Arc<dyn Services>,
    pub tools: ToolRegistry,
    /// Where to persist the thread (None = in-memory only).
    pub store: Option<ThreadStore>,
    /// None disables checkpoints.
    pub checkpoints: Option<CheckpointOpener>,
    /// `$PRISM_HOME`, for user skills. None disables skills (tests).
    pub skills_home: Option<PathBuf>,
    /// Background processes (`shell` with `background: true`). None: not available.
    pub background: Option<Arc<crate::tools::Background>>,
    /// SSH hosts. None: hosts can't be attached (the `ssh_*` tools are never offered).
    pub ssh: Option<Arc<crate::ssh::SshManager>>,
}

/// A fresh, empty thread record.
pub fn new_record(
    id: String,
    cwd: &Path,
    provider: String,
    model: String,
    effort: Effort,
    mode: AgentMode,
    approval_policy: ApprovalPolicy,
) -> ThreadRecord {
    let now = now_rfc3339();
    ThreadRecord {
        id,
        title: String::new(),
        title_by: None,
        cwd: cwd.display().to_string(),
        provider,
        model,
        effort,
        mode,
        approval_policy,
        created_at: now.clone(),
        updated_at: now,
        messages: vec![],
        plan: vec![],
        checkpoints: vec![],
        total_usage: Usage::default(),
        context_tokens: 0,
        context_breakdown: None,
        file_changes: Default::default(),
        subagents: Default::default(),
        notices: vec![],
        group: None,
        folded: Vec::new(),
        repo_map: None,
        ssh_hosts: vec![],
        persistent: None,
        past_runs: vec![],
        replies: vec![],
        turn_checkpoint: None,
        extra_prompt: None,
    }
}

pub(crate) fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Spawn a thread task for `record` (new or resumed). The first event is `SessionConfigured`.
pub fn spawn_thread(env: ThreadEnv, record: ThreadRecord) -> ThreadHandle {
    let (op_tx, op_rx) = mpsc::unbounded_channel::<Submission>();
    let (ev_tx, ev_rx) = mpsc::unbounded_channel::<Event>();
    let id = record.id.clone();
    let thread = Thread::new(env, record, op_rx, ev_tx);
    tokio::spawn(thread.run());
    ThreadHandle {
        id,
        ops: op_tx,
        events: ev_rx,
    }
}

/// Run a plain (tool-less) request and collect the visible text.
pub async fn collect_text(
    provider: Arc<dyn Provider>,
    req: ModelRequest,
) -> Result<(String, Option<Usage>), ProviderError> {
    let mut stream = provider.stream(req).await?;
    let mut text = String::new();
    let mut usage = None;
    while let Some(ev) = stream.next().await {
        match ev? {
            StreamEvent::TextDelta { text: t } => text.push_str(&t),
            StreamEvent::Usage { usage: u } => context::merge_usage(&mut usage, &u),
            _ => {}
        }
    }
    Ok((text, usage))
}

/// Marker error: the running turn was cancelled.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Cancelled;

enum DriveEv<T> {
    Done(T),
    Op(Option<Submission>),
    Cancelled,
}

pub(crate) struct Thread {
    config: Config,
    services: Arc<dyn Services>,
    tools: ToolRegistry,
    store: Option<ThreadStore>,
    checkpoint_opener: Option<CheckpointOpener>,
    pub(crate) skills_home: Option<PathBuf>,
    checkpointer: Option<Arc<dyn Checkpointer>>,
    checkpoints_disabled: bool,

    rec: ThreadRecord,
    cwd: PathBuf,
    provider: Option<Arc<dyn Provider>>,
    /// Generation the cached `provider` was built for.
    provider_gen: Option<u64>,
    model_info: Option<ModelInfo>,
    session: SessionApprovals,
    cost: Option<f64>,
    last_usage: Usage,
    /// Number of messages already accounted for in `rec.context_tokens`.
    msgs_at_usage: usize,
    /// The size of the latest request's prompt and tool definitions, for
    /// `ContextPart`s. None before the first one.
    fixed: Option<breakdown::Fixed>,
    /// The provider refused its hosted web search once; don't ask again.
    native_search_refused: bool,
    /// The server refused to continue a final assistant message (its chat
    /// template can't): continue cut-off replies with a user nudge instead.
    prefill_refused: bool,
    /// A larger output budget for the rest of the turn, after a tool call
    /// the output limit cut off.
    output_boost: Option<u32>,
    /// Set when this thread is a subagent of another one.
    subagent: Option<subagent::SubagentRole>,
    background: Option<Arc<crate::tools::Background>>,
    /// SSH hosts (see [`ThreadEnv::ssh`]).
    ssh: Option<Arc<crate::ssh::SshManager>>,
    /// The conversation shown to the user (a subagent's is its parent's).
    conversation: String,
    /// Set in a group conversation (the lead) and in its members' sessions.
    group: Option<group::GroupCtx>,
    /// What the person sent with the room message being answered (attachments for members).
    room_inputs: group::RoomInputs,
    /// Answers to `Event::Question`s, by request id.
    answers: HashMap<String, prism_protocol::AskReply>,
    /// Keep working: the wake in progress.
    wake: Option<persist::WakeState>,
    /// Keep working in a chat (no group): its run, shared with the subagents
    /// it starts. None in a group's threads.
    chat_run: Option<persist::ChatRunCell>,

    events: mpsc::UnboundedSender<Event>,
    ops: mpsc::UnboundedReceiver<Submission>,
    ops_closed: bool,
    tool_events_tx: mpsc::UnboundedSender<Event>,
    tool_events_rx: mpsc::UnboundedReceiver<Event>,

    // Turn state.
    cancel: CancellationToken,
    in_turn: bool,
    /// How the latest turn ended.
    ended: Option<prism_protocol::TurnEndReason>,
    /// A group member at work in its own copy of the work folder (`cwd` is the copy).
    copy: Option<Arc<crate::group::copies::WorkCopy>>,
    /// The work folder itself, in such a copy (also for a member's helpers there).
    project: Option<PathBuf>,
    turn_index: u32,
    pending_user: Vec<Message>,
    /// A group's room: a round goes on (a message can be for a member).
    in_round: bool,
    /// Lines the person @mentioned members in while the round went on.
    room_says: VecDeque<group::Say>,
    /// What members answered to those inside the lead's turn: (who, reply).
    room_replies: Vec<(String, String)>,
    approvals: HashMap<String, ApprovalDecision>,
    deferred: VecDeque<Op>,
    shutdown: bool,
    /// Answering a prompt again with an adjustment (`Op::Regenerate`): the
    /// prompt's index and what to add to it, for this turn's requests only.
    adjust: Option<(usize, prism_protocol::Adjust)>,
}

impl Thread {
    fn new(
        env: ThreadEnv,
        rec: ThreadRecord,
        ops: mpsc::UnboundedReceiver<Submission>,
        events: mpsc::UnboundedSender<Event>,
    ) -> Self {
        let (tool_events_tx, tool_events_rx) = mpsc::unbounded_channel();
        let cwd = PathBuf::from(&rec.cwd);
        // Without a recorded context size, estimate the whole history.
        let msgs_at_usage = if rec.context_tokens > 0 {
            rec.messages.len()
        } else {
            0
        };
        let last_usage = Usage::default();
        // Count user turns in a resumed history so checkpoint turn indices keep increasing.
        let turn_index = rec
            .messages
            .iter()
            .filter(|m| m.role == prism_protocol::Role::User)
            .count() as u32;
        Self {
            config: env.config,
            services: env.services,
            tools: env.tools,
            store: env.store,
            checkpoint_opener: env.checkpoints,
            skills_home: env.skills_home,
            checkpointer: None,
            checkpoints_disabled: false,
            native_search_refused: false,
            prefill_refused: false,
            output_boost: None,
            subagent: None,
            background: env.background,
            ssh: env.ssh,
            conversation: rec.id.clone(),
            group: None,
            room_inputs: group::RoomInputs::default(),
            answers: HashMap::new(),
            wake: None,
            chat_run: rec.group.is_none().then(|| persist::chat_run_of(&rec)),
            rec,
            cwd,
            provider: None,
            provider_gen: None,
            model_info: None,
            session: SessionApprovals::default(),
            cost: None,
            last_usage,
            msgs_at_usage,
            fixed: None,
            events,
            ops,
            ops_closed: false,
            tool_events_tx,
            tool_events_rx,
            cancel: CancellationToken::new(),
            in_turn: false,
            ended: None,
            copy: None,
            project: None,
            turn_index,
            pending_user: vec![],
            in_round: false,
            room_says: VecDeque::new(),
            room_replies: vec![],
            approvals: HashMap::new(),
            deferred: VecDeque::new(),
            shutdown: false,
            adjust: None,
        }
        .with_group()
    }

    pub(crate) fn emit(&self, ev: Event) {
        let _ = self.events.send(ev);
    }

    fn warn(&self, message: impl Into<String>) {
        let message = message.into();
        tracing::warn!(target: "prism::turn", thread = %self.rec.id, "{message}");
        self.emit(Event::Warning { message });
    }

    /// A provider failure for Prism's log: where (conversation, provider,
    /// model), the code, HTTP status and retry hint, and the raw error cut
    /// short (no message text is in it).
    fn log_provider_error(&self, what: &str, info: &ProviderErrorInfo) {
        let detail: String = info.detail.as_deref().unwrap_or(&info.message).chars().take(600).collect();
        tracing::warn!(
            target: "prism::provider",
            thread = %self.rec.id,
            provider = %info.provider.as_deref().unwrap_or(&self.rec.provider),
            model = %self.rec.model,
            code = %info.code,
            status = ?info.status,
            retry_after = ?info.retry_after_secs,
            "{what}: {detail}"
        );
    }

    fn context_window(&self) -> u64 {
        self.model_info
            .as_ref()
            .and_then(|m| m.context_window)
            .unwrap_or(context::DEFAULT_CONTEXT_WINDOW)
    }

    fn emit_session_configured(&self) {
        self.emit(Event::SessionConfigured {
            thread_id: self.rec.id.clone(),
            provider: self.rec.provider.clone(),
            model: self.rec.model.clone(),
            cwd: self.rec.cwd.clone(),
            effort: self.rec.effort,
            mode: self.rec.mode,
            approval_policy: self.rec.approval_policy,
            context_window: Some(self.context_window()),
            ssh_hosts: self.rec.ssh_hosts.clone(),
            extra_prompt: self.rec.extra_prompt.clone(),
        });
    }

    fn emit_token_usage(&self) {
        self.emit_token_usage_with(None);
    }

    /// Token usage, with the numbers of the reply that just finished.
    fn emit_token_usage_with(&self, reply: Option<prism_protocol::ReplyStats>) {
        self.emit(Event::TokenUsage {
            last: self.last_usage,
            total: self.rec.total_usage,
            context_tokens: self.rec.context_tokens,
            context_window: Some(self.context_window()),
            cost_usd: self.cost,
            reply,
            breakdown: self.rec.context_breakdown.clone(),
        });
    }

    /// Persist the record (only once it has messages).
    fn save(&mut self) {
        self.rec.updated_at = now_rfc3339();
        self.store();
    }

    /// [`Self::save`], leaving the time of its last activity.
    fn store(&mut self) {
        self.sync_group();
        self.sync_chat_run();
        // Nothing said yet: no file. One that was written is brought up to
        // date (its first message was taken back).
        if self.rec.messages.is_empty() && !self.store.as_ref().is_some_and(|s| s.exists(&self.rec.id)) {
            return;
        }
        if let Some(store) = &self.store {
            if let Err(e) = store.save(&self.rec) {
                self.warn(format!("failed to save thread: {e:#}"));
            }
        }
    }

    /// The provider adapter for the current thread provider. Rebuilt (and
    /// model info refreshed, `ProviderUpdated` emitted) when the provider's
    /// settings changed since it was built; a deleted provider is an error
    /// with code `provider_deleted`.
    pub(crate) async fn ensure_provider(&mut self) -> Result<Arc<dyn Provider>, ProviderErrorInfo> {
        let id = self.rec.provider.clone();
        let Some(gen) = self.services.provider_generation(&id) else {
            self.provider = None;
            self.provider_gen = None;
            return Err(ProviderErrorInfo::new(ErrorCode::ProviderDeleted)
                .with_message(format!(
                    "The provider '{id}' was deleted. Pick another model to continue."
                ))
                .with_provider(id));
        };
        if let (Some(p), Some(g)) = (&self.provider, self.provider_gen) {
            if g == gen {
                return Ok(p.clone());
            }
        }
        let rebuilt = self.provider.is_some();
        let p = self.services.provider(&id).map_err(|e| {
            let info = ProviderErrorInfo::new(ErrorCode::InvalidConfig)
                .with_message(format!("The provider '{id}' is not usable: {e:#}"))
                .with_detail(format!("{e:#}"));
            crate::provider::contextualize(info, &id, self.services.provider_config(&id).as_ref())
        })?;
        self.provider = Some(p.clone());
        self.provider_gen = Some(gen);
        if rebuilt {
            self.model_info = self.services.model_info(&id, &self.rec.model).await;
            self.emit(Event::ProviderUpdated {
                provider: id,
                generation: gen,
            });
        }
        Ok(p)
    }

    /// Emit a provider failure as a structured error event.
    pub(crate) fn emit_provider_error(&self, info: ProviderErrorInfo) {
        self.log_provider_error("provider error", &info);
        self.emit(Event::provider_error(info));
    }

    /// The error that ends a turn: shown now, and kept in the record at this
    /// point of the history so the conversation still shows it when reopened.
    pub(crate) fn turn_error(&mut self, message: String, info: ProviderErrorInfo) {
        self.log_provider_error("the turn ended with an error", &info);
        self.rec.notices.push(prism_protocol::ThreadNotice::error(
            self.rec.messages.len(),
            &message,
            Some(&info),
            now_rfc3339(),
        ));
        self.emit(Event::Error { message, error: Some(info) });
    }

    /// Offer the `ssh_*` tools for the attached hosts (none: take them out).
    /// A subagent keeps the tools it got from its conversation.
    fn sync_ssh_tools(&mut self) {
        if self.subagent.is_some() {
            return;
        }
        self.tools.remove_where(|n| n.starts_with("ssh_"));
        if let Some(m) = &self.ssh {
            for t in crate::tools::ssh::tools(m, &self.rec.ssh_hosts, &self.conversation) {
                self.tools.register(t);
            }
        }
    }

    /// Model info, cost so far and the provider adapter; announces the session.
    async fn prepare(&mut self) {
        self.sync_ssh_tools();
        self.model_info = self
            .services
            .model_info(&self.rec.provider, &self.rec.model)
            .await;
        if self.rec.total_usage.total() > 0 {
            self.cost = context::cost_usd(&self.rec.total_usage, self.model_info.as_ref());
        }
        if let Err(e) = self.ensure_provider().await {
            self.warn(format!(
                "provider '{}' unavailable: {}",
                self.rec.provider, e.message
            ));
        }
        self.emit_session_configured();
    }

    async fn run(mut self) {
        self.prepare().await;
        self.emit_group_update();
        if self.is_run_root() && self.run_status().is_some() {
            self.emit_persistent();
        }
        if !self.rec.plan.is_empty() {
            self.emit(Event::PlanUpdate {
                items: self.rec.plan.clone(),
            });
        }
        if self.rec.context_tokens > 0 {
            // Measured again: the prompt and tools may have changed since.
            self.set_context_tokens(self.rec.context_tokens);
            self.emit_token_usage();
        }

        while !self.shutdown {
            let op = if let Some(op) = self.deferred.pop_front() {
                op
            } else {
                match self.ops.recv().await {
                    Some(s) => s.op,
                    None => break,
                }
            };
            self.handle_idle_op(op).await;
        }
        self.save();
        self.emit(Event::ShutdownComplete);
    }

    async fn handle_idle_op(&mut self, op: Op) {
        match op {
            Op::UserMessage { text, images } => {
                if self.is_group_root() {
                    // In a Keep-working run the person's message is a wake of the run.
                    if self.run_active() {
                        self.person_round(text, images).await;
                        return;
                    }
                    self.start_group_run();
                    self.run_room(text, images).await;
                    return;
                }
                // A chat in a Keep-working run: the person's message is a wake of the run.
                if self.is_run_root() && self.run_active() {
                    self.person_round(text, images).await;
                    return;
                }
                let msg = user_message(text, images);
                self.run_turn(msg).await;
            }
            Op::Interrupt => {}
            Op::Answer { request_id, .. } => {
                tracing::debug!("ignoring stale answer {request_id}");
            }
            Op::Approval { request_id, .. } => {
                tracing::debug!("ignoring stale approval {request_id}");
            }
            Op::Compact => {
                self.cancel = CancellationToken::new();
                self.in_turn = true;
                let _ = self.compact(true).await;
                self.in_turn = false;
                // Interjections received while compacting become a new turn.
                if !self.pending_user.is_empty() {
                    let mut msgs = std::mem::take(&mut self.pending_user);
                    let last = msgs.pop().unwrap();
                    self.rec.messages.extend(msgs);
                    self.run_turn(last).await;
                }
                self.save();
            }
            Op::RestoreCheckpoint { checkpoint_id } => {
                self.restore_checkpoint(checkpoint_id).await;
            }
            // A Keep-working run builds on the history: pause or end it before rewriting it.
            Op::EditUserMessage { .. } | Op::RewindToUserMessage { .. } | Op::SaveUserMessage { .. } | Op::Regenerate { .. } | Op::SelectReply { .. }
                if self.is_run_root() && self.run_active() =>
            {
                self.emit(Event::error("Keep working is on in this conversation: pause or end it before editing or rewinding a message."));
            }
            // A group's answers come from several members: not in this version.
            Op::Regenerate { .. } | Op::SelectReply { .. } if self.is_group_root() => {
                self.emit(Event::error("answering again is not available in a group conversation"));
            }
            Op::SaveUserMessage { from_end, original, text } => self.save_user_message(from_end, &original, text),
            Op::Regenerate { original, adjust, restore_checkpoint } => self.regenerate(&original, adjust, restore_checkpoint).await,
            Op::SelectReply { original, version } => self.select_reply(&original, version),
            Op::EditUserMessage {
                from_end,
                original,
                text,
            } => self.edit_user_message(from_end, &original, text).await,
            Op::RewindToUserMessage { from_end, original } => self.rewind_to_user_message(from_end, &original),
            Op::Persistent { action } => self.persistent_action(action).await,
            Op::Wake { why } => self.run_wake(why).await,
            Op::Shutdown => self.shutdown = true,
            other => self.apply_setting(other).await,
        }
    }

    /// Op received while a turn (or compaction) is running.
    async fn handle_turn_op(&mut self, op: Option<Submission>) {
        let Some(sub) = op else {
            // Front-end went away: stop the turn and the thread.
            self.ops_closed = true;
            self.shutdown = true;
            self.cancel.cancel();
            return;
        };
        match sub.op {
            Op::UserMessage { text, images } => {
                if let Some((text, images)) = self.say_in_round(text, images) {
                    self.pending_user.push(user_message(text, images));
                }
            }
            Op::Interrupt => self.cancel.cancel(),
            Op::Approval {
                request_id,
                decision,
            } => {
                self.approvals.insert(request_id, decision);
            }
            Op::Answer { request_id, answer, picks } => {
                self.answers.insert(request_id, prism_protocol::AskReply { text: answer, picks });
            }
            Op::Shutdown => {
                self.shutdown = true;
                self.cancel.cancel();
            }
            op @ (Op::Compact | Op::RestoreCheckpoint { .. } | Op::Wake { .. }) => self.deferred.push_back(op),
            Op::Persistent { action } => self.persistent_action_in_turn(action),
            Op::EditUserMessage { .. } | Op::RewindToUserMessage { .. } | Op::SaveUserMessage { .. } | Op::SelectReply { .. } => {
                self.emit(Event::error(
                    "cannot edit a message while a turn is running",
                ));
            }
            Op::Regenerate { .. } => self.emit(Event::error("cannot answer again while a turn is running")),
            other => self.apply_setting(other).await,
        }
    }

    /// Name the conversation (not a sign of life: `updated_at` stays).
    fn set_title(&mut self, title: String, by: prism_protocol::TitleBy, usage: Option<Usage>) {
        if let Some(u) = usage {
            self.rec.total_usage.add(&u);
            if let Some(c) = context::cost_usd(&u, self.model_info.as_ref()) {
                self.cost = Some(self.cost.unwrap_or(0.0) + c);
            }
            self.emit_token_usage();
        }
        let title = title.trim().to_string();
        if !title.is_empty() && (by == prism_protocol::TitleBy::User || self.rec.title_by.is_none()) {
            self.rec.title = title.clone();
            self.rec.title_by = Some(by);
            self.emit(Event::TitleChanged { title });
        }
        self.store();
    }

    /// SetTitle / SetModel / SetEffort / SetMode / SetApprovalPolicy / SetExtraPrompt / SetHosts / ReloadGroup.
    async fn apply_setting(&mut self, op: Op) {
        match op {
            Op::SetModel { provider, model } => {
                // Always rebuild: the provider's settings may have changed.
                let previous = (
                    self.rec.provider.clone(),
                    self.provider.take(),
                    self.provider_gen.take(),
                );
                self.rec.provider = provider.clone();
                if let Err(e) = self.ensure_provider().await {
                    self.rec.provider = previous.0;
                    self.provider = previous.1;
                    self.provider_gen = previous.2;
                    let mut e = e;
                    e.message = format!("Cannot switch to provider '{provider}': {}", e.message);
                    self.emit_provider_error(e);
                    return;
                }
                self.rec.model = model;
                self.model_info = self
                    .services
                    .model_info(&self.rec.provider, &self.rec.model)
                    .await;
            }
            Op::SetTitle { title, by, usage } => {
                self.set_title(title, by, usage);
                return;
            }
            Op::SetEffort { effort } => self.rec.effort = effort,
            Op::SetMode { mode } => self.rec.mode = mode,
            Op::SetApprovalPolicy { policy } => self.rec.approval_policy = policy,
            Op::SetExtraPrompt { choice } => self.rec.extra_prompt = choice,
            Op::ReloadGroup => {
                if !self.reload_group_definition() {
                    return;
                }
                self.emit_group_update();
            }
            Op::SetHosts { hosts } => {
                let mut seen = std::collections::HashSet::new();
                self.rec.ssh_hosts = hosts.into_iter().map(|h| h.trim().to_string()).filter(|h| !h.is_empty() && seen.insert(h.clone())).collect();
                self.sync_ssh_tools();
            }
            _ => return,
        }
        self.emit_session_configured();
        self.save();
    }

    /// Bring back the prompts a compaction folded away when the one meant
    /// (`from_end`, `original`) is among them: they take the summary's place.
    /// For what cuts the history right after that prompt (rewind, edit,
    /// answer again); the steps the summary told of between them are gone.
    fn unfold_to(&mut self, from_end: usize, original: &str) {
        let live = user_prompts(&self.rec.messages).len();
        let head = context::compact::summary_len(&self.rec.messages);
        if from_end < live || head == 0 {
            return;
        }
        let Some(at) = user_prompt_index(&self.rec.folded, from_end - live) else { return };
        if self.rec.folded[at].text().trim() != original.trim() {
            return;
        }
        let mut messages = std::mem::take(&mut self.rec.folded);
        let n = messages.len();
        messages.extend(self.rec.messages.drain(head..));
        self.rec.messages = messages;
        self.rec.notices.retain(|x| x.at >= head);
        for x in &mut self.rec.notices {
            x.at = x.at - head + n;
        }
        self.rec.shift_replies(head, n);
        self.recount();
    }

    /// The history was cut: count what is left (the last reported usage was
    /// for the longer one).
    fn recount(&mut self) {
        let tokens = if self.rec.messages.is_empty() { 0 } else { self.full_request_estimate() };
        self.set_context_tokens(tokens);
        self.msgs_at_usage = self.rec.messages.len();
    }

    /// Rewrite a past user prompt: truncate history before it, then run a new
    /// turn with the edited text (images from the original are kept).
    /// Index of the user prompt `from_end` if its text matches `original`;
    /// emits an error otherwise.
    fn checked_prompt(&self, from_end: usize, original: &str) -> Option<usize> {
        let Some(idx) = user_prompt_index(&self.rec.messages, from_end) else {
            self.emit(Event::error("that message is no longer in the conversation history (it may have been compacted)"));
            return None;
        };
        if self.rec.messages[idx].text().trim() != original.trim() {
            self.emit(Event::error(
                "the message to edit does not match the conversation history",
            ));
            return None;
        }
        Some(idx)
    }

    fn rewind_to_user_message(&mut self, from_end: usize, original: &str) {
        self.unfold_to(from_end, original);
        let Some(idx) = self.checked_prompt(from_end, original) else { return };
        self.rec.messages.truncate(idx);
        self.rec.drop_replies_from(idx);
        self.rec.turn_checkpoint = None;
        self.prune_file_changes();
        self.recount();
        self.emit_token_usage();
        self.save();
    }

    /// 「只儲存」: the prompt's words change, nothing after it does.
    fn save_user_message(&mut self, from_end: usize, original: &str, text: String) {
        let Some(idx) = self.checked_prompt(from_end, original) else { return };
        let parts = &mut self.rec.messages[idx].parts;
        let mut text = Some(text);
        // The first text part takes the new words; other text parts go (images stay).
        parts.retain_mut(|p| match p {
            Part::Text { text: t } => match text.take() {
                Some(new) => {
                    *t = new;
                    true
                }
                None => false,
            },
            _ => true,
        });
        self.save();
    }

    /// 「重新生成」: the latest prompt's answer is kept as an earlier version
    /// and the prompt is answered again (with `adjust` for this run). A
    /// checkpoint to restore first must restore, or nothing changes.
    async fn regenerate(&mut self, original: &str, adjust: Option<prism_protocol::Adjust>, restore: Option<String>) {
        self.unfold_to(0, original);
        let Some(idx) = self.checked_prompt(0, original) else { return };
        if let Some(cp) = restore {
            if !self.rec.checkpoints.iter().any(|c| c.id == cp) {
                self.emit(Event::error("that checkpoint is not in this conversation"));
                return;
            }
            if !self.restore_checkpoint(cp).await {
                return;
            }
        }
        let prompt = self.rec.messages[idx].clone();
        self.rec.set_aside_reply(idx, adjust, &now_rfc3339());
        // The prompt goes back in as the turn's message (run_turn adds it).
        self.rec.messages.truncate(idx);
        self.recount();
        self.adjust = adjust.filter(|a| a.instruction().is_some()).map(|a| (idx, a));
        self.save();
        self.run_turn(prompt).await;
        self.adjust = None;
    }

    /// The ‹ 1/2 › switcher: another kept answer of the latest prompt becomes the one in the conversation.
    fn select_reply(&mut self, original: &str, version: u32) {
        let Some(idx) = self.checked_prompt(0, original) else { return };
        match self.rec.select_reply(idx, version) {
            Ok(()) => self.save(),
            Err(e) => self.emit(Event::error(e)),
        }
    }

    /// Drop line counts, subagent records and notices that belonged to the
    /// part of the history that was just cut off.
    fn prune_file_changes(&mut self) {
        let len = self.rec.messages.len();
        self.rec.notices.retain(|n| n.at <= len);
        if self.rec.file_changes.is_empty() && self.rec.subagents.is_empty() {
            return;
        }
        let live: std::collections::HashSet<String> = self
            .rec
            .messages
            .iter()
            .flat_map(|m| m.tool_calls().map(|(id, _, _)| id.to_string()).collect::<Vec<_>>())
            .collect();
        self.rec.file_changes.retain(|id, _| live.contains(id));
        self.rec.subagents.retain(|id, _| live.contains(id));
    }

    async fn edit_user_message(&mut self, from_end: usize, original: &str, text: String) {
        self.unfold_to(from_end, original);
        let Some(idx) = self.checked_prompt(from_end, original) else { return };
        let images = self.rec.messages[idx]
            .parts
            .iter()
            .filter_map(|p| match p {
                Part::Image { mime, data } => Some(prism_protocol::ImageInput {
                    mime: mime.clone(),
                    data: data.clone(),
                }),
                _ => None,
            })
            .collect();
        self.rec.messages.truncate(idx);
        self.rec.drop_replies_from(idx);
        self.prune_file_changes();
        self.recount();
        self.save();
        self.run_turn(user_message(text, images)).await;
    }

    /// Restore the files to a checkpoint; whether it worked (failures are emitted).
    async fn restore_checkpoint(&mut self, checkpoint_id: String) -> bool {
        let cp = match self.open_checkpointer().await {
            Some(cp) => cp,
            None => {
                self.emit(Event::error(
                    "checkpoints are not available for this workspace",
                ));
                return false;
            }
        };
        if let Some(cfg) = self.services.current_config() {
            self.config = cfg;
        }
        // Snapshot the current state first so the restore itself can be undone
        // (not when checkpoints are off: no new snapshots then).
        if self.config.checkpoints.enabled {
            let cp = cp.clone();
            let label = format!(
                "before restore {}",
                &checkpoint_id[..checkpoint_id.len().min(12)]
            );
            let turn = self.turn_index;
            match tokio::task::spawn_blocking(move || cp.snapshot(&label, turn)).await {
                Ok(Ok(info)) => {
                    self.rec.checkpoints.push(info.clone());
                    self.emit(Event::CheckpointCreated { checkpoint: info });
                }
                Ok(Err(e)) => self.warn(format!("pre-restore checkpoint failed: {e:#}")),
                Err(e) => self.warn(format!("pre-restore checkpoint failed: {e}")),
            }
        }
        let id = checkpoint_id.clone();
        match tokio::task::spawn_blocking(move || cp.restore(&id)).await {
            Ok(Ok(())) => {
                self.emit(Event::CheckpointRestored { checkpoint_id });
                self.save();
                true
            }
            Ok(Err(e)) => {
                tracing::warn!(target: "prism::checkpoint", thread = %self.rec.id, "restore checkpoint failed: {e:#}");
                self.emit(Event::error(format!("restore checkpoint failed: {e:#}")));
                false
            }
            Err(e) => {
                tracing::warn!(target: "prism::checkpoint", thread = %self.rec.id, "restore checkpoint failed: {e}");
                self.emit(Event::error(format!("restore checkpoint failed: {e}")));
                false
            }
        }
    }

    /// Lazily open the checkpointer. `None` if disabled or opening failed (warned once).
    async fn open_checkpointer(&mut self) -> Option<Arc<dyn Checkpointer>> {
        if let Some(c) = &self.checkpointer {
            return Some(c.clone());
        }
        if self.checkpoints_disabled {
            return None;
        }
        let opener = self.checkpoint_opener.clone()?;
        let cwd = self.cwd.clone();
        match tokio::task::spawn_blocking(move || opener(&cwd)).await {
            Ok(Ok(c)) => {
                self.checkpointer = Some(c.clone());
                Some(c)
            }
            Ok(Err(e)) => {
                self.checkpoints_disabled = true;
                self.warn(format!("checkpoints disabled: {e:#}"));
                None
            }
            Err(e) => {
                self.checkpoints_disabled = true;
                self.warn(format!("checkpoints disabled: {e}"));
                None
            }
        }
    }

    /// Await `fut` while still handling incoming ops. Returns `Err(Cancelled)` as
    /// soon as the turn's cancellation token fires (the future is dropped).
    pub(crate) async fn drive<F: Future>(&mut self, fut: F) -> Result<F::Output, Cancelled> {
        tokio::pin!(fut);
        loop {
            if self.cancel.is_cancelled() {
                return Err(Cancelled);
            }
            let cancel = self.cancel.clone();
            let ops_closed = self.ops_closed;
            let ev = tokio::select! {
                biased;
                _ = cancel.cancelled() => DriveEv::Cancelled,
                op = self.ops.recv(), if !ops_closed => DriveEv::Op(op),
                out = &mut fut => DriveEv::Done(out),
            };
            match ev {
                DriveEv::Done(out) => return Ok(out),
                DriveEv::Cancelled => return Err(Cancelled),
                DriveEv::Op(op) => self.handle_turn_op(op).await,
            }
        }
    }

    /// Wait for the answer to approval `request_id`, handling other ops meanwhile.
    pub(crate) async fn wait_approval(
        &mut self,
        request_id: &str,
    ) -> Result<ApprovalDecision, Cancelled> {
        loop {
            if let Some(d) = self.approvals.remove(request_id) {
                return Ok(d);
            }
            if self.cancel.is_cancelled() || self.ops_closed {
                return Err(Cancelled);
            }
            // Block until the next op (or cancellation).
            let cancel = self.cancel.clone();
            let ev: DriveEv<()> = tokio::select! {
                biased;
                _ = cancel.cancelled() => DriveEv::Cancelled,
                op = self.ops.recv() => DriveEv::Op(op),
            };
            match ev {
                DriveEv::Op(op) => self.handle_turn_op(op).await,
                _ => return Err(Cancelled),
            }
        }
    }

    /// Forward events emitted by tools (capturing plan updates).
    pub(crate) fn drain_tool_events(&mut self) {
        while let Ok(ev) = self.tool_events_rx.try_recv() {
            if let Event::PlanUpdate { items } = &ev {
                self.rec.plan = items.clone();
            }
            self.emit(ev);
        }
    }
}

/// Index in `messages` of the user prompt `from_end` positions before the
/// latest one. Compaction summaries are not prompts and are skipped.
fn user_prompt_index(messages: &[Message], from_end: usize) -> Option<usize> {
    let prompts = user_prompts(messages);
    prompts.len().checked_sub(from_end + 1).map(|k| prompts[k])
}

/// Where the person's own prompts are (not summaries, not wake messages).
fn user_prompts(messages: &[Message]) -> Vec<usize> {
    messages
        .iter()
        .enumerate()
        .filter(|(_, m)| {
            m.role == prism_protocol::Role::User
                && m.parts.iter().any(|p| matches!(p, Part::Text { .. }))
                && !context::compact::is_summary(m)
                && !prism_protocol::is_wake_text(&m.text())
        })
        .map(|(i, _)| i)
        .collect()
}

fn user_message(text: String, images: Vec<prism_protocol::ImageInput>) -> Message {
    let mut parts = Vec::with_capacity(1 + images.len());
    for img in images {
        parts.push(Part::Image {
            mime: img.mime,
            data: img.data,
        });
    }
    parts.insert(0, Part::Text { text });
    Message {
        role: prism_protocol::Role::User,
        parts,
        stats: None,
    }
}

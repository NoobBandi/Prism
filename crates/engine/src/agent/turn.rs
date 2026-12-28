//! One turn of the agent loop: model request -> stream -> tool calls -> repeat.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use futures::stream::FuturesUnordered;
use futures::StreamExt;
use prism_protocol::{
    AgentMode, ApprovalDecision, ApprovalKind, Event, Message, ModelRequest, Part, ReplyStats,
    Role, StopReason, StreamEvent, TurnEndReason, Usage,
};
use tokio_util::sync::CancellationToken;

use super::reply::{ContinueCtx, Reply, StepTiming, CUT_OFF_CALL};
use super::{new_id, prompt, Cancelled, Thread};
use crate::context::{self, breakdown};
use crate::policy::{self, Decision};
use crate::provider::{Provider, ProviderError};
use crate::tools::{DynTool, ToolContext, ToolError, ToolOutput};

/// Result content given to the model for calls that never ran because of an interrupt.
pub(crate) const CANCELLED_RESULT: &str = "Tool call cancelled: the user interrupted the turn.";
pub(crate) const DENIED_RESULT: &str = "The user denied this tool call. Do not retry it unchanged; adjust your approach or ask the user.";
/// The person denied the call and stopped the turn (`ApprovalDecision::Abort`).
pub(crate) const STOPPED_RESULT: &str = "The user denied this tool call and stopped the turn to tell you what to do instead. Do not retry it; wait for their next message.";

/// Outcome of one streamed model step.
pub(super) enum StepOutcome {
    Done {
        message: Message,
        usage: Option<Usage>,
        /// Why the provider stopped (`None` if it didn't say).
        stop: Option<StopReason>,
        timing: StepTiming,
    },
    Cancelled {
        partial: Option<Message>,
    },
    Failed {
        error: ProviderError,
        partial: Option<Message>,
    },
}

/// A tool call taken from the assistant message.
#[derive(Debug, Clone)]
pub(super) struct Call {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) args: serde_json::Value,
    /// Set when the model produced invalid JSON arguments.
    pub(super) invalid: Option<String>,
}

/// Whether a call may run ([`Thread::approve`]).
pub(super) enum Gate {
    /// Yes: how (`auto`, `approved`, `approved_session`; for the SSH audit log).
    Allowed(&'static str),
    /// The policy refuses it: why.
    Refused(String),
    /// The person said no (`Deny`, or `Abort`: stop the turn where that applies).
    Denied(ApprovalDecision),
    /// It waits as a pending request (the person is away): the result to give.
    Queued(ToolOutput),
}

/// Tool calls without a plan update after which the model is reminded.
pub(crate) const PLAN_REMINDER_EVERY: usize = 10;

pub(crate) const PLAN_REMINDER: &str = "<system-reminder>The plan shown to the user still has unfinished steps and hasn't been updated for a while. \
If you have finished steps, call update_plan now to mark them completed (and set the step you are on to in_progress). \
If the plan no longer fits the work, update it. Before your final answer the plan must show what is actually done. \
Don't mention this reminder to the user.</system-reminder>";

pub(crate) const PLAN_END_REMINDER: &str = "<system-reminder>You ended your turn, but the plan shown to the user still has steps that are not marked completed. \
If they are done, call update_plan now to mark them completed (remove steps that no longer apply). \
Do not repeat or summarize your answer afterwards: end your turn with no further text. \
If some steps really are not done, leave the plan as it is and end your turn with no further text.</system-reminder>";

/// The model updated its plan during the current turn (since the user's
/// prompt) and the plan still has steps not completed.
pub(crate) fn plan_left_open(plan: &[prism_protocol::PlanItem], messages: &[Message]) -> bool {
    if plan.is_empty() || plan.iter().all(|i| i.status == prism_protocol::PlanStatus::Completed) {
        return false;
    }
    for m in messages.iter().rev() {
        if m.role == Role::User {
            return false;
        }
        if m.parts.iter().any(|p| matches!(p, Part::ToolCall { name, .. } if name == "update_plan")) {
            return true;
        }
    }
    false
}

/// The reminder to add after this round's tool results: the plan has steps
/// left and [`PLAN_REMINDER_EVERY`] tool calls went by since it was last
/// updated (or since the last reminder).
pub(crate) fn plan_reminder(plan: &[prism_protocol::PlanItem], messages: &[Message]) -> Option<&'static str> {
    if plan.is_empty() || plan.iter().all(|i| i.status == prism_protocol::PlanStatus::Completed) {
        return None;
    }
    let mut calls = 0;
    for m in messages.iter().rev() {
        let reminded = m.role == Role::Tool && m.parts.iter().any(|p| matches!(p, Part::Text { text } if text == PLAN_REMINDER));
        if reminded {
            break;
        }
        for p in m.parts.iter().rev() {
            if let Part::ToolCall { name, .. } = p {
                if name == "update_plan" {
                    return (calls >= PLAN_REMINDER_EVERY).then_some(PLAN_REMINDER);
                }
                calls += 1;
            }
        }
    }
    (calls >= PLAN_REMINDER_EVERY).then_some(PLAN_REMINDER)
}

/// Builds the assistant message from stream events, keeping part order.
#[derive(Default)]
pub(super) struct Assembler {
    parts: Vec<APart>,
    /// The provider's own blocks by index (`StreamEvent::NativeBlock`), kept
    /// as [`Part::Native`] so the message goes back to it unchanged.
    native: Vec<(u64, serde_json::Value)>,
    native_from: Option<(String, String)>,
}

enum APart {
    Text(String),
    Reasoning {
        text: String,
        signature: Option<String>,
    },
    Call {
        id: String,
        name: String,
        args: String,
    },
}

impl Assembler {
    pub(super) fn text(&mut self, t: &str) {
        if let Some(APart::Text(s)) = self.parts.last_mut() {
            s.push_str(t);
        } else {
            self.parts.push(APart::Text(t.to_string()));
        }
    }
    fn reasoning(&mut self, t: &str) {
        if let Some(APart::Reasoning {
            text,
            signature: None,
        }) = self.parts.last_mut()
        {
            text.push_str(t);
        } else {
            self.parts.push(APart::Reasoning {
                text: t.to_string(),
                signature: None,
            });
        }
    }
    /// Attach a signature to the open (last, unsigned) reasoning part, or start
    /// an empty-text reasoning part carrying it (redacted thinking etc.).
    fn signature(&mut self, sig: String) {
        if let Some(APart::Reasoning {
            signature: s @ None,
            ..
        }) = self.parts.last_mut()
        {
            *s = Some(sig);
        } else {
            self.parts.push(APart::Reasoning {
                text: String::new(),
                signature: Some(sig),
            });
        }
    }
    fn native(&mut self, provider: String, origin: String, index: u64, block: serde_json::Value) {
        self.native_from.get_or_insert((provider, origin));
        self.native.push((index, block));
    }
    fn call_start(&mut self, id: String, name: String) {
        self.parts.push(APart::Call {
            id,
            name,
            args: String::new(),
        });
    }
    fn call_args(&mut self, id: &str, delta: &str) {
        let found = self.parts.iter_mut().rev().find_map(|p| match p {
            APart::Call { id: cid, args, .. } if cid == id => Some(args),
            _ => None,
        });
        match found {
            Some(args) => args.push_str(delta),
            None => self.parts.push(APart::Call {
                id: id.to_string(),
                name: String::new(),
                args: delta.to_string(),
            }),
        }
    }

    /// Complete message (tool-call arguments parsed; invalid JSON stored as `{"_raw": ...}`).
    fn finish(mut self) -> Message {
        let mut parts = Vec::with_capacity(self.parts.len() + 1);
        for p in self.parts {
            match p {
                APart::Text(t) => {
                    if !t.is_empty() {
                        parts.push(Part::Text { text: t });
                    }
                }
                APart::Reasoning { text, signature } => {
                    if !text.is_empty() || signature.is_some() {
                        parts.push(Part::Reasoning { text, signature });
                    }
                }
                APart::Call { id, name, args } => {
                    let arguments = parse_args(&args);
                    parts.push(Part::ToolCall {
                        id,
                        name,
                        arguments,
                    });
                }
            }
        }
        if let Some((provider, origin)) = self.native_from.take() {
            self.native.sort_by_key(|(i, _)| *i);
            let content = self.native.into_iter().map(|(_, b)| b).collect();
            parts.push(Part::Native {
                provider,
                origin,
                content: serde_json::Value::Array(content),
            });
        }
        Message {
            role: Role::Assistant,
            parts,
            stats: None,
        }
    }

    /// What is kept after an interrupt/error mid-stream: visible text only
    /// (unsigned reasoning and incomplete tool calls would make history invalid).
    fn partial(self) -> Option<Message> {
        let text: String = self
            .parts
            .into_iter()
            .filter_map(|p| match p {
                APart::Text(t) => Some(t),
                _ => None,
            })
            .collect();
        if text.trim().is_empty() {
            None
        } else {
            Some(Message::assistant_text(text))
        }
    }
}

fn parse_args(raw: &str) -> serde_json::Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        // Some models send the arguments object as a JSON-encoded string.
        Ok(serde_json::Value::String(inner)) => {
            match serde_json::from_str::<serde_json::Value>(&inner) {
                Ok(v @ serde_json::Value::Object(_)) => v,
                _ => serde_json::Value::String(inner),
            }
        }
        Ok(v) => v,
        Err(_) => serde_json::json!({ "_raw": raw }),
    }
}

fn invalid_args_reason(args: &serde_json::Value) -> Option<String> {
    match args {
        serde_json::Value::Object(m) => {
            if let Some(raw) = m.get("_raw") {
                let raw_s = raw.as_str().unwrap_or_default();
                let err = serde_json::from_str::<serde_json::Value>(raw_s)
                    .err()
                    .map(|e| e.to_string())
                    .unwrap_or_default();
                Some(format!("Invalid JSON in tool arguments ({err}). Retry the call with a valid JSON object."))
            } else {
                None
            }
        }
        _ => Some(
            "Tool arguments must be a JSON object. Retry the call with a valid JSON object.".into(),
        ),
    }
}

/// The host of a call on an SSH host.
fn remote_host(kind: &ApprovalKind) -> Option<&str> {
    match kind {
        ApprovalKind::RemoteCommand { host, .. } | ApprovalKind::RemoteFileChange { host, .. } | ApprovalKind::RemoteFileRead { host, .. } => Some(host),
        _ => None,
    }
}

fn checkpoint_label(tool: &str, kind: &ApprovalKind) -> String {
    let short = |s: &str| {
        let s = s.lines().next().unwrap_or("");
        if s.chars().count() > 60 {
            format!("{}…", s.chars().take(60).collect::<String>())
        } else {
            s.to_string()
        }
    };
    match kind {
        ApprovalKind::Command { command, .. } => format!("before {tool}: {}", short(command)),
        ApprovalKind::FileChange { path, .. } | ApprovalKind::NoteChange { path, .. } => format!("before {tool} {path}"),
        ApprovalKind::Other { description } => format!("before {tool}: {}", short(description)),
        ApprovalKind::McpTool { server, tool: name, .. } => format!("before {server} › {name}"),
        ApprovalKind::RemoteCommand { host, command, .. } => format!("before {tool} on {host}: {}", short(command)),
        ApprovalKind::RemoteFileChange { host, path, .. } | ApprovalKind::RemoteFileRead { host, path, .. } => format!("before {tool} {host}:{path}"),
    }
}

impl Thread {
    /// Run one full turn for a new user message.
    pub(crate) async fn run_turn(&mut self, msg: Message) {
        let turn_id = self.begin_turn(msg).await;
        let reason = self.turn_loop().await;
        self.end_turn(turn_id, reason);
    }

    /// Start a turn with the person's message: events, title, the automatic
    /// repo map, queued interjections and the message into the history.
    pub(crate) async fn begin_turn(&mut self, msg: Message) -> String {
        self.turn_index += 1;
        self.cancel = CancellationToken::new();
        self.in_turn = true;
        // The new turn's own checkpoint is the first one it takes.
        self.rec.turn_checkpoint = None;
        let turn_id = new_id();
        self.emit(Event::TurnStarted {
            turn_id: turn_id.clone(),
        });

        if self.rec.title.is_empty() {
            self.rec.title = context::title_from_message(&msg.text());
            self.emit(Event::TitleChanged {
                title: self.rec.title.clone(),
            });
        }
        if self.wants_auto_map() {
            let cwd = self.cwd.clone();
            let tokens = self.config.repo_map.auto_tokens as usize;
            let cancel = self.cancel.clone();
            self.rec.repo_map = tokio::task::spawn_blocking(move || crate::repomap::auto_map(&cwd, tokens, Some(&cancel)))
                .await
                .ok()
                .flatten();
        }
        // Interjections queued while idle-compacting etc. go first.
        let pending: Vec<Message> = std::mem::take(&mut self.pending_user);
        self.rec.messages.extend(pending);
        self.rec.messages.push(msg);
        self.in_round = self.is_group_root();
        self.save();
        turn_id
    }

    pub(crate) fn end_turn(&mut self, turn_id: String, reason: TurnEndReason) {
        self.in_turn = false;
        self.ended = Some(reason);
        self.close_round();
        self.approvals.clear();
        self.answers.clear();
        self.drain_tool_events();
        // Saved first: who hears of the end can read the whole turn.
        self.save();
        self.emit(Event::TurnComplete { turn_id, reason });
    }

    /// Make the automatic repo map now: a main conversation's first turn,
    /// with the setting on and the `repo_map` tool offered (registries made
    /// for tests leave it out).
    fn wants_auto_map(&self) -> bool {
        self.rec.repo_map.is_none()
            && self.subagent.is_none()
            && self.config.repo_map.auto
            && self.tools.get("repo_map").is_some()
            && self.pending_user.is_empty()
            && !self.rec.messages.iter().any(|m| m.role == Role::User)
    }

    /// Set how full the context is, and what it is made of.
    pub(super) fn set_context_tokens(&mut self, tokens: u64) {
        self.rec.context_tokens = tokens;
        if self.fixed.is_none() {
            // Resumed, and nothing asked yet.
            self.fixed = Some(self.measured_request().1);
        }
        let threshold = self.config.auto_compact_threshold;
        self.rec.context_breakdown = self.fixed.as_ref().map(|f| f.parts(tokens, self.context_window(), threshold));
    }

    /// The history changed without a request: count what a request would hold now.
    pub(super) fn recount_context(&mut self) -> u64 {
        let fixed = self.measured_request().1;
        let tokens = fixed.total() + context::estimate_messages_tokens(&self.rec.messages);
        self.fixed = Some(fixed);
        self.set_context_tokens(tokens);
        self.msgs_at_usage = self.rec.messages.len();
        tokens
    }

    pub(super) fn build_request(&self) -> ModelRequest {
        self.assemble_request().0
    }

    /// [`Self::build_request`], and the size of what is in it besides the messages.
    pub(super) fn measured_request(&self) -> (ModelRequest, breakdown::Fixed) {
        let (req, memory, skills) = self.assemble_request();
        let server_of = |name: &str| self.tools.get(name).and_then(|t| t.mcp_server().map(str::to_string));
        let fixed = breakdown::Fixed::measure(req.system.as_deref().unwrap_or(""), &memory, &skills, &req.tools, server_of);
        (req, fixed)
    }

    /// The request, with the sections of its system prompt that are counted
    /// apart: project instructions (by source) and the skills list.
    fn assemble_request(&self) -> (ModelRequest, Vec<(String, String)>, String) {
        // In a copy of the work folder the project is still the work folder.
        let project = self.project.as_deref().unwrap_or(&self.cwd);
        let agents_md = context::load_agents_md(project);
        let date = prompt::conversation_date(&self.rec.created_at);
        let mut system = match &self.subagent {
            Some(role) if self.group.is_some() => prompt::member_prompt(&self.cwd, self.rec.mode, agents_md.as_deref(), &date, &role.agent, &role.instructions),
            Some(role) => prompt::subagent_prompt(&self.cwd, self.rec.mode, agents_md.as_deref(), &date, &role.agent, &role.instructions),
            None if self.lead_only_reads() => prompt::read_only_lead_prompt(&self.cwd, agents_md.as_deref(), &date),
            None => prompt::system_prompt_on(&self.cwd, self.rec.mode, agents_md.as_deref(), &date),
        };
        self.push_group_prompt(&mut system);
        self.push_persist_prompt(&mut system);
        let mut memory = Vec::new();
        if agents_md.is_some() {
            let mut s = String::new();
            prompt::push_agents_md(&mut s, agents_md.as_deref());
            memory.push(("AGENTS.md".to_string(), s));
        }
        if let Some(p) = prism_config::projects::described_project(project) {
            let mut s = String::new();
            prompt::push_project(&mut s, &p);
            system.push_str(&s);
            memory.push((p.name.clone(), s));
        }
        let mut skills = String::new();
        let extra = self.config.extra_prompt(&self.rec.provider, &self.rec.model, self.rec.extra_prompt.as_ref());
        let mut messages = self.rec.messages.clone();
        // A reply's numbers are for the UI, never for the model.
        for m in &mut messages {
            m.stats = None;
        }
        self.strip_unseen_images(&mut messages);
        self.add_adjust(&mut messages);
        if let Some(home) = &self.skills_home {
            let set = crate::skills::discover(&self.cwd, home, dirs::home_dir().as_deref(), &self.config.skills.disabled);
            if let Some(sec) = crate::skills::prompt_section(&set, &messages) {
                system.push_str(&sec);
                skills = sec;
            }
            crate::skills::inline_invoked(&set, &mut messages);
        }
        // The map made at the start goes before the first user message's text:
        // the same bytes on every request, so cached prefixes stay valid.
        if let Some(map) = self.rec.repo_map.as_deref().filter(|m| !m.is_empty()) {
            if let Some(first) = messages.iter_mut().find(|m| m.role == Role::User) {
                first.parts.insert(0, Part::Text { text: map.to_string() });
            }
        }
        let mut tools = self.tools.specs(self.mode());
        if self.subagents_enabled() {
            tools.push(super::subagent::spawn_spec(&self.agent_defs()));
        }
        tools.extend(self.group_tool_specs());
        tools.extend(self.persist_tool_specs());
        // The user's own prompt for this model (or the one picked for the
        // conversation) goes last: Prism's instructions stay as they are.
        if let Some(extra) = extra {
            prompt::push_extra_prompt(&mut system, &extra);
        }
        let mut sampling = self.config.sampling(&self.rec.provider, &self.rec.model);
        let temperature = sampling.temperature.take();
        sampling.max_tokens = None;
        let max_output_tokens = match (self.max_output_tokens(), self.output_boost) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let req = ModelRequest {
            model: self.rec.model.clone(),
            system: Some(system),
            messages,
            tools,
            effort: self.effective_effort(),
            max_output_tokens,
            temperature,
            reasoning: self.model_info.as_ref().and_then(|m| m.reasoning.clone()),
            compat: self.model_info.as_ref().and_then(|m| m.compat.clone()),
            web_search: self.config.web.native_search && !self.native_search_refused,
            sampling,
            continue_final: false,
            conversation: Some(self.rec.id.clone()),
            paid_cache_writes: self.model_info.as_ref().and_then(|m| m.cache_write_price_per_mtok).is_some_and(|p| p > 0.0),
        };
        (req, memory, skills)
    }

    /// The server refused this model's pictures: requests leave them out from
    /// now on, and the conversation says so.
    fn go_without_images(&mut self, count: usize) {
        let (provider, model) = (self.rec.provider.clone(), self.rec.model.clone());
        self.services.images_refused(&provider, &model);
        self.model_info.get_or_insert_with(|| prism_protocol::ModelInfo { id: model.clone(), ..Default::default() }).supports_images = Some(false);
        tracing::info!(target: "prism::provider", thread = %self.rec.id, provider = %provider, model = %model, "the model takes no images; going on without them");
        self.emit(Event::ImagesRefused { provider, model, count });
    }

    /// Answering again with an adjustment: its instruction goes after the
    /// prompt's words in this turn's requests (never into the history).
    fn add_adjust(&self, messages: &mut [Message]) {
        let Some((at, adjust)) = self.adjust else { return };
        let (Some(m), Some(ins)) = (messages.get_mut(at), adjust.instruction()) else { return };
        if m.role == Role::User {
            m.parts.push(Part::Text { text: format!("\n\n[{ins}]") });
        }
    }

    /// The chosen effort snapped to a level this model supports. `None` when the
    /// model is known to have no reasoning controls at all.
    fn effective_effort(&self) -> Option<prism_protocol::Effort> {
        match self.model_info.as_ref().and_then(|m| m.reasoning.as_ref()) {
            Some(caps) if !caps.levels.is_empty() => self.rec.effort.nearest(&caps.levels),
            Some(_) => None,
            None => Some(self.rec.effort),
        }
    }

    /// Output budget per request: the user's setting for this model (never
    /// above the model's limit), else the catalog's limit capped. None: the
    /// adapter's / server's default.
    pub(super) fn max_output_tokens(&self) -> Option<u32> {
        const CAP: u64 = 32_768;
        let limit = self.model_limit();
        match self.config.sampling(&self.rec.provider, &self.rec.model).max_tokens {
            Some(n) => Some(limit.map_or(n as u64, |l| (n as u64).min(l)).min(u32::MAX as u64) as u32),
            None => limit.map(|n| n.min(CAP) as u32),
        }
    }

    /// Estimated tokens currently in context (last reported usage + messages added since).
    pub(crate) fn current_context_estimate(&self) -> u64 {
        let from = self.msgs_at_usage.min(self.rec.messages.len());
        self.rec.context_tokens + context::estimate_messages_tokens(&self.rec.messages[from..])
    }

    fn needs_compaction(&self) -> bool {
        let window = self.context_window() as f64;
        let threshold = self.config.auto_compact_threshold.clamp(0.1, 1.0);
        self.current_context_estimate() as f64 > threshold * window
    }

    pub(super) async fn turn_loop(&mut self) -> TurnEndReason {
        let mut steps = 0u32;
        self.output_boost = None;
        let mut retried_overflow = false;
        let mut retried_images = false;
        // The model was asked once this turn to bring its plan up to date.
        let mut plan_nudged = false;
        loop {
            if self.cancel.is_cancelled() {
                return TurnEndReason::Interrupted;
            }
            // Settings may have changed since the thread started (or mid-turn).
            if let Some(cfg) = self.services.current_config() {
                self.config = cfg;
            }
            let max_steps = self.config.max_steps.max(1);
            // Mid-turn interjections are appended before the next model request.
            let pending: Vec<Message> = std::mem::take(&mut self.pending_user);
            self.rec.messages.extend(pending);
            // Members the person @mentioned meanwhile answer before the lead goes on.
            if self.answer_says().await {
                return TurnEndReason::Interrupted;
            }

            if steps >= max_steps {
                self.warn(format!(
                    "step limit reached ({max_steps} model requests in this turn)"
                ));
                return TurnEndReason::MaxSteps;
            }
            steps += 1;

            if self.needs_compaction() && self.compact(false).await.is_err() {
                return TurnEndReason::Interrupted;
            }

            let provider = match self.ensure_provider().await {
                Ok(p) => p,
                Err(e) => {
                    self.turn_error(e.to_string(), e);
                    return TurnEndReason::Error;
                }
            };
            let (mut req, fixed) = self.measured_request();
            self.fixed = Some(fixed);
            let asked_search = req.web_search;
            let pictures = req.messages.iter().flat_map(|m| &m.parts).filter(|p| matches!(p, Part::Image { .. })).count();
            let req_estimate =
                context::estimate_request_tokens(req.system.as_deref(), &req.tools, &req.messages);
            req.max_output_tokens = self.fit_max_tokens(req.max_output_tokens, req_estimate);
            let req_max = req.max_output_tokens;
            // Keep working: pause before a request that could cross a cap.
            if let Some(end) = self.persist_preflight(req_estimate) {
                return end;
            }

            let (message, usage, stop, timing) = match self.stream_step(provider.clone(), req, None).await {
                StepOutcome::Done { message, usage, stop, timing } => (message, usage, stop, timing),
                StepOutcome::Cancelled { partial } => {
                    self.push_partial(partial);
                    return TurnEndReason::Interrupted;
                }
                StepOutcome::Failed { error, partial } => {
                    // Some models / accounts don't offer the hosted search: retry without it.
                    if asked_search && partial.is_none() && refuses_web_search(&error) {
                        self.native_search_refused = true;
                        steps -= 1;
                        continue;
                    }
                    // The model takes no pictures: go on without them, or every
                    // later message here would be refused for the same one.
                    if pictures > 0 && !retried_images && partial.is_none() && refuses_images(&error) {
                        retried_images = true;
                        self.go_without_images(pictures);
                        steps -= 1;
                        continue;
                    }
                    if matches!(error, ProviderError::ContextLengthExceeded(_))
                        && !retried_overflow
                        && partial.is_none()
                    {
                        retried_overflow = true;
                        steps -= 1;
                        self.warn("context length exceeded; compacting and retrying");
                        if self.compact(true).await.is_err() {
                            return TurnEndReason::Interrupted;
                        }
                        continue;
                    }
                    if partial.is_some() {
                        // The answer stopped part way: say so in the log too.
                        tracing::warn!(target: "prism::provider", thread = %self.rec.id, "the stream failed after part of the answer had arrived");
                    }
                    self.push_partial(partial);
                    let info = crate::provider::contextualize(
                        error.info(),
                        &self.rec.provider,
                        self.services.provider_config(&self.rec.provider).as_ref(),
                    );
                    self.turn_error(error.to_string(), info);
                    return TurnEndReason::Error;
                }
            };

            // A reply the output limit cut off while writing text goes on
            // where it stopped, merged into the same message (each request
            // counted for cost, budgets and Keep-working caps).
            let Reply { mut message, stop, stats, end } =
                self.finish_reply(&provider, message, usage, stop, timing, req_estimate).await;

            let text = message.text();
            let mut calls: Vec<Call> = message
                .tool_calls()
                .map(|(id, name, args)| Call {
                    id: id.to_string(),
                    name: name.to_string(),
                    args: args.clone(),
                    invalid: invalid_args_reason(args),
                })
                .collect();
            // Tool calls the output limit cut off are never run: the model is
            // told to split the work, and the rest of the turn gets a larger
            // budget (once) when the model allows one.
            if stop == Some(StopReason::MaxTokens) && calls.iter().any(|c| c.invalid.is_some()) {
                for c in calls.iter_mut().filter(|c| c.invalid.is_some()) {
                    c.invalid = Some(CUT_OFF_CALL.into());
                }
                if self.output_boost.is_none() {
                    self.output_boost = self.bigger_max_tokens(req_max);
                }
            }
            message.stats = Some(stats);
            self.rec.messages.push(message);
            self.msgs_at_usage = self.rec.messages.len();
            self.emit(Event::AssistantMessageComplete { text });
            if let Some(end) = end {
                self.save();
                return end;
            }

            if calls.is_empty() {
                // The provider paused its own tool loop (a long hosted search):
                // send the paused message back as it is and let it go on.
                if stop == Some(StopReason::PauseTurn) || !self.pending_user.is_empty() {
                    continue;
                }
                // Finished, but the plan it kept this turn still shows open
                // steps (often the last one): ask once to update it.
                if !plan_nudged && plan_left_open(&self.rec.plan, &self.rec.messages) {
                    plan_nudged = true;
                    self.rec.messages.push(Message { role: Role::Tool, parts: vec![Part::Text { text: PLAN_END_REMINDER.to_string() }], stats: None });
                    continue;
                }
                return TurnEndReason::Completed;
            }

            let (mut results, cancelled) = self.run_tools(calls).await;
            self.drain_tool_events();
            if !cancelled {
                if let Some(text) = plan_reminder(&self.rec.plan, &self.rec.messages) {
                    // After the results, and kept in the history (later requests
                    // send it again unchanged; the UI doesn't show it).
                    results.push(Part::Text { text: text.to_string() });
                }
            }
            self.rec.messages.push(Message {
                role: Role::Tool,
                parts: results,
                stats: None,
            });
            self.save();
            if cancelled {
                return TurnEndReason::Interrupted;
            }
            // Keep working: `rest` and `finish` end the wake.
            if self.wake_ended() {
                return TurnEndReason::Completed;
            }
        }
    }

    fn push_partial(&mut self, partial: Option<Message>) {
        if let Some(m) = partial {
            let text = m.text();
            self.rec.messages.push(m);
            self.emit(Event::AssistantMessageComplete { text });
        }
    }

    /// Record one request's usage (totals, cost, context) and announce it;
    /// `reply` on the request that finished a reply.
    pub(crate) fn account_usage(&mut self, last: Usage, reply: Option<ReplyStats>) {
        self.rec.total_usage.add(&last);
        if let Some(c) = context::cost_usd(&last, self.model_info.as_ref()) {
            self.cost = Some(self.cost.unwrap_or(0.0) + c);
        }
        self.last_usage = last;
        // A server that searches by itself adds its rounds up; the
        // conversation is only as long as one of them.
        let adds_up = self.config.web.native_search && self.config.providers.get(&self.rec.provider).is_some_and(|p| !p.web_tools.is_empty());
        let input = if adds_up {
            context::input_of_one_round(last.input_tokens, self.full_request_estimate().max(self.current_context_estimate()))
        } else {
            last.input_tokens
        };
        self.set_context_tokens(input + last.output_tokens);
        self.msgs_at_usage = self.rec.messages.len();
        self.emit_token_usage_with(reply);
    }

    /// Stream one model request into an assistant message, timing it. `cont`:
    /// the request continues a cut-off reply — its reasoning isn't shown
    /// (the reply goes on as one text), and with a server that continues the
    /// final message whatever comes is text.
    pub(super) async fn stream_step(&mut self, provider: Arc<dyn Provider>, req: ModelRequest, cont: Option<ContinueCtx>) -> StepOutcome {
        let mut timing = StepTiming::start();
        let mut stream = match self.drive(provider.stream(req)).await {
            Err(Cancelled) => return StepOutcome::Cancelled { partial: None },
            Ok(Err(error)) => {
                return StepOutcome::Failed {
                    error,
                    partial: None,
                }
            }
            Ok(Ok(s)) => s,
        };
        let mut asm = Assembler::default();
        let mut usage: Option<Usage> = None;
        let mut stop: Option<StopReason> = None;
        let mut searches: HashMap<String, (Instant, String)> = HashMap::new();
        let prefill = cont.as_ref().is_some_and(|c| c.prefill);
        let tail = cont.as_ref().map(|c| c.tail.clone()).unwrap_or_default();
        let mut held: Option<String> = cont.as_ref().filter(|c| !c.prefill).map(|_| String::new());
        loop {
            let next = match self.drive(stream.next()).await {
                Err(Cancelled) => {
                    self.step_text(&mut asm, &mut held, &tail, String::new(), true);
                    return StepOutcome::Cancelled {
                        partial: asm.partial(),
                    }
                }
                Ok(n) => n,
            };
            match next {
                None => break,
                Some(Err(error)) => {
                    self.step_text(&mut asm, &mut held, &tail, String::new(), true);
                    return StepOutcome::Failed {
                        error,
                        partial: asm.partial(),
                    }
                }
                Some(Ok(ev)) => {
                    if matches!(ev, StreamEvent::TextDelta { .. } | StreamEvent::ReasoningDelta { .. } | StreamEvent::ToolCallStart { .. } | StreamEvent::ToolCallArgsDelta { .. }) {
                        timing.first_token.get_or_insert_with(tokio::time::Instant::now);
                    }
                    match ev {
                        StreamEvent::TextDelta { text } => {
                            timing.first_text.get_or_insert_with(tokio::time::Instant::now);
                            self.step_text(&mut asm, &mut held, &tail, text, false);
                        }
                        // Continuing the final message: it is all the reply's text.
                        StreamEvent::ReasoningDelta { text } if prefill => {
                            timing.first_text.get_or_insert_with(tokio::time::Instant::now);
                            self.step_text(&mut asm, &mut held, &tail, text, false);
                        }
                        StreamEvent::ReasoningDelta { text } => {
                            asm.reasoning(&text);
                            if cont.is_none() {
                                self.emit(Event::ReasoningDelta { delta: text });
                            }
                        }
                        StreamEvent::ReasoningSignature { signature } => asm.signature(signature),
                        StreamEvent::ToolCallStart { id, name } => asm.call_start(id, name),
                        StreamEvent::ToolCallArgsDelta { id, delta } => asm.call_args(&id, &delta),
                        StreamEvent::ToolCallEnd { .. } => {}
                        StreamEvent::Usage { usage: u } => context::merge_usage(&mut usage, &u),
                        StreamEvent::Done { stop_reason } => stop = Some(stop_reason),
                        StreamEvent::NativeBlock { provider, origin, index, block } => asm.native(provider, origin, index, block),
                        // The API set aside reasoning it could no longer use; the reply goes on.
                        StreamEvent::ThinkingDropped { reason, path } => {
                            tracing::warn!(thread = %self.rec.id, %reason, %path, "provider dropped an earlier thinking block");
                        }
                        StreamEvent::WebSearch { id, query, done, sources, error } => {
                            self.on_web_search(&mut searches, id, query, done, sources, error);
                        }
                    }
                }
            }
        }
        self.step_text(&mut asm, &mut held, &tail, String::new(), true);
        timing.ended = tokio::time::Instant::now();
        StepOutcome::Done {
            message: asm.finish(),
            usage,
            stop,
            timing,
        }
    }

    /// The provider's hosted web search, shown as a read-only `web_search`
    /// tool row (it isn't part of the history sent back to the model).
    fn on_web_search(
        &mut self,
        searches: &mut HashMap<String, (Instant, String)>,
        id: String,
        query: String,
        done: bool,
        sources: Vec<prism_protocol::WebSource>,
        error: Option<String>,
    ) {
        let id = if id.is_empty() { format!("ws_{}", searches.len()) } else { id };
        if !searches.contains_key(&id) {
            searches.insert(id.clone(), (Instant::now(), query.clone()));
            self.emit(Event::ToolCallBegin {
                call_id: id.clone(),
                name: "web_search".into(),
                arguments: serde_json::json!({ "query": query, "hosted": true }),
                read_only: true,
            });
        }
        if !done {
            return;
        }
        let (start, q0) = searches.get(&id).cloned().unwrap_or((Instant::now(), String::new()));
        let q = if query.is_empty() { q0 } else { query };
        let output = match &error {
            Some(code) => format!("Web search failed ({code})."),
            None if sources.is_empty() => format!("Searched the web for \"{q}\"."),
            None => {
                let mut o = format!("Searched the web for \"{q}\": {} results\n", sources.len());
                for s in sources.iter().take(20) {
                    let title = if s.title.is_empty() { &s.url } else { &s.title };
                    o.push_str(&format!("- [{title}]({})\n", s.url));
                }
                o
            }
        };
        self.emit(Event::ToolCallEnd {
            call_id: id,
            output,
            is_error: error.is_some(),
            truncated: false,
            duration_ms: start.elapsed().as_millis() as u64,
        });
    }

    pub(super) fn tool_context(&self) -> ToolContext {
        ToolContext {
            cwd: self.cwd.clone(),
            shell_rules: self.config.shell.clone(),
            cancel: self.cancel.child_token(),
            events: self.tool_events_tx.clone(),
            background: self.background.as_ref().map(|jobs| crate::tools::BackgroundScope {
                jobs: jobs.clone(),
                conversation: self.conversation.clone(),
                owner: self.rec.id.clone(),
                call_id: None,
            }),
            sandbox: None,
        }
    }

    /// Record a finished call: truncate output, emit `ToolCallEnd`.
    pub(super) fn finish_call(
        &mut self,
        call: &Call,
        out: Result<ToolOutput, ToolError>,
        duration_ms: u64,
    ) -> Part {
        let (content, is_error, changes) = match out {
            Ok(o) => (o.content, o.is_error, o.changes),
            Err(ToolError::Cancelled) => (CANCELLED_RESULT.to_string(), true, vec![]),
            Err(e) => {
                log_tool_failure(&call.name, &e);
                (format!("Error: {e}"), true, vec![])
            }
        };
        let (output, truncated) = context::truncate_output(&content, self.config.tool_output_limit);
        self.drain_tool_events();
        if !changes.is_empty() {
            self.persist_files(changes.len());
            self.rec.file_changes.insert(call.id.clone(), changes.clone());
            self.emit(Event::FileChanges {
                call_id: call.id.clone(),
                changes,
            });
        }
        self.emit(Event::ToolCallEnd {
            call_id: call.id.clone(),
            output: output.clone(),
            is_error,
            truncated,
            duration_ms,
        });
        Part::ToolResult {
            call_id: call.id.clone(),
            content: output,
            is_error,
        }
    }

    /// Execute all tool calls of one assistant message. Returns results in call
    /// order (every call gets a result) and whether the turn was interrupted.
    async fn run_tools(&mut self, calls: Vec<Call>) -> (Vec<Part>, bool) {
        let n = calls.len();
        let mut results: Vec<Option<Part>> = vec![None; n];
        let mut cancelled = false;
        let mut i = 0;
        // (An approval answered with Abort ends the turn: nothing after it runs.)
        while i < n && !cancelled && !self.cancel.is_cancelled() {
            let call = calls[i].clone();
            // Keep working: the run's rest, post, finish and schedule (a group's lead, a chat).
            if (self.group.is_some() || self.chat_run.is_some()) && call.invalid.is_none() && crate::persistent::prompt::is_persist_tool(&call.name) {
                match self.run_persist_tool(&call).await {
                    Ok(part) => results[i] = Some(part),
                    Err(Cancelled) => cancelled = true,
                }
                i += 1;
                continue;
            }
            // A chat's `ask` while its run works.
            if self.group.is_none() && call.invalid.is_none() && call.name == crate::group::ASK_TOOL && self.chat_asks() {
                match self.run_group_tool(&call).await {
                    Ok(part) => results[i] = Some(part),
                    Err(Cancelled) => cancelled = true,
                }
                i += 1;
                continue;
            }
            // Group tools: consecutive `assign` calls run together; `ask` and
            // `group_plan` are answered by the thread.
            if self.group.is_some() && call.invalid.is_none() && crate::group::is_group_tool(&call.name) {
                if call.name == crate::group::ASSIGN_TOOL {
                    let is_assign = |c: &Call| c.name == crate::group::ASSIGN_TOOL && c.invalid.is_none();
                    let mut j = i;
                    while j < n && is_assign(&calls[j]) {
                        j += 1;
                    }
                    cancelled = self.run_assigns(&calls, (i..j).collect(), &mut results, None, None).await;
                    i = j;
                } else {
                    match self.run_group_tool(&call).await {
                        Ok(part) => results[i] = Some(part),
                        Err(Cancelled) => cancelled = true,
                    }
                    i += 1;
                }
                continue;
            }
            // Consecutive `spawn_agent` calls run together, at the same time.
            let is_spawn = |c: &Call| c.name == super::subagent::SPAWN_TOOL && c.invalid.is_none();
            if self.subagents_enabled() && is_spawn(&call) {
                let mut j = i;
                while j < n && is_spawn(&calls[j]) {
                    j += 1;
                }
                cancelled = self.run_subagents(&calls, (i..j).collect(), &mut results).await;
                i = j;
                continue;
            }
            // Validation errors are answered immediately.
            let tool = self.tools.get(&call.name);
            let read_only = tool.as_ref().map(|t| t.is_read_only()).unwrap_or(false);
            let early_error = if let Some(reason) = &call.invalid {
                Some(reason.clone())
            } else if let Some(t) = &tool {
                if self.lead_only_reads() && t.changes_files() {
                    Some(format!("You lead this group without changing anything yourself, so '{}' is not available. Hand this to a member with assign.", call.name))
                } else if self.rec.mode == AgentMode::Plan && t.changes_files() {
                    Some(format!("Tool '{}' is not available in plan mode (read-only). Propose the change in your plan instead.", call.name))
                } else {
                    None
                }
            } else {
                Some(format!("Unknown tool '{}'.", call.name))
            };
            if let Some(err) = early_error {
                self.emit(Event::ToolCallBegin {
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    arguments: call.args.clone(),
                    read_only,
                });
                results[i] = Some(self.finish_call(&call, Ok(ToolOutput::err(err)), 0));
                i += 1;
                continue;
            }
            let tool = tool.expect("checked above");

            if read_only {
                // Batch consecutive valid read-only calls and run them in parallel.
                let mut j = i;
                let mut batch: Vec<(usize, DynTool)> = vec![];
                while j < n {
                    let c = &calls[j];
                    match self.tools.get(&c.name) {
                        Some(t) if t.is_read_only() && c.invalid.is_none() => batch.push((j, t)),
                        _ => break,
                    }
                    j += 1;
                }
                cancelled = self.run_parallel(&calls, batch, &mut results).await;
                i = j;
            } else {
                match self.run_mutating(&call, tool).await {
                    Ok(part) => results[i] = Some(part),
                    Err(Cancelled) => cancelled = true,
                }
                i += 1;
            }
        }
        let parts = results
            .into_iter()
            .zip(calls.iter())
            .map(|(r, c)| {
                r.unwrap_or_else(|| {
                    // Never ran (interrupted): close it in history and in the UI.
                    self.emit(Event::ToolCallEnd {
                        call_id: c.id.clone(),
                        output: CANCELLED_RESULT.into(),
                        is_error: true,
                        truncated: false,
                        duration_ms: 0,
                    });
                    Part::ToolResult {
                        call_id: c.id.clone(),
                        content: CANCELLED_RESULT.into(),
                        is_error: true,
                    }
                })
            })
            .collect();
        (parts, cancelled || self.cancel.is_cancelled())
    }

    /// Returns true if cancelled.
    async fn run_parallel(
        &mut self,
        calls: &[Call],
        batch: Vec<(usize, DynTool)>,
        results: &mut [Option<Part>],
    ) -> bool {
        let mut ctx = self.tool_context();
        // The first call of the batch: a process it starts in the background is
        // attributed to its own row (the others' results come in data order).
        if let Some(b) = ctx.background.as_mut() {
            b.call_id = Some(calls[batch[0].0].id.clone());
        }
        let mut set = FuturesUnordered::new();
        for (idx, tool) in batch {
            let call = &calls[idx];
            self.emit(Event::ToolCallBegin {
                call_id: call.id.clone(),
                name: call.name.clone(),
                arguments: call.args.clone(),
                read_only: true,
            });
            let args = call.args.clone();
            let ctx = ctx.clone();
            set.push(async move {
                let start = Instant::now();
                let out = tool.run(args, &ctx).await;
                (idx, out, start.elapsed().as_millis() as u64)
            });
        }
        loop {
            match self.drive(set.next()).await {
                Err(Cancelled) => return true,
                Ok(None) => return false,
                Ok(Some((idx, out, ms))) => {
                    let part = self.finish_call(&calls[idx], out, ms);
                    results[idx] = Some(part);
                }
            }
        }
    }

    /// Whether an approval answer ends the turn here: `Abort` in a turn that
    /// is the person's own (not a group's turn, a Keep working wake or a
    /// subagent, where it is a plain deny and the work goes on). When it does,
    /// the turn is cancelled now, before anything else runs: the calls after
    /// this one are closed as cancelled and no further model request is made.
    fn stop_on(&mut self, decision: ApprovalDecision) -> bool {
        let stop = decision == ApprovalDecision::Abort && self.group.is_none() && self.subagent.is_none() && !self.run_working();
        if stop {
            self.cancel.cancel();
        }
        stop
    }

    /// Approval flow + checkpoint + run for a non-read-only call.
    async fn run_mutating(&mut self, call: &Call, tool: DynTool) -> Result<Part, Cancelled> {
        self.emit(Event::ToolCallBegin {
            call_id: call.id.clone(),
            name: call.name.clone(),
            arguments: call.args.clone(),
            read_only: false,
        });
        let mut ctx = self.tool_context();
        if let Some(b) = ctx.background.as_mut() {
            b.call_id = Some(call.id.clone());
        }

        let kind = {
            let t = tool.clone();
            let args = call.args.clone();
            let c = ctx.clone();
            match self
                .drive(async move { t.describe(&args, &c).await })
                .await?
            {
                Ok(k) => k,
                Err(e) => return Ok(self.finish_call(call, Err(e), 0)),
            }
        };

        let remote_host = remote_host(&kind).map(str::to_string);
        let verdict = match self.approve(call, &kind).await? {
            Gate::Allowed(v) => v,
            Gate::Refused(reason) => return Ok(self.finish_call(call, Ok(ToolOutput::err(format!("Rejected by policy: {reason}"))), 0)),
            Gate::Denied(d) => {
                let out = if self.stop_on(d) { STOPPED_RESULT } else { DENIED_RESULT };
                return Ok(self.finish_call(call, Ok(ToolOutput::err(out)), 0));
            }
            Gate::Queued(out) => return Ok(self.finish_call(call, Ok(out), 0)),
        };

        // Tools that can't change files here (web_fetch, the ssh_* tools)
        // and allow-listed shell commands (ls, git status ...) need no snapshot.
        let harmless = !tool.local_checkpoint()
            || matches!(&kind, ApprovalKind::Command { command, .. } if policy::is_allow_listed(command, &self.config.shell));
        if !harmless {
            self.checkpoint(&checkpoint_label(&call.name, &kind))
                .await?;
        }

        // Commands run in the OS sandbox when there is one, unless the user
        // let this kind of command skip it for the session.
        let sandbox = match &kind {
            ApprovalKind::Command { command, .. } if !self.session.allows_unsandboxed(command, &self.config.sandbox.outside) => {
                crate::sandbox::policy_for(&self.cwd, &self.config.sandbox).map(Arc::new)
            }
            _ => None,
        };
        ctx.sandbox = sandbox.clone();

        let start = Instant::now();
        let args = call.args.clone();
        let t = tool.clone();
        let c = ctx.clone();
        let mut out = self
            .drive(async move { t.run(args, &c).await })
            .await?;
        let denied = match (&sandbox, &out) {
            (Some(policy), Ok(o)) => o.sandbox_denied.clone().map(|d| (policy.clone(), d)),
            _ => None,
        };
        if let Some((policy, denied)) = denied {
            out = self.offer_unsandboxed(call, tool, ctx, &kind, &policy, denied, out).await?;
        }
        let ms = start.elapsed().as_millis() as u64;
        if remote_host.is_some() {
            let (extra, err) = match &out {
                Ok(o) => (o.audit.clone(), None),
                Err(e) => (None, Some(e.to_string())),
            };
            let mut extra = extra.unwrap_or_else(|| serde_json::json!({}));
            extra["ms"] = serde_json::json!(ms);
            self.audit_remote(call, &kind, verdict, Some(&extra), err.as_deref());
        }
        Ok(self.finish_call(call, out, ms))
    }

    /// Whether `call` (described as `kind`) may run: the approval level (stricter
    /// while a Keep working run's person is away), the SSH host's rules, a
    /// grant from an approved pending request, or the person's answer. While
    /// the person is away a call that needs approval waits as a pending
    /// request (`Queued`). Shared by the model's calls and the checks Prism
    /// runs to verify a Keep working run.
    pub(super) async fn approve(&mut self, call: &Call, kind: &ApprovalKind) -> Result<Gate, Cancelled> {
        // Keep working while the person is away: stricter (Full auto needs a
        // sandbox; publishing, pushing, remote hosts and the like always wait).
        let away = self.persist_away();
        let level = if away { self.away_policy() } else { self.rec.approval_policy };
        // Calls on SSH hosts follow the host's rules (policy::remote).
        let remote_host = remote_host(kind).map(str::to_string);
        let mut decision = match &remote_host {
            Some(host) => match self.config.ssh_hosts.get(host) {
                Some(h) => policy::evaluate_remote(
                    &call.name,
                    kind,
                    level,
                    &self.session,
                    &policy::RemoteRules { global: &self.config.shell, ssh: &self.config.ssh, host_id: host, host: h },
                ),
                None => Decision::Reject(format!("the host '{host}' was removed in Settings › SSH Hosts")),
            },
            None => policy::evaluate(&call.name, kind, level, &self.session, &self.config.shell),
        };
        if away && matches!(decision, Decision::Allow) && (crate::persistent::hard_ask(kind) || remote_host.is_some()) {
            decision = Decision::Ask;
        }
        let mut verdict = "auto";
        match decision {
            Decision::Allow => {}
            Decision::Reject(reason) => {
                self.audit_remote(call, kind, "refused", None, Some(&reason));
                return Ok(Gate::Refused(reason));
            }
            Decision::Ask => {
                let fp = crate::persistent::fingerprint(&call.name, kind, &self.rec.cwd);
                if self.persist_take_grant(&fp) {
                    // The person approved exactly this while away: once.
                    verdict = "approved";
                } else if away {
                    self.audit_remote(call, kind, "queued", None, None);
                    return Ok(Gate::Queued(self.queue_approval(call, kind, fp, None)));
                } else {
                    let request_id = new_id();
                    self.emit(Event::ApprovalRequest {
                        request_id: request_id.clone(),
                        call_id: call.id.clone(),
                        tool: call.name.clone(),
                        approval: kind.clone(),
                        subagent: None,
                    });
                    match self.wait_approval_or_away(&request_id).await? {
                        super::persist::Waited::Answered(ApprovalDecision::Approve) => verdict = "approved",
                        super::persist::Waited::Answered(ApprovalDecision::ApproveForSession) => {
                            verdict = "approved_session";
                            self.session.record(&call.name, kind)
                        }
                        super::persist::Waited::Answered(d @ (ApprovalDecision::Deny | ApprovalDecision::Abort)) => {
                            self.audit_remote(call, kind, "denied", None, None);
                            return Ok(Gate::Denied(d));
                        }
                        super::persist::Waited::Away => {
                            self.audit_remote(call, kind, "queued", None, None);
                            return Ok(Gate::Queued(self.queue_approval(call, kind, fp, Some(request_id))));
                        }
                    }
                }
            }
        }
        Ok(Gate::Allowed(verdict))
    }

    /// One line in the SSH audit log for a call on a host.
    fn audit_remote(&self, call: &Call, kind: &ApprovalKind, decision: &str, extra: Option<&serde_json::Value>, error: Option<&str>) {
        let (Some(ssh), Some(host)) = (&self.ssh, remote_host(kind)) else { return };
        let mut e = crate::ssh::AuditEntry {
            ts: super::now_rfc3339(),
            thread: Some(self.conversation.clone()),
            subagent: self.subagent.as_ref().map(|_| self.rec.title.clone()),
            host: host.to_string(),
            target: self.config.ssh_hosts.get(host).map(|h| h.target()).unwrap_or_default(),
            tool: call.name.clone(),
            decision: decision.to_string(),
            error: error.map(|s| s.chars().take(300).collect()),
            ..Default::default()
        };
        match kind {
            ApprovalKind::RemoteCommand { command, cwd, .. } => {
                e.command = Some(command.clone());
                e.cwd = Some(cwd.clone());
            }
            ApprovalKind::RemoteFileChange { path, .. } | ApprovalKind::RemoteFileRead { path, .. } => e.path = Some(path.clone()),
            _ => {}
        }
        if let Some(x) = extra {
            e.merge(x);
            e.ms = x.get("ms").and_then(|v| v.as_u64());
        }
        ssh.record(e);
    }

    /// The sandbox stopped a command: ask (at every approval level, once for
    /// each kind of command) whether to run it again without the sandbox; run it if allowed, otherwise
    /// return the blocked result with a note for the model.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn offer_unsandboxed(
        &mut self,
        call: &Call,
        tool: DynTool,
        mut ctx: ToolContext,
        kind: &ApprovalKind,
        fence: &crate::sandbox::SandboxPolicy,
        denied: String,
        blocked: Result<ToolOutput, ToolError>,
    ) -> Result<Result<ToolOutput, ToolError>, Cancelled> {
        let ApprovalKind::Command { command, cwd, ssh, .. } = kind else {
            return Ok(blocked);
        };
        // (Another member may have been allowed this meanwhile: read now.)
        let outside = self.services.current_config().map(|c| c.sandbox.outside).unwrap_or_else(|| self.config.sandbox.outside.clone());
        let always = policy::always_outside(command, &outside);
        let ask = ApprovalKind::Command { command: command.clone(), cwd: cwd.clone(), sandbox_denied: Some(denied), always, ssh: *ssh };
        // Keep working: running outside the sandbox is never automatic; while
        // the person is away it waits as a pending request.
        let fp = crate::persistent::fingerprint(&call.name, &ask, &self.rec.cwd);
        let decision = if self.persist_take_grant(&fp) || self.session.allows_unsandboxed(command, &outside) {
            ApprovalDecision::Approve
        } else if self.persist_away() {
            let note = self.queue_approval(call, &ask, fp, None);
            return Ok(blocked.map(|mut o| {
                o.content = format!("{}\n{}\n{}", o.content.trim_end(), crate::sandbox::blocked_note(fence), note.content);
                o.sandbox_denied = None;
                o
            }));
        } else {
            let request_id = new_id();
            self.emit(Event::ApprovalRequest {
                request_id: request_id.clone(),
                call_id: call.id.clone(),
                tool: call.name.clone(),
                approval: ask.clone(),
                subagent: None,
            });
            match self.wait_approval_or_away(&request_id).await? {
                super::persist::Waited::Answered(d) => d,
                super::persist::Waited::Away => {
                    let note = self.queue_approval(call, &ask, fp, Some(request_id));
                    return Ok(blocked.map(|mut o| {
                        o.content = format!("{}\n{}\n{}", o.content.trim_end(), crate::sandbox::blocked_note(fence), note.content);
                        o.sandbox_denied = None;
                        o
                    }));
                }
            }
        };
        match decision {
            ApprovalDecision::Approve => {}
            ApprovalDecision::ApproveForSession => self.session.record(&call.name, &ask),
            d @ (ApprovalDecision::Deny | ApprovalDecision::Abort) => {
                let stop = if self.stop_on(d) { format!("\n{STOPPED_RESULT}") } else { String::new() };
                return Ok(blocked.map(|mut o| {
                    o.content = format!("{}\n{}{stop}", o.content.trim_end(), crate::sandbox::blocked_note(fence));
                    o.sandbox_denied = None;
                    o
                }));
            }
        }
        ctx.sandbox = None;
        let args = call.args.clone();
        let out = self
            .drive(async move { tool.run(args, &ctx).await })
            .await?;
        Ok(out.map(|mut o| {
            o.content = format!("{}{}", crate::sandbox::RERUN_NOTE, o.content);
            o
        }))
    }

    /// Snapshot the workspace before a mutation. Failures only warn.
    /// Nothing when checkpoints are off in Settings (`[checkpoints] enabled`).
    pub(crate) async fn checkpoint(&mut self, label: &str) -> Result<(), Cancelled> {
        if !self.config.checkpoints.enabled {
            return Ok(());
        }
        let Some(cp) = self.open_checkpointer().await else {
            return Ok(());
        };
        let label = label.to_string();
        let turn = self.turn_index;
        match self
            .drive(tokio::task::spawn_blocking(move || {
                cp.snapshot(&label, turn)
            }))
            .await?
        {
            Ok(Ok(info)) => {
                self.rec.turn_checkpoint.get_or_insert_with(|| info.id.clone());
                self.rec.checkpoints.push(info.clone());
                self.emit(Event::CheckpointCreated { checkpoint: info });
            }
            Ok(Err(e)) if e.downcast_ref::<crate::store::checkpoint::TooLarge>().is_some() => {
                // Every later snapshot would walk the workspace and fail the
                // same way: stop for this thread, say so once.
                self.checkpoints_disabled = true;
                self.checkpointer = None;
                self.warn(format!("checkpoints disabled: {e}"));
            }
            Ok(Err(e)) => self.warn(format!("checkpoint failed: {e:#}")),
            Err(e) => self.warn(format!("checkpoint failed: {e}")),
        }
        Ok(())
    }
}

/// An error that says the model takes no images at all (not that this one is
/// too large, broken or of a type it doesn't read). Some local servers answer
/// it with a 500.
fn refuses_images(e: &ProviderError) -> bool {
    let info = e.info();
    if matches!(info.status, None | Some(401 | 402 | 403 | 429)) {
        return false;
    }
    let text = format!("{e} {}", info.detail.unwrap_or_default()).to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| text.contains(w));
    let about_one = has(&["image format", "image type", "media type", "media_type", "mime", "too large", "too big", "exceed", "dimension", "resolution", "corrupt", "decode", "download", "base64"]);
    if about_one {
        return false;
    }
    // DeepSeek: "unknown variant `image_url`, expected `text`"; vLLM: "… is not a
    // multimodal model", "At most 0 image(s) may be provided".
    has(&["unknown variant `image", "not a multimodal", "not multimodal", "at most 0 image", "missing data required for image"])
        || (has(&["image", "vision", "multimodal", "multi-modal"])
            && has(&["not support", "n't support", "unsupported", "not take image", "not accept", "n't accept", "not enabled", "no endpoints found"]))
}

/// A 4xx that says the hosted `web_search` tool isn't available here.
fn refuses_web_search(e: &ProviderError) -> bool {
    let info = e.info();
    let text = format!("{e} {}", info.detail.unwrap_or_default()).to_ascii_lowercase();
    let mentions = text.contains("web_search") || text.contains("web search") || text.contains("web-search");
    let client_side = matches!(info.status, Some(s) if (400..500).contains(&s) && s != 429);
    mentions && (client_side || text.contains("not supported") || text.contains("not enabled") || text.contains("unsupported"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_a_model_without_vision_from_a_bad_picture() {
        let e = |status, body: &str| ProviderError::Http { status, body: body.into() };
        for (s, b) in [
            (400, "this server does not take images for this model yet"),
            (400, "Qwen3 is not a multimodal model"),
            (400, "At most 0 image(s) may be provided in one prompt."),
            (400, "Failed to deserialize the JSON body: messages[1]: unknown variant `image_url`, expected `text`"),
            (404, "No endpoints found that support image input"),
            (500, "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj"),
            (400, "Model does not support vision"),
        ] {
            assert!(refuses_images(&e(s, b)), "{b}");
        }
        for (s, b) in [
            (400, "image exceeds 5 MB maximum"),
            (400, "Unsupported image type: image/tiff"),
            (400, "Could not process image"),
            (400, "The media type image/bmp is not supported"),
            (400, "temperature is not supported with this model"),
            (403, "images are not supported on your plan"),
        ] {
            assert!(!refuses_images(&e(s, b)), "{b}");
        }
    }

    fn plan(statuses: &[prism_protocol::PlanStatus]) -> Vec<prism_protocol::PlanItem> {
        statuses.iter().enumerate().map(|(i, s)| prism_protocol::PlanItem { step: format!("s{i}"), status: *s }).collect()
    }
    fn asst_calls(names: &[&str]) -> Message {
        Message {
            role: Role::Assistant,
            parts: names.iter().enumerate().map(|(i, n)| Part::ToolCall { id: format!("c{i}"), name: n.to_string(), arguments: serde_json::json!({}) }).collect(),
            stats: None,
        }
    }

    #[test]
    fn plan_reminder_after_ten_calls_without_an_update() {
        use prism_protocol::PlanStatus::*;
        let open = plan(&[Completed, InProgress, Pending]);
        let nine = vec!["shell"; 9];
        let mut msgs = vec![Message::user_text("go"), asst_calls(&["update_plan"]), asst_calls(&nine)];
        assert_eq!(plan_reminder(&open, &msgs), None);
        msgs.push(asst_calls(&["shell"]));
        assert_eq!(plan_reminder(&open, &msgs), Some(PLAN_REMINDER));
        // Not with a finished plan, or none.
        assert_eq!(plan_reminder(&plan(&[Completed, Completed]), &msgs), None);
        assert_eq!(plan_reminder(&[], &msgs), None);
        // Updated in this round: nothing to say.
        msgs.push(asst_calls(&["shell", "update_plan"]));
        assert_eq!(plan_reminder(&open, &msgs), None);
        // Once reminded, the next one comes ten calls later.
        let mut msgs = vec![asst_calls(&["update_plan"]), asst_calls(&["shell"; 12])];
        msgs.push(Message { role: Role::Tool, parts: vec![Part::Text { text: PLAN_REMINDER.into() }], stats: None });
        msgs.push(asst_calls(&["shell"; 9]));
        assert_eq!(plan_reminder(&open, &msgs), None);
        msgs.push(asst_calls(&["shell"]));
        assert_eq!(plan_reminder(&open, &msgs), Some(PLAN_REMINDER));
    }

    #[test]
    fn assembler_orders_parts_and_parses_args() {
        let mut a = Assembler::default();
        a.reasoning("think");
        a.reasoning("ing");
        a.signature("sig".into());
        a.signature("redacted".into());
        a.text("hello ");
        a.text("world");
        a.call_start("c1".into(), "read_file".into());
        a.call_args("c1", "{\"path\":");
        a.call_args("c1", "\"a.txt\"}");
        a.call_start("c2".into(), "x".into());
        a.call_args("c2", "{bad");
        a.call_start("c3".into(), "y".into());
        a.call_start("c4".into(), "z".into());
        a.call_args("c4", r#""{\"a\":1}""#);
        let m = a.finish();
        assert_eq!(m.parts.len(), 7);
        assert_eq!(
            m.parts[0],
            Part::Reasoning {
                text: "thinking".into(),
                signature: Some("sig".into())
            }
        );
        assert_eq!(
            m.parts[1],
            Part::Reasoning {
                text: String::new(),
                signature: Some("redacted".into())
            }
        );
        assert_eq!(m.text(), "hello world");
        let calls: Vec<_> = m.tool_calls().collect();
        assert_eq!(calls[0].2, &serde_json::json!({"path": "a.txt"}));
        assert!(invalid_args_reason(calls[1].2).is_some());
        assert_eq!(calls[2].2, &serde_json::json!({}));
        assert!(invalid_args_reason(calls[2].2).is_none());
        assert_eq!(
            calls[3].2,
            &serde_json::json!({"a": 1}),
            "JSON-string args are unwrapped"
        );
    }

    #[test]
    fn partial_keeps_text_only() {
        let mut a = Assembler::default();
        a.reasoning("hmm");
        a.text("partial");
        a.call_start("c1".into(), "t".into());
        let m = a.partial().unwrap();
        assert_eq!(
            m.parts,
            vec![Part::Text {
                text: "partial".into()
            }]
        );
        assert!(Assembler::default().partial().is_none());
    }
}

/// A tool that failed on Prism's side (it couldn't start a process, read or
/// write a file …) goes to Prism's log. The model's own mistakes (bad
/// arguments, a path outside the workspace, a patch that doesn't match) and
/// commands that exit non-zero are ordinary results, not logged.
fn log_tool_failure(tool: &str, e: &ToolError) {
    if let ToolError::Failed(m) = e {
        if !m.starts_with("Patch NOT applied") {
            let m: String = m.chars().take(300).collect();
            tracing::warn!(target: "prism::tool", tool, "tool failed: {m}");
        }
    }
}

//! The thread side of groups (see `crate::group`): the lead's `assign` calls
//! run members as child sessions through [`Thread::run_children`] (the
//! subagent machinery), image members draw through
//! [`super::Services::generate_image`], `ask` questions reach the person (or
//! the requester), `group_plan` reads and writes the shared plan. The group's
//! state lives in one [`GroupShared`] that the lead and every member session
//! of the conversation share; the lead's record keeps it.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use prism_protocol::{
    AgentMode, AskCategory, AskReply, AssignStatus, Event, FileChange, Group, GroupQuestion, GroupThread, MemberKind, MemberPermission,
    MemberSession, Message, ModelRequest, Part, ReplyMode, Role, SubagentRecord, ToolSpec, TurnEndReason,
};
use serde_json::{json, Value};

use super::subagent::{ChildHooks, ChildJob, ChildOutcome, ChildSpec, ChildWork, SubagentRole, Wrap};
use super::turn::Call;
use super::{collect_text, new_id, new_record, user_message, Cancelled, Thread};
use crate::group::plan::{PlanError, PlanStore};
use crate::group::runtime::{self, Admit, AssignRequest, Outcome, USER};
use crate::group::{self as grp, uploads, ImageJob, RoomCue};
use crate::tools::{Tool, ToolOutput};

/// The group state of one conversation, shared by the lead and its members' sessions.
pub(crate) struct GroupShared {
    pub g: GroupThread,
    /// The writer assignment that may change files now.
    pub writer: Option<String>,
}

/// What makes a thread part of a group.
#[derive(Clone)]
pub(crate) struct GroupCtx {
    pub shared: Arc<Mutex<GroupShared>>,
    /// Member id of this thread (the lead's id for the conversation itself).
    pub me: String,
    /// The assignment this session works on (None: the lead's own turn).
    pub assignment: Option<String>,
    /// The conversation's own thread (the lead), which keeps the record.
    pub root: bool,
    /// `$PRISM_HOME`, for the shared plan.
    pub home: Option<PathBuf>,
    /// Id of the conversation (the plan's folder).
    pub conversation: String,
}

impl GroupCtx {
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, GroupShared> {
        self.shared.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Links of a reply @mentioning a teammate who then answers (OpenMausBot: 3).
const MAX_HOPS: u8 = 3;
/// Turns in the room for one message from the person, all links included.
const MAX_ROOM_TURNS: usize = 12;
/// The routing call (reply mode auto) gives up after this; the lead answers.
const ROUTE_TIMEOUT_SECS: u64 = 15;

/// Someone's turn in the room.
struct Turn {
    who: String,
    cue: RoomCue,
    /// Who it answers: [`USER`] or the member that mentioned it.
    from: String,
    hop: u8,
}

const SUMMARY_PROMPT: &str = "You ended without a report. Write it now in one to three lines: what you did, which files changed and what is left.";

/// One `assign` target of a call, after the guards.
enum Entry {
    Run { member: String, id: String },
    Existing { member: String, id: String },
    Refused { member: String, message: String },
}

impl Thread {
    /// A conversation whose record has a group becomes its lead.
    pub(super) fn with_group(mut self) -> Self {
        if let Some(g) = self.rec.group.as_deref() {
            let me = g.group.lead.clone();
            self.group = Some(GroupCtx {
                shared: Arc::new(Mutex::new(GroupShared { g: g.clone(), writer: None })),
                me,
                assignment: None,
                root: true,
                home: self.skills_home.clone(),
                conversation: self.rec.id.clone(),
            });
        }
        self
    }

    /// The uploads folder of Prism's home (None without a home: tests).
    fn uploads_root(&self) -> Option<std::path::PathBuf> {
        self.skills_home.as_deref().map(uploads::root)
    }

    /// Where a group's attachments are saved: `~/.prism/uploads/<group>`
    /// (the work folder's `.prism/uploads` only without a home).
    fn upload_base(&self, group_id: &str) -> std::path::PathBuf {
        match &self.skills_home {
            Some(h) => uploads::group_dir(h, group_id),
            None => self.cwd.join(".prism/uploads"),
        }
    }

    pub(super) fn is_group_root(&self) -> bool {
        self.group.as_ref().is_some_and(|g| g.root)
    }

    /// Copy the shared group state into the record (the lead saves it). The
    /// person's new messages get their time here (saves follow them at once);
    /// a rewind that took some away takes their times too.
    pub(super) fn sync_group(&mut self) {
        if let Some(ctx) = self.group.as_ref().filter(|g| g.root) {
            let mut sh = ctx.lock();
            let said = sh.g.earlier.iter().chain(self.rec.messages.iter()).filter(|m| is_prompt(m)).count();
            let now = Utc::now().to_rfc3339();
            sh.g.said_at.truncate(said);
            while sh.g.said_at.len() < said {
                sh.g.said_at.push(now.clone());
            }
            let g = sh.g.clone();
            drop(sh);
            self.rec.group = Some(Box::new(g));
        }
    }

    /// A compaction replaced `old` with a summary: the room keeps showing it.
    pub(super) fn archive_room(&mut self, old: &[Message]) {
        let Some(ctx) = self.group.as_ref().filter(|g| g.root) else { return };
        let keep = old.iter().filter(|m| !crate::context::compact::is_summary(m) && !is_summary_ack(m)).cloned();
        ctx.lock().g.earlier.extend(keep);
    }

    /// The lead's model can't see pictures: they stay in the room (and the
    /// record) but its requests carry only their markers with the saved paths.
    pub(super) fn strip_unseen_images(&self, messages: &mut [Message]) {
        if !self.is_group_root() || self.model_info.as_ref().and_then(|m| m.supports_images) != Some(false) {
            return;
        }
        for m in messages.iter_mut().filter(|m| m.role == Role::User) {
            m.parts.retain(|p| !matches!(p, Part::Image { .. }));
            if m.parts.is_empty() {
                m.parts.push(Part::Text { text: "(pictures you can't see)".into() });
            }
        }
    }

    pub(super) fn emit_group_update(&self) {
        if let Some(ctx) = &self.group {
            let status = runtime::status(&ctx.lock().g);
            self.emit(Event::GroupUpdate { status });
        }
    }

    /// A message from the person: a new run with fresh budgets. The group's
    /// definition is read again (it may have been edited).
    pub(super) fn start_group_run(&mut self) {
        let Some(ctx) = self.group.clone() else { return };
        self.reload_group_definition();
        self.follow_group_folder();
        {
            let mut sh = ctx.lock();
            runtime::start_run(&mut sh.g, Utc::now());
            sh.writer = None;
        }
        self.emit_group_update();
    }

    /// A message starts in the group's work folder: when it was changed (to
    /// a folder that exists), the conversation moves there and carries on,
    /// history and members included, instead of starting over. Checkpoints
    /// and the sandbox follow the new folder. A scratch choice ('') keeps the
    /// current folder.
    fn follow_group_folder(&mut self) {
        let Some(ctx) = self.group.clone().filter(|g| g.root) else { return };
        let Some(folder) = ctx.lock().g.group.folder.clone().filter(|f| !f.trim().is_empty()) else { return };
        let Ok(dir) = std::fs::canonicalize(folder.trim()) else { return };
        if !dir.is_dir() || dir == self.cwd {
            return;
        }
        self.cwd = dir.clone();
        self.rec.cwd = dir.display().to_string();
        // Snapshots belong to a folder: open them again for the new one.
        self.checkpointer = None;
        self.checkpoints_disabled = false;
        self.emit_session_configured();
    }

    /// Read the group's definition again (it may have been edited): members,
    /// their permissions and models from now on, and the group's approval
    /// level for this conversation (members running now get it too, see
    /// `run_assigns`). False: not a group's lead, or the group is gone.
    pub(super) fn reload_group_definition(&mut self) -> bool {
        let Some(ctx) = self.group.clone().filter(|g| g.root) else { return false };
        let Some(home) = &ctx.home else { return false };
        let id = ctx.lock().g.group.id.clone();
        let Some(def) = prism_config::groups::find_group_in(home, &id) else { return false };
        self.rec.approval_policy = def.approval_policy;
        ctx.lock().g.group = def;
        true
    }

    /// One model request of the lead: counts toward the run's budgets. (In a
    /// chat, or a chat's subagent, it counts toward the chat's Keep-working run.)
    pub(super) fn group_step(&mut self, cost_before: f64) {
        let delta = self.cost.unwrap_or(0.0) - cost_before;
        let tokens = self.last_usage.input_tokens + self.last_usage.output_tokens;
        if self.chat_run.is_some() {
            self.persist_step(delta.max(0.0), tokens);
        }
        let Some(ctx) = self.group.clone().filter(|g| g.root) else { return };
        // Keep working: the run's spend (and the step of the wake).
        self.persist_step(delta.max(0.0), tokens);
        let paused = runtime::record_step(&mut ctx.lock().g, delta, Utc::now());
        if paused {
            let msg = ctx.lock().g.run.paused.as_ref().map(|p| p.message.clone()).unwrap_or_default();
            self.warn(format!("Group paused: {msg}"));
        }
        self.emit_group_update();
    }

    pub(super) fn group_tool_specs(&self) -> Vec<ToolSpec> {
        let Some(ctx) = &self.group else { return vec![] };
        let sh = ctx.lock();
        let mut out = vec![];
        let depth = ctx.assignment.as_deref().and_then(|a| runtime::find(&sh.g, a)).map(|a| a.depth).unwrap_or(1);
        let may_assign = ctx.root || (sh.g.group.member(&ctx.me).is_some_and(|m| m.can_assign) && depth < runtime::MAX_DEPTH);
        if may_assign {
            out.push(grp::assign_spec(&sh.g.group, &ctx.me));
        }
        out.push(grp::ask_spec(ctx.root));
        out.push(grp::plan_spec());
        out
    }

    pub(super) fn push_group_prompt(&self, system: &mut String) {
        let Some(ctx) = self.group.as_ref().filter(|g| g.root) else { return };
        let sh = ctx.lock();
        if let Some(lead) = sh.g.group.member(&ctx.me) {
            system.push_str(&grp::lead_section(&sh.g.group, lead));
        }
    }

    fn plan_store(&self) -> Option<PlanStore> {
        let ctx = self.group.as_ref()?;
        Some(PlanStore::new(ctx.home.as_deref()?, &ctx.conversation))
    }

    /// `ask` and `group_plan`.
    pub(super) async fn run_group_tool(&mut self, call: &Call) -> Result<Part, Cancelled> {
        self.emit(Event::ToolCallBegin { call_id: call.id.clone(), name: call.name.clone(), arguments: call.args.clone(), read_only: true });
        let start = std::time::Instant::now();
        let out = if call.name == grp::ASK_TOOL { self.ask(call).await? } else { self.group_plan(&call.args) };
        Ok(self.finish_call(call, Ok(out), start.elapsed().as_millis() as u64))
    }

    async fn ask(&mut self, call: &Call) -> Result<ToolOutput, Cancelled> {
        let q = match grp::parse_ask(&call.args) {
            Ok(q) => q,
            Err(e) => return Ok(ToolOutput::err(e)),
        };
        // A chat's agent asks too while its Keep-working run works (no group then).
        let me = self.group.as_ref().map(|c| c.me.clone()).unwrap_or_default();
        // `other` goes to whoever assigned the work; the lead reports to the person.
        if let Some(ctx) = self.group.clone().filter(|c| q.category == AskCategory::Other && !c.root) {
            let requester = {
                let mut sh = ctx.lock();
                let a = ctx.assignment.as_deref().and_then(|id| sh.g.assignments.iter_mut().find(|a| a.id == id));
                match a {
                    Some(a) => {
                        a.question = Some(GroupQuestion { question: q.question.clone(), category: q.category, default: q.default.clone(), from: ctx.me.clone(), answer: None, items: q.items.clone() });
                        a.requester.clone()
                    }
                    None => String::new(),
                }
            };
            let who = self.member_name(&requester);
            self.emit_group_update();
            let default = &q.default;
            return Ok(ToolOutput::ok(format!(
                "Your question goes to {who} with your report; they will answer in a follow-up assignment. Stop here: end your turn now with a short report that ends with the question and your default ({default})."
            )));
        }
        // Keep working while the person is away: the question waits as a pending request.
        if self.persist_away() {
            return Ok(self.queue_question(&q, None));
        }
        let request_id = new_id();
        self.emit(Event::Question {
            request_id: request_id.clone(),
            call_id: call.id.clone(),
            from: me,
            question: q.question.clone(),
            category: q.category,
            default: q.default.clone(),
            items: q.items.clone(),
        });
        let reply = match self.wait_answer_or_away(&request_id).await? {
            super::persist::Waited::Answered(a) => a,
            super::persist::Waited::Away => return Ok(self.queue_question(&q, Some(request_id))),
        };
        Ok(ToolOutput::ok(q.answer_text(&reply)))
    }

    /// Wait for the answer to question `request_id`, handling other ops meanwhile.
    pub(super) async fn wait_answer(&mut self, request_id: &str) -> Result<AskReply, Cancelled> {
        loop {
            if let Some(a) = self.answers.remove(request_id) {
                return Ok(a);
            }
            if self.cancel.is_cancelled() || self.ops_closed {
                return Err(Cancelled);
            }
            let cancel = self.cancel.clone();
            let op = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Cancelled),
                op = self.ops.recv() => op,
            };
            self.handle_turn_op(op).await;
        }
    }

    fn group_plan(&mut self, args: &Value) -> ToolOutput {
        let Some(store) = self.plan_store() else {
            return ToolOutput::err("The shared plan is not available here.");
        };
        let ctx = self.group.clone().expect("group tool outside a group");
        let text = args.get("text").and_then(Value::as_str).unwrap_or("");
        let res = match args.get("action").and_then(Value::as_str).unwrap_or("read") {
            "read" => {
                let (rev, text) = store.read();
                return if rev == 0 {
                    ToolOutput::ok("There is no plan yet (revision 0). Create it with action write and base_revision 0.")
                } else {
                    ToolOutput::ok(format!("Revision {rev}:\n\n{text}"))
                };
            }
            "write" => {
                let Some(base) = args.get("base_revision").and_then(Value::as_u64) else {
                    return ToolOutput::err("write needs base_revision: the revision you read (0 for a new plan).");
                };
                store.write(base, text, &ctx.me)
            }
            "append" if !text.trim().is_empty() => store.append(text, &ctx.me),
            "append" => return ToolOutput::err("append needs text."),
            other => return ToolOutput::err(format!("Unknown action '{other}': use read, write or append.")),
        };
        match res {
            Ok(rev) => {
                ctx.lock().g.plan_revision = rev;
                self.emit_group_update();
                ToolOutput::ok(format!("Saved the plan as revision {rev}."))
            }
            Err(e @ PlanError::Conflict { .. }) => ToolOutput::err(e.to_string()),
            Err(e) => ToolOutput::err(e.to_string()),
        }
    }

    fn member_name(&self, id: &str) -> String {
        if id == USER {
            return "the user".into();
        }
        let Some(ctx) = &self.group else { return id.into() };
        ctx.lock().g.group.member(id).map(|m| m.name.clone()).unwrap_or_else(|| id.to_string())
    }

    /// A message from the person in the group's room. Who answers: the
    /// members it @mentions (the lead too), everyone for `@everyone`, else the
    /// group's reply mode (auto: a quick routing call). They answer one after
    /// another, each hearing the ones before; a reply with a line that starts
    /// with @Name asks that teammate for something and brings them in next (at
    /// most [`MAX_HOPS`] links, one ask back per pair). The whole round is one turn.
    pub(super) async fn run_room(&mut self, text: String, images: Vec<prism_protocol::ImageInput>) {
        let Some(ctx) = self.group.clone() else { return };
        let group = ctx.lock().g.group.clone();
        let lead = group.lead.clone();
        // Attachments are saved under Prism's home (not the project): anyone can open them, the lead can pass them on.
        let text = uploads::save(&self.upload_base(&group.id), &text, &images, &Utc::now().format("%Y-%m-%d").to_string());
        let picked = grp::addressed(&group, &uploads::prompt_of(&text));
        self.room_inputs = RoomInputs { text: text.clone(), images: images.clone(), ..Default::default() };
        let msg = user_message(text.clone(), images);
        let turn_id = self.begin_turn(msg).await;
        let picked = match picked {
            Some(a) => Some((a, false)),
            None => match group.reply {
                ReplyMode::Lead => None,
                ReplyMode::Everyone => Some((grp::Addressed::Everyone, false)),
                ReplyMode::Auto => self.route(&group, &uploads::shorten(&text)).await.map(|a| (a, true)),
            },
        };
        let mut queue: VecDeque<Turn> = VecDeque::new();
        match picked {
            None => queue.push_back(Turn { who: lead.clone(), cue: RoomCue::Named, from: USER.into(), hop: 0 }),
            Some((grp::Addressed::Everyone, _)) => {
                for id in grp::everyone(&group) {
                    queue.push_back(Turn { who: id, cue: RoomCue::Everyone, from: USER.into(), hop: 0 });
                }
            }
            Some((grp::Addressed::Members(ids), auto)) => {
                for id in ids {
                    queue.push_back(Turn { who: id, cue: if auto { RoomCue::Picked } else { RoomCue::Named }, from: USER.into(), hop: 0 });
                }
            }
        }

        let mut reason = TurnEndReason::Completed;
        let mut spoke: HashMap<String, u32> = HashMap::new();
        // Asks between two members this round (either direction).
        let mut asks: HashMap<(String, String), u32> = HashMap::new();
        let mut first = true;
        let mut total = 0;
        while let Some(turn) = queue.pop_front() {
            if self.cancel.is_cancelled() {
                reason = TurnEndReason::Interrupted;
                break;
            }
            if ctx.lock().g.run.paused.is_some() || total >= MAX_ROOM_TURNS {
                break;
            }
            total += 1;
            *spoke.entry(turn.who.clone()).or_default() += 1;
            let (reply, handed_out) = if turn.who == lead {
                if !first {
                    let why = match &turn.cue {
                        RoomCue::Teammate(who) => format!("{who} mentioned you"),
                        RoomCue::Everyone => "the person wrote to everyone".into(),
                        _ => "the person addressed you too".into(),
                    };
                    self.nudge(&format!("[Room] Your turn: {why}. Answer in the room."));
                }
                let before = self.rec.messages.len();
                let r = self.turn_loop().await;
                let new = &self.rec.messages[before.min(self.rec.messages.len())..];
                let reply = new.iter().rev().filter(|m| m.role == Role::Assistant).map(|m| m.text()).find(|t| !t.trim().is_empty()).unwrap_or_default();
                let assigned = new.iter().any(|m| m.parts.iter().any(|p| matches!(p, Part::ToolCall { name, .. } if name == grp::ASSIGN_TOOL)));
                if r != TurnEndReason::Completed {
                    reason = r;
                    break;
                }
                (reply, assigned)
            } else {
                match self.room_turn(&turn).await {
                    Some(reply) => (reply, false),
                    None => {
                        reason = TurnEndReason::Interrupted;
                        break;
                    }
                }
            };
            first = false;
            if turn.hop >= MAX_HOPS || handed_out || grp::is_pass(&reply) {
                continue;
            }
            // Teammates this reply asks for something: a line that starts with
            // @Name (a name mid-sentence only refers to them). Not image
            // members (they get work through assign), nobody twice in a row of
            // the queue, at most two turns each, and one ask back per pair:
            // A asks B, B may ask A once, then the round moves on.
            let speaker = group.member(&turn.who).map(|m| m.name.clone()).unwrap_or_else(|| turn.who.clone());
            for (id, line) in grp::requests(&group, &reply) {
                let chat = group.member(&id).is_some_and(|m| m.kind == MemberKind::Chat);
                let pair = if turn.who < id { (turn.who.clone(), id.clone()) } else { (id.clone(), turn.who.clone()) };
                if id == turn.who || !chat || queue.iter().any(|t| t.who == id) || spoke.get(&id).copied().unwrap_or(0) >= 2 || asks.get(&pair).copied().unwrap_or(0) >= 2 {
                    continue;
                }
                *asks.entry(pair).or_default() += 1;
                if id == lead {
                    self.nudge(&format!("[Room] {speaker} asks you: {line}"));
                }
                queue.push_back(Turn { who: id, cue: RoomCue::Teammate(speaker.clone()), from: turn.who.clone(), hop: turn.hop + 1 });
            }
        }
        // Lines the person typed while members spoke: the lead takes them.
        if reason == TurnEndReason::Completed && !self.pending_user.is_empty() && !self.cancel.is_cancelled() {
            reason = self.turn_loop().await;
        }
        self.room_inputs = RoomInputs::default();
        // Keep working: the person's round was a wake of the run.
        self.end_wake(reason).await;
        self.end_turn(turn_id, reason);
    }

    /// Who answers a message that names nobody (reply mode auto). None: the lead.
    async fn route(&mut self, group: &Group, text: &str) -> Option<grp::Addressed> {
        if group.members.iter().filter(|m| m.kind == MemberKind::Chat).count() < 2 {
            return None;
        }
        let lines = self.room_lines();
        // The message itself is the last line.
        let recent = grp::room_window(&lines[..lines.len().saturating_sub(1)], 12, 4000);
        let req = ModelRequest {
            model: self.rec.model.clone(),
            system: Some("You route messages in a group chat. Answer with JSON only.".into()),
            messages: vec![Message::user_text(grp::router_prompt(group, &recent, text))],
            tools: vec![],
            effort: None,
            max_output_tokens: Some(1024),
            temperature: None,
            reasoning: None,
            compat: None,
            web_search: false,
            sampling: Default::default(),
            continue_final: false,
        };
        let provider = self.ensure_provider().await.ok()?;
        let cost_before = self.cost.unwrap_or(0.0);
        let fut = tokio::time::timeout(std::time::Duration::from_secs(ROUTE_TIMEOUT_SECS), collect_text(provider, req));
        let (answer, usage) = match self.drive(fut).await {
            Ok(Ok(Ok(r))) => r,
            Ok(Ok(Err(e))) => {
                tracing::warn!("room routing failed: {e}");
                return None;
            }
            _ => return None,
        };
        if let Some(u) = usage {
            self.rec.total_usage.add(&u);
            if let Some(c) = crate::context::cost_usd(&u, self.model_info.as_ref()) {
                self.cost = Some(self.cost.unwrap_or(0.0) + c);
            }
        }
        self.group_step(cost_before);
        let picked = grp::parse_route(group, &answer);
        // The lead alone is the default anyway.
        match picked {
            Some(grp::Addressed::Members(ids)) if ids == [group.lead.clone()] => None,
            p => p,
        }
    }

    /// Add a line for the lead to the newest tool result (who it should answer).
    fn nudge(&mut self, line: &str) {
        if let Some(Part::ToolResult { content, .. }) = self.rec.messages.last_mut().filter(|m| m.role == Role::Tool).and_then(|m| m.parts.last_mut()) {
            content.push_str(&format!("\n\n{line}"));
        }
    }

    /// A member's turn in the room, recorded like an `assign` call of the
    /// lead (so the lead hears the reply). The reply text; None if stopped.
    async fn room_turn(&mut self, turn: &Turn) -> Option<String> {
        let trigger = match &turn.cue {
            RoomCue::Teammate(_) => self.room_lines().last().map(|(_, t)| t.clone()).unwrap_or_default(),
            _ => self.rec.messages.iter().rev().find(|m| m.role == Role::User).map(|m| m.text()).unwrap_or_default(),
        };
        let trigger = uploads::shorten(&trigger);
        let brief: String = {
            let ctx = self.group.as_ref()?;
            let g = ctx.lock().g.group.clone();
            let b = grp::strip_mentions(&g, &trigger);
            if b.trim().is_empty() { trigger.clone() } else { b }
        };
        let call = Call {
            id: format!("room_{}", &new_id()[..8]),
            name: grp::ASSIGN_TOOL.into(),
            args: json!({ "to": [turn.who], "brief": brief.chars().take(2000).collect::<String>(), "room": true }),
            invalid: None,
        };
        let part = Part::ToolCall { id: call.id.clone(), name: call.name.clone(), arguments: call.args.clone() };
        match self.rec.messages.last_mut() {
            Some(m) if m.role == Role::Assistant => m.parts.push(part),
            _ => self.rec.messages.push(Message { role: Role::Assistant, parts: vec![part], stats: None }),
        }
        self.save();
        let calls = vec![call];
        let mut results = vec![None];
        let cancelled = self.run_assigns(&calls, vec![0], &mut results, Some(turn.from.clone()), Some(turn.cue.clone())).await;
        let part = results.pop().flatten().unwrap_or_else(|| Part::ToolResult { call_id: calls[0].id.clone(), content: super::turn::CANCELLED_RESULT.into(), is_error: true });
        self.rec.messages.push(Message { role: Role::Tool, parts: vec![part], stats: None });
        self.save();
        if cancelled {
            return None;
        }
        let ctx = self.group.as_ref()?;
        let sh = ctx.lock();
        let a = sh.g.assignments.iter().rev().find(|a| a.call_id == calls[0].id)?;
        Some(a.result.clone().unwrap_or_default())
    }

    /// The room's conversation so far, oldest first: the person's messages,
    /// the lead's answers, members' room replies, hand-offs and reports.
    pub(super) fn room_lines(&self) -> Vec<grp::RoomLine> {
        let Some(ctx) = &self.group else { return vec![] };
        let sh = ctx.lock();
        let g = &sh.g;
        let name = |id: &str| g.group.member(id).map(|m| m.name.clone()).unwrap_or_else(|| id.to_string());
        let lead = name(&g.group.lead);
        let mut out = vec![];
        for m in &self.rec.messages {
            match m.role {
                Role::User if crate::context::compact::is_summary(m) || prism_protocol::is_wake_text(&m.text()) => {}
                Role::User => {
                    let t = uploads::shorten(&m.text());
                    if !t.trim().is_empty() {
                        out.push(("The person".to_string(), t));
                    }
                }
                Role::Assistant => {
                    for p in &m.parts {
                        match p {
                            Part::Text { text } if !grp::is_pass(text) && text != crate::context::compact::SUMMARY_ACK => out.push((lead.clone(), text.clone())),
                            Part::ToolCall { id, name: tool, .. } if tool == grp::ASSIGN_TOOL => {
                                for a in g.assignments.iter().filter(|a| &a.call_id == id) {
                                    let who = name(&a.member);
                                    let result = a.result.clone().unwrap_or_default();
                                    if a.room {
                                        if !a.images.is_empty() {
                                            out.push((who, format!("(drew {} picture(s): {})", a.images.len(), a.images.join(", "))));
                                        } else if !grp::is_pass(&result) {
                                            out.push((who, result));
                                        }
                                    } else {
                                        let from = if a.requester == USER { "The person".to_string() } else { name(&a.requester) };
                                        out.push((format!("{from} → {who} (hand-off)"), a.brief.clone()));
                                        if !result.trim().is_empty() {
                                            out.push((format!("{who} (report)"), result));
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// Run the `assign` calls `batch` (indices into `calls`): check every
    /// target with the guards, run the admitted ones together (one writer at
    /// a time) and give each call its members' reports. `requester`: who
    /// asks (default: this thread's member). Returns true if interrupted.
    pub(super) async fn run_assigns(&mut self, calls: &[Call], batch: Vec<usize>, results: &mut [Option<Part>], requester: Option<String>, room: Option<RoomCue>) -> bool {
        let ctx = self.group.clone().expect("assign outside a group");
        let requester = requester.unwrap_or_else(|| ctx.me.clone());
        let parent = if requester == USER { None } else { ctx.assignment.clone() };
        let now = Utc::now();
        let mut per_call: Vec<(usize, Vec<Entry>)> = vec![];
        for &idx in &batch {
            let call = &calls[idx];
            let args = grp::parse_assign(&call.args);
            let read_only = {
                let sh = ctx.lock();
                args.as_ref().map(|a| a.to.iter().all(|m| a.mode == prism_protocol::AssignMode::Consult || sh.g.group.member(m).is_none_or_ro())).unwrap_or(true)
            };
            self.emit(Event::ToolCallBegin { call_id: call.id.clone(), name: call.name.clone(), arguments: call.args.clone(), read_only });
            let args = match args {
                Ok(a) => a,
                Err(e) => {
                    results[idx] = Some(self.finish_call(call, Ok(ToolOutput::err(e)), 0));
                    continue;
                }
            };
            let mut entries = vec![];
            let mut sh = ctx.lock();
            for to in &args.to {
                let req = AssignRequest {
                    call_id: call.id.clone(),
                    requester: requester.clone(),
                    parent: parent.clone(),
                    to: to.clone(),
                    brief: args.brief.clone(),
                    done_when: args.done_when.clone(),
                    files: args.files.clone(),
                    mode: args.mode,
                    rework: args.rework,
                    answers: args.answers.clone(),
                    room: room.is_some(),
                };
                let member = sh.g.group.member(to).map(|m| m.id.clone()).unwrap_or_else(|| to.clone());
                entries.push(match runtime::admit(&mut sh.g, &req, now) {
                    Admit::Run(id) => Entry::Run { member, id },
                    Admit::Existing(id) => Entry::Existing { member, id },
                    Admit::Refused { message, .. } => Entry::Refused { member, message },
                });
            }
            drop(sh);
            per_call.push((idx, entries));
        }
        self.emit_group_update();

        // One snapshot before writers start: restoring it undoes their edits too.
        let writers: Vec<String> = {
            let sh = ctx.lock();
            per_call
                .iter()
                .flat_map(|(_, es)| es.iter())
                .filter_map(|e| match e {
                    Entry::Run { id, .. } if !runtime::read_only(&sh.g, id) => runtime::find(&sh.g, id).map(|a| a.brief.clone()),
                    _ => None,
                })
                .collect()
        };
        if !writers.is_empty() {
            let label = format!("before assign: {}", writers.join(", ").chars().take(60).collect::<String>());
            if self.checkpoint(&label).await.is_err() {
                return true;
            }
        }

        // Whose model takes pictures (unknown counts as yes, like the chat's "send anyway").
        let mut sees: HashMap<String, bool> = HashMap::new();
        for (_, entries) in &per_call {
            for e in entries {
                let Entry::Run { member, .. } = e else { continue };
                if sees.contains_key(member) {
                    continue;
                }
                let def = ctx.lock().g.group.member(member).cloned();
                if let Some(d) = def {
                    let ok = self.services.model_info(&d.provider, &d.model).await.and_then(|m| m.supports_images) != Some(false);
                    sees.insert(member.clone(), ok);
                }
            }
        }

        // Children: one per admitted target.
        let mut jobs = vec![];
        let mut keys: HashMap<usize, (usize, String, usize)> = HashMap::new(); // key → (call idx, assignment id, session length before)
        let mut writer_keys: HashMap<usize, String> = HashMap::new();
        let mut key = 0usize;
        for (idx, entries) in &per_call {
            for e in entries {
                let Entry::Run { member, id } = e else { continue };
                let sees_pictures = sees.get(member).copied().unwrap_or(false);
                let (job, before, writer) = self.member_job(&ctx, key, &calls[*idx].id, member, id, &requester, room.as_ref(), sees_pictures);
                keys.insert(key, (*idx, id.clone(), before));
                if writer {
                    writer_keys.insert(key, id.clone());
                }
                jobs.push(job);
                key += 1;
            }
        }
        let outcomes = if jobs.is_empty() {
            (vec![], false)
        } else {
            let mut hooks = GroupHooks {
                ctx: ctx.clone(),
                ids: keys.iter().map(|(k, (_, id, _))| (*k, id.clone())).collect(),
                writers: writer_keys,
                last_cost: HashMap::new(),
                events: self.events.clone(),
                hub: self.hub(),
            };
            self.run_children(jobs, &mut hooks).await
        };
        let (outcomes, cancelled) = outcomes;
        let mut by_id: HashMap<String, Outcome> = HashMap::new();
        let mut changes_by_call: HashMap<usize, Vec<FileChange>> = HashMap::new();
        for (k, out) in outcomes {
            let Some((idx, id, before)) = keys.get(&k).cloned() else { continue };
            changes_by_call.entry(idx).or_default().extend(out.changes.iter().cloned());
            let outcome = self.settle_assignment(&ctx, &calls[idx].id, &id, before, out);
            by_id.insert(id, outcome);
        }
        self.emit_group_update();

        for (idx, entries) in per_call {
            let call = &calls[idx];
            let sh = ctx.lock();
            let mut parts = vec![];
            let mut ok = 0;
            for e in &entries {
                match e {
                    Entry::Run { member, id } | Entry::Existing { member, id } => {
                        let name = sh.g.group.member(member).map(|m| m.name.clone()).unwrap_or_else(|| member.clone());
                        let Some(a) = runtime::find(&sh.g, id) else { continue };
                        let dup = matches!(e, Entry::Existing { .. });
                        let state = match a.status {
                            AssignStatus::Completed => "completed",
                            AssignStatus::NeedsInput => "needs your answer",
                            AssignStatus::Failed => "failed",
                            AssignStatus::Cancelled => "stopped",
                            AssignStatus::Refused => "refused",
                            AssignStatus::Queued | AssignStatus::Running => "still running",
                        };
                        if matches!(a.status, AssignStatus::Completed | AssignStatus::NeedsInput) {
                            ok += 1;
                        }
                        let mut p = if a.room && a.status == AssignStatus::Completed { format!("## {name} replied in the room") } else { format!("## {name} ({id}) — {state}") };
                        if dup {
                            p.push_str(&format!("\nThis assignment was already given to {name} in this run: not redone. Its result:"));
                        }
                        if let Some(r) = &a.result {
                            p.push_str(&format!("\n{}", r.trim()));
                        }
                        if let Some(err) = &a.error {
                            p.push_str(&format!("\n{err}"));
                        }
                        if !a.images.is_empty() {
                            p.push_str("\nSaved images:");
                            for img in &a.images {
                                p.push_str(&format!("\n- {img}"));
                            }
                        }
                        if let Some(q) = a.question.as_ref().filter(|q| q.answer.is_none() && a.status == AssignStatus::NeedsInput) {
                            p.push_str(&format!(
                                "\nQuestion for you: {}\n{name}'s default: {}\nAnswer with assign(to: [\"{member}\"], answers: \"{id}\", brief: <your answer>), or let the default stand.",
                                prism_protocol::ask_text(&q.question, &q.items),
                                q.default
                            ));
                        }
                        parts.push(p);
                    }
                    Entry::Refused { member, message } => {
                        let name = sh.g.group.member(member).map(|m| m.name.clone()).unwrap_or_else(|| member.clone());
                        parts.push(format!("## {name} — not assigned\n{message}"));
                    }
                }
            }
            if let Some(p) = &sh.g.run.paused {
                parts.push(format!("The group run is paused: {} Stop assigning and tell the user.", p.message));
            }
            drop(sh);
            let changes = changes_by_call.remove(&idx).unwrap_or_default();
            if !changes.is_empty() {
                parts.push(format!("Files changed:\n{}", super::subagent::changes_summary_of(&changes)));
            }
            let content = parts.join("\n\n");
            let is_error = ok == 0;
            results[idx] = Some(self.finish_call(call, Ok(ToolOutput { content, is_error, changes, sandbox_denied: None, audit: None }), by_id.values().map(|o| o.duration_ms).max().unwrap_or(0)));
        }
        self.save();
        cancelled
    }

    /// The child for assignment `id` of `member`: a session (chat) or a drawing task (image).
    /// Returns the job, the session's length before it, and whether it writes.
    #[allow(clippy::too_many_arguments)]
    fn member_job(&self, ctx: &GroupCtx, key: usize, call_id: &str, member: &str, id: &str, requester: &str, room: Option<&RoomCue>, sees_pictures: bool) -> (ChildJob, usize, bool) {
        let requester_name = self.member_name(requester);
        let lines = if room.is_some() { self.room_lines() } else { vec![] };
        let (plan_rev, plan_text) = self.plan_store().map(|p| p.read()).unwrap_or((0, String::new()));
        let mut sh = ctx.lock();
        let def = sh.g.group.member(member).cloned().expect("admitted members exist");
        let a = runtime::find(&sh.g, id).cloned().expect("admitted");
        let read_only = runtime::read_only(&sh.g, id);
        let wrap = Wrap::Member { call_id: call_id.to_string(), member: def.id.clone() };
        let label = format!("{} · {}", def.name, a.brief.chars().take(40).collect::<String>());
        if def.kind == MemberKind::Image {
            // A picture handed over, else (in the room) one the person attached.
            let attached: Vec<String> = if room.is_some() { uploads::parse(&self.room_inputs.text).into_iter().filter(|u| u.is_image()).filter_map(|u| u.path).collect() } else { vec![] };
            let up = self.uploads_root();
            let reference = a.files.iter().chain(attached.iter()).map(|f| self.cwd.join(f)).find(|p| is_image(p) && p.canonicalize().is_ok_and(|c| uploads::allowed(&c, &self.cwd, up.as_deref())));
            let dir = def.output_dir.clone().filter(|d| !d.trim().is_empty() && !d.contains("..")).unwrap_or_else(|| grp::DEFAULT_IMAGE_DIR.into());
            let job = ImageJob {
                provider: def.provider.clone(),
                model: def.model.clone(),
                prompt: a.brief.clone(),
                reference,
                size: def.image_size.clone().unwrap_or_else(|| "1024*1024".into()),
                out_dir: self.cwd.join(&dir),
                stem: format!("{}-{}", a.id, prism_config::groups::slug(&a.brief.chars().take(32).collect::<String>())),
            };
            let services = self.services.clone();
            let cwd = self.cwd.clone();
            let fut = async move {
                services.generate_image(job).await.map_err(|e| format!("{e:#}")).map(|paths| {
                    paths.into_iter().map(|p| p.strip_prefix(&cwd).map(|r| r.to_path_buf()).unwrap_or(p).to_string_lossy().into_owned()).collect()
                })
            };
            return (ChildJob { key, wrap, label, work: ChildWork::Task(Box::pin(fut)) }, 0, false);
        }
        let session = sh.g.sessions.entry(def.id.clone()).or_insert_with(|| MemberSession { provider: def.provider.clone(), model: def.model.clone(), ..Default::default() });
        // A member whose model changed keeps its history on the new model.
        session.provider = def.provider.clone();
        session.model = def.model.clone();
        let before = session.messages.len();
        let mode = if read_only { AgentMode::Plan } else { AgentMode::Build };
        let mut rec = new_record(new_id(), &self.cwd, def.provider.clone(), def.model.clone(), self.rec.effort, mode, self.rec.approval_policy);
        rec.messages = session.messages.clone();
        rec.title = a.brief.chars().take(60).collect();
        let mut images = vec![];
        let envelope = match room {
            Some(cue) => {
                // The lines since this member last spoke (its session holds the rest).
                let since = lines.iter().rposition(|(who, _)| who == &def.name).map(|i| i + 1).filter(|_| before > 0).unwrap_or(0);
                let recent = grp::room_window(&lines[since..], 30, 8000);
                let mut env = grp::room_envelope(&sh.g.group, &def, &recent, cue, read_only, plan_rev, &plan_text);
                // The person's attachments, in full, the first time this round.
                let first = self.room_inputs.given.lock().unwrap_or_else(|e| e.into_inner()).insert(def.id.clone());
                if first {
                    let (sec, pics) = attached_section(&self.room_inputs, sees_pictures);
                    if let Some(i) = env.find("\n## Your turn") {
                        env.insert_str(i, &sec);
                    }
                    images = pics;
                }
                env
            }
            None => {
                let mut env = grp::envelope(&sh.g.group, &a, &requester_name, read_only, plan_rev, &plan_text);
                // Pictures among the files: given to a model that can see them.
                if sees_pictures {
                    let up = self.uploads_root();
                    images = a.files.iter().filter_map(|f| uploads::image_input(&self.cwd, up.as_deref(), f)).take(MAX_PICTURES).collect();
                    if !images.is_empty() {
                        if let Some(i) = env.find("\n## Rules") {
                            env.insert_str(i, "\nThe pictures among these files are attached to this message.\n");
                        }
                    }
                }
                env
            }
        };
        let instructions = grp::member_instructions(&sh.g.group, &def);
        drop(sh);
        let tools = if def.permission == MemberPermission::Advisor {
            // Advisors answer; they may read the files they are given.
            self.tools.filtered(Arc::new(|t: &dyn Tool| matches!(t.name(), "read_file" | "grep" | "list_dir")))
        } else {
            self.tools.clone()
        };
        let spec = ChildSpec {
            rec,
            tools,
            role: SubagentRole { agent: def.name.clone(), instructions },
            prompt: envelope,
            images,
            follow_up: Some(SUMMARY_PROMPT.into()),
            group: Some(GroupCtx { shared: ctx.shared.clone(), me: def.id.clone(), assignment: Some(id.to_string()), root: false, home: ctx.home.clone(), conversation: ctx.conversation.clone() }),
        };
        (ChildJob { key, wrap, label, work: ChildWork::Thread(Box::new(spec)) }, before, !read_only)
    }

    /// Record how an assignment ended: its status, the member's session and
    /// its steps (for the UI), and its usage in this conversation's totals.
    fn settle_assignment(&mut self, ctx: &GroupCtx, call_id: &str, id: &str, before: usize, out: ChildOutcome) -> Outcome {
        let member = ctx.lock().g.assignments.iter().find(|a| a.id == id).map(|a| a.member.clone()).unwrap_or_default();
        let mut outcome = Outcome { duration_ms: out.ms, ..Default::default() };
        if out.not_started {
            outcome.status = AssignStatus::Cancelled;
            outcome.error = Some("Not started: the group run stopped first.".into());
        } else if let Some(task) = out.task {
            match task {
                Ok(paths) if !paths.is_empty() => {
                    outcome.status = AssignStatus::Completed;
                    outcome.result = Some(format!("Drew {} image(s).", paths.len()));
                    outcome.images = paths;
                }
                Ok(_) => {
                    outcome.status = AssignStatus::Failed;
                    outcome.error = Some("The image model returned no images.".into());
                }
                Err(e) => {
                    outcome.status = AssignStatus::Failed;
                    outcome.error = Some(format!("Image generation failed: {e}"));
                }
            }
            // A drawing is one step of the run.
            let _ = runtime::record_step(&mut ctx.lock().g, 0.0, Utc::now());
        } else if let Some(rec) = out.rec {
            let report = super::subagent::final_report_since(&rec.messages);
            let reason = out.reason.unwrap_or(TurnEndReason::Error);
            let asked = ctx.lock().g.assignments.iter().find(|a| a.id == id).and_then(|a| a.question.clone()).filter(|q| q.answer.is_none());
            match reason {
                TurnEndReason::Completed => {
                    outcome.status = if asked.is_some() { AssignStatus::NeedsInput } else { AssignStatus::Completed };
                    outcome.result = Some(report.clone().unwrap_or_else(|| "(The member finished without a report.)".into()));
                }
                TurnEndReason::MaxSteps => {
                    outcome.status = AssignStatus::Failed;
                    outcome.error = Some("The member reached the step limit before it finished.".into());
                    outcome.result = report.clone();
                }
                TurnEndReason::Interrupted => {
                    outcome.status = AssignStatus::Cancelled;
                    let paused = ctx.lock().g.run.paused.clone();
                    outcome.error = Some(match paused {
                        Some(p) => format!("Stopped: {}", p.message),
                        None => "Stopped by the user.".into(),
                    });
                    outcome.result = report.clone();
                }
                TurnEndReason::Error => {
                    outcome.status = AssignStatus::Failed;
                    outcome.error = Some(format!("The member failed: {}", out.error.as_deref().unwrap_or("unknown error")));
                }
            }
            if !out.changes.is_empty() {
                let r = outcome.result.get_or_insert_with(String::new);
                r.push_str(&format!("\n\nFiles changed:\n{}", super::subagent::changes_summary_of(&out.changes)));
            }
            // Its tokens count toward this conversation.
            self.rec.total_usage.add(&rec.total_usage);
            if let Some(c) = out.cost {
                self.cost = Some(self.cost.unwrap_or(0.0) + c);
            }
            self.emit_token_usage();
            let steps: Vec<Message> = rec.messages.get(before..).map(|m| m.to_vec()).unwrap_or_default();
            {
                let mut sh = ctx.lock();
                let s = sh.g.sessions.entry(member.clone()).or_default();
                s.messages = rec.messages.clone();
                s.total_usage.add(&rec.total_usage);
                s.cost_usd += out.cost.unwrap_or(0.0);
            }
            let description = ctx.lock().g.assignments.iter().find(|a| a.id == id).map(|a| a.brief.chars().take(80).collect()).unwrap_or_default();
            self.rec.subagents.insert(
                format!("{call_id}/{member}"),
                SubagentRecord {
                    agent: member.clone(),
                    description,
                    provider: rec.provider,
                    model: rec.model,
                    mode: rec.mode,
                    messages: steps,
                    file_changes: rec.file_changes,
                    total_usage: rec.total_usage,
                    reason: Some(reason),
                    notices: rec.notices,
                },
            );
        } else {
            outcome.status = AssignStatus::Failed;
            outcome.error = Some("The member stopped before it could finish.".into());
        }
        let mut sh = ctx.lock();
        let pause = runtime::finish(&mut sh.g, id, outcome.clone());
        drop(sh);
        if pause {
            self.warn("The group paused: too many failed assignments in a row.");
        }
        outcome
    }
}

/// What the person sent with the message the room is answering now: its
/// text (attachment blocks with their saved paths) and pictures.
#[derive(Default)]
pub(crate) struct RoomInputs {
    pub text: String,
    pub images: Vec<prism_protocol::ImageInput>,
    /// Members that already got them this round.
    pub given: Mutex<std::collections::HashSet<String>>,
}

/// Most characters of attached documents put into one envelope.
const ATTACH_CHARS: usize = 200_000;
/// Most pictures given to a member with one turn.
const MAX_PICTURES: usize = 5;

/// The room envelope's section with the person's attachments: documents in
/// full (with where they are saved), pictures attached when the member's model
/// can see them, else named by path.
fn attached_section(inputs: &RoomInputs, sees_pictures: bool) -> (String, Vec<prism_protocol::ImageInput>) {
    let ups = uploads::parse(&inputs.text);
    if ups.is_empty() {
        return (String::new(), vec![]);
    }
    let mut s = String::from("\n## Files the person attached\n");
    let mut used = 0;
    for u in ups.iter().filter(|u| !u.is_image()) {
        let left = ATTACH_CHARS.saturating_sub(used);
        if u.raw.chars().count() <= left {
            s.push_str(&format!("{}\n\n", u.raw));
            used += u.raw.chars().count();
        } else {
            let cut: String = u.text.chars().take(left.saturating_sub(200)).collect();
            used = ATTACH_CHARS;
            let full = u.path.as_deref().map(|p| format!(" The whole text is in {p}.")).unwrap_or_default();
            s.push_str(&format!("<attachment name=\"{}\" type=\"{}\">\n{cut}\n</attachment>\n(Cut here.{full})\n\n", u.name, u.kind));
        }
    }
    let pics: Vec<&uploads::Upload> = ups.iter().filter(|u| u.is_image()).collect();
    let mut images = vec![];
    if !pics.is_empty() {
        for u in &pics {
            s.push_str(&format!("- Picture {}{}\n", u.name, u.path.as_deref().map(|p| format!(" (saved as {p})")).unwrap_or_default()));
        }
        if sees_pictures && !inputs.images.is_empty() {
            images = inputs.images.iter().take(MAX_PICTURES).cloned().collect();
            s.push_str("The pictures are attached to this message.\n");
        } else {
            s.push_str("Your model can't see pictures: say so if you need them described.\n");
        }
    }
    (s, images)
}

/// A message the person typed (not a compaction summary).
fn is_prompt(m: &Message) -> bool {
    m.role == Role::User && m.parts.iter().any(|p| matches!(p, Part::Text { .. })) && !crate::context::compact::is_summary(m) && !prism_protocol::is_wake_text(&m.text())
}

fn is_summary_ack(m: &Message) -> bool {
    m.role == Role::Assistant && m.text() == crate::context::compact::SUMMARY_ACK
}

trait MemberExt {
    fn is_none_or_ro(&self) -> bool;
}
impl MemberExt for Option<&prism_protocol::GroupMember> {
    fn is_none_or_ro(&self) -> bool {
        self.map(|m| m.read_only() && m.kind == MemberKind::Chat).unwrap_or(true)
    }
}

fn is_image(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif"))
}

/// Budgets, the writer slot and live status while members work.
struct GroupHooks {
    ctx: GroupCtx,
    ids: HashMap<usize, String>,
    writers: HashMap<usize, String>,
    /// A member session's cumulative cost so far (its `TokenUsage` events carry the total).
    last_cost: HashMap<usize, f64>,
    events: tokio::sync::mpsc::UnboundedSender<Event>,
    /// Keep working: members' spend counts toward the run.
    hub: Option<Arc<crate::persistent::Hub>>,
}

impl GroupHooks {
    fn update(&self) {
        let status = runtime::status(&self.ctx.lock().g);
        let _ = self.events.send(Event::GroupUpdate { status });
    }
}

impl ChildHooks for GroupHooks {
    fn can_start(&mut self, key: usize) -> bool {
        let Some(id) = self.writers.get(&key) else { return true };
        let sh = self.ctx.lock();
        runtime::writer_may_start(&sh.g, sh.writer.as_deref(), id)
    }

    fn started(&mut self, key: usize) {
        if let Some(id) = self.ids.get(&key) {
            let mut sh = self.ctx.lock();
            runtime::mark_running(&mut sh.g, id, Utc::now());
            if let Some(w) = self.writers.get(&key) {
                if sh.writer.is_none() {
                    sh.writer = Some(w.clone());
                }
            }
        }
        self.update();
    }

    fn on_event(&mut self, key: usize, ev: &Event) -> bool {
        let Event::TokenUsage { cost_usd, last: usage, .. } = ev else { return false };
        let total = cost_usd.unwrap_or(0.0);
        let last = self.last_cost.insert(key, total).unwrap_or(0.0);
        let delta = (total - last).max(0.0);
        if let Some(hub) = &self.hub {
            let now = hub.now();
            let working = {
                let mut sh = self.ctx.lock();
                match sh.g.persistent.as_mut().filter(|r| r.status == prism_protocol::RunStatus::Working) {
                    Some(r) => {
                        crate::persistent::record_spend(r, delta, usage.input_tokens + usage.output_tokens, now);
                        true
                    }
                    None => false,
                }
            };
            if working {
                hub.add_global(delta);
            }
        }
        let paused = runtime::record_step(&mut self.ctx.lock().g, delta, Utc::now());
        self.update();
        paused
    }

    fn tick(&mut self) -> bool {
        let mut sh = self.ctx.lock();
        let was = sh.g.run.paused.is_some();
        let now = runtime::check_budgets(&mut sh.g, Utc::now());
        drop(sh);
        if now && !was {
            self.update();
            return true;
        }
        false
    }

    fn finished(&mut self, key: usize) {
        if let Some(w) = self.writers.get(&key) {
            let mut sh = self.ctx.lock();
            if sh.writer.as_deref() == Some(w.as_str()) {
                sh.writer = None;
            }
        }
    }
}

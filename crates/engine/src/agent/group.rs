//! The thread side of groups (see `crate::group`): the lead's `assign` calls
//! run members as child sessions through [`Thread::run_children`] (the
//! subagent machinery), image members draw through
//! [`super::Services::generate_image`], `ask` questions reach the person (or
//! the requester), `group_plan` reads and writes the shared plan. The group's
//! state lives in one [`GroupShared`] that the lead and every member session
//! of the conversation share; the lead's record keeps it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use prism_protocol::{
    AgentMode, AskCategory, AssignStatus, Event, FileChange, GroupQuestion, GroupThread, MemberKind, MemberPermission,
    MemberSession, Message, Part, Role, SubagentRecord, ToolSpec, TurnEndReason,
};
use serde_json::{json, Value};

use super::subagent::{ChildHooks, ChildJob, ChildOutcome, ChildSpec, ChildWork, SubagentRole, Wrap};
use super::turn::Call;
use super::{new_id, new_record, user_message, Cancelled, Thread};
use crate::group::plan::{PlanError, PlanStore};
use crate::group::runtime::{self, Admit, AssignRequest, Outcome, USER};
use crate::group::{self as grp, ImageJob};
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
    fn lock(&self) -> std::sync::MutexGuard<'_, GroupShared> {
        self.shared.lock().unwrap_or_else(|e| e.into_inner())
    }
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

    pub(super) fn is_group_root(&self) -> bool {
        self.group.as_ref().is_some_and(|g| g.root)
    }

    /// Copy the shared group state into the record (the lead saves it).
    pub(super) fn sync_group(&mut self) {
        if let Some(ctx) = self.group.as_ref().filter(|g| g.root) {
            let g = ctx.lock().g.clone();
            self.rec.group = Some(Box::new(g));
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
        {
            let mut sh = ctx.lock();
            if let Some(home) = &ctx.home {
                if let Some(def) = prism_config::groups::find_group_in(home, &sh.g.group.id) {
                    sh.g.group = def;
                }
            }
            runtime::start_run(&mut sh.g, Utc::now());
            sh.writer = None;
        }
        self.emit_group_update();
    }

    /// `@Designer …` at the start of a message: (member id, the rest).
    pub(super) fn group_mention(&self, text: &str) -> Option<(String, String)> {
        let ctx = self.group.as_ref()?;
        let sh = ctx.lock();
        grp::mention(&sh.g.group, text).map(|(m, rest)| (m, rest.to_string()))
    }

    /// One model request of the lead: counts toward the run's budgets.
    pub(super) fn group_step(&mut self, cost_before: f64) {
        let Some(ctx) = self.group.clone().filter(|g| g.root) else { return };
        let delta = self.cost.unwrap_or(0.0) - cost_before;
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
        let (question, category, default) = match grp::parse_ask(&call.args) {
            Ok(q) => q,
            Err(e) => return Ok(ToolOutput::err(e)),
        };
        let ctx = self.group.clone().expect("group tool outside a group");
        // `other` goes to whoever assigned the work; the lead reports to the person.
        if category == AskCategory::Other && !ctx.root {
            let requester = {
                let mut sh = ctx.lock();
                let a = ctx.assignment.as_deref().and_then(|id| sh.g.assignments.iter_mut().find(|a| a.id == id));
                match a {
                    Some(a) => {
                        a.question = Some(GroupQuestion { question, category, default: default.clone(), from: ctx.me.clone(), answer: None });
                        a.requester.clone()
                    }
                    None => String::new(),
                }
            };
            let who = self.member_name(&requester);
            self.emit_group_update();
            return Ok(ToolOutput::ok(format!(
                "Your question goes to {who} with your report; they will answer in a follow-up assignment. Stop here: end your turn now with a short report that ends with the question and your default ({default})."
            )));
        }
        let request_id = new_id();
        self.emit(Event::Question { request_id: request_id.clone(), call_id: call.id.clone(), from: ctx.me.clone(), question, category, default: default.clone() });
        let answer = self.wait_answer(&request_id).await?;
        Ok(ToolOutput::ok(match answer {
            Some(a) if !a.trim().is_empty() => format!("The user answered: {}", a.trim()),
            _ => format!("The user chose your default: {default}"),
        }))
    }

    /// Wait for the answer to question `request_id`, handling other ops meanwhile.
    async fn wait_answer(&mut self, request_id: &str) -> Result<Option<String>, Cancelled> {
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

    /// The person addressed a member (`@Designer …`): a direct assignment,
    /// shown as a hand-off, without the lead's model.
    pub(super) async fn run_direct(&mut self, member: String, brief: String, text: String) {
        self.turn_index += 1;
        self.cancel = tokio_util::sync::CancellationToken::new();
        self.in_turn = true;
        let turn_id = new_id();
        self.emit(Event::TurnStarted { turn_id: turn_id.clone() });
        if self.rec.title.is_empty() {
            self.rec.title = crate::context::title_from_message(&text);
            self.emit(Event::TitleChanged { title: self.rec.title.clone() });
        }
        self.rec.messages.push(user_message(text, vec![]));
        let call = Call { id: format!("direct_{}", &new_id()[..8]), name: grp::ASSIGN_TOOL.into(), args: json!({ "to": [member], "brief": brief }), invalid: None };
        self.rec.messages.push(Message { role: Role::Assistant, parts: vec![Part::ToolCall { id: call.id.clone(), name: call.name.clone(), arguments: call.args.clone() }] });
        self.save();
        let calls = vec![call];
        let mut results = vec![None];
        let cancelled = self.run_assigns(&calls, vec![0], &mut results, Some(USER.to_string())).await;
        let part = results.pop().flatten().unwrap_or_else(|| Part::ToolResult { call_id: calls[0].id.clone(), content: super::turn::CANCELLED_RESULT.into(), is_error: true });
        self.rec.messages.push(Message { role: Role::Tool, parts: vec![part] });
        self.in_turn = false;
        self.approvals.clear();
        self.answers.clear();
        self.drain_tool_events();
        let reason = if cancelled { TurnEndReason::Interrupted } else { TurnEndReason::Completed };
        self.emit(Event::TurnComplete { turn_id, reason });
        self.save();
    }

    /// Run the `assign` calls `batch` (indices into `calls`): check every
    /// target with the guards, run the admitted ones together (one writer at
    /// a time) and give each call its members' reports. `requester`: who
    /// asks (default: this thread's member). Returns true if interrupted.
    pub(super) async fn run_assigns(&mut self, calls: &[Call], batch: Vec<usize>, results: &mut [Option<Part>], requester: Option<String>) -> bool {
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

        // Children: one per admitted target.
        let mut jobs = vec![];
        let mut keys: HashMap<usize, (usize, String, usize)> = HashMap::new(); // key → (call idx, assignment id, session length before)
        let mut writer_keys: HashMap<usize, String> = HashMap::new();
        let mut key = 0usize;
        for (idx, entries) in &per_call {
            for e in entries {
                let Entry::Run { member, id } = e else { continue };
                let (job, before, writer) = self.member_job(&ctx, key, &calls[*idx].id, member, id, &requester);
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
                        let mut p = format!("## {name} ({id}) — {state}");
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
                                q.question, q.default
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
            results[idx] = Some(self.finish_call(call, Ok(ToolOutput { content, is_error, changes, sandbox_denied: None }), by_id.values().map(|o| o.duration_ms).max().unwrap_or(0)));
        }
        self.save();
        cancelled
    }

    /// The child for assignment `id` of `member`: a session (chat) or a drawing task (image).
    /// Returns the job, the session's length before it, and whether it writes.
    fn member_job(&self, ctx: &GroupCtx, key: usize, call_id: &str, member: &str, id: &str, requester: &str) -> (ChildJob, usize, bool) {
        let requester_name = self.member_name(requester);
        let (plan_rev, plan_text) = self.plan_store().map(|p| p.read()).unwrap_or((0, String::new()));
        let mut sh = ctx.lock();
        let def = sh.g.group.member(member).cloned().expect("admitted members exist");
        let a = runtime::find(&sh.g, id).cloned().expect("admitted");
        let read_only = runtime::read_only(&sh.g, id);
        let wrap = Wrap::Member { call_id: call_id.to_string(), member: def.id.clone() };
        let label = format!("{} · {}", def.name, a.brief.chars().take(40).collect::<String>());
        if def.kind == MemberKind::Image {
            let reference = a.files.iter().map(|f| self.cwd.join(f)).find(|p| is_image(p) && inside(&self.cwd, p));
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
        let envelope = grp::envelope(&sh.g.group, &a, &requester_name, read_only, plan_rev, &plan_text);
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

fn inside(root: &Path, p: &Path) -> bool {
    match (p.canonicalize(), root.canonicalize()) {
        (Ok(p), Ok(r)) => p.starts_with(r) && p.is_file(),
        _ => false,
    }
}

/// Budgets, the writer slot and live status while members work.
struct GroupHooks {
    ctx: GroupCtx,
    ids: HashMap<usize, String>,
    writers: HashMap<usize, String>,
    /// A member session's cumulative cost so far (its `TokenUsage` events carry the total).
    last_cost: HashMap<usize, f64>,
    events: tokio::sync::mpsc::UnboundedSender<Event>,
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
        let Event::TokenUsage { cost_usd, .. } = ev else { return false };
        let total = cost_usd.unwrap_or(0.0);
        let last = self.last_cost.insert(key, total).unwrap_or(0.0);
        let paused = runtime::record_step(&mut self.ctx.lock().g, (total - last).max(0.0), Utc::now());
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

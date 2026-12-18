//! Groups: several AI members (different providers, chat or image models)
//! working together in one conversation. The definition is stored in
//! `$PRISM_HOME/groups.json` (see `prism_config::groups`); a conversation bound
//! to a group keeps a snapshot of it plus the group's run state in
//! [`crate::ThreadRecord::group`].

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::message::{Message, Usage};
use crate::ops::ApprovalPolicy;

/// What a member is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MemberKind {
    /// A chat model running Prism's agent loop.
    #[default]
    Chat,
    /// An image model: an assignment is a drawing request.
    Image,
}

/// What a member may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MemberPermission {
    /// May change files and run commands (subject to approvals).
    #[default]
    Writer,
    /// Read-only: reads files, never changes anything.
    Reviewer,
    /// Only answers (reads the files it is given).
    Advisor,
}

/// Who answers a message in the group's room that names nobody (`@Name` and
/// `@everyone` always win).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ReplyMode {
    /// A quick routing call picks who should answer (the lead when unsure).
    #[default]
    Auto,
    /// The lead answers and hands work out.
    Lead,
    /// Every chat member answers, one after another.
    Everyone,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupMember {
    /// Stable id (a slug of the name); used by `assign` and `@mentions`.
    pub id: String,
    /// Display name ("Designer").
    pub name: String,
    /// Position in the person's own words ("Front-end engineer").
    #[serde(default)]
    pub title: String,
    /// Avatar colour: one of the palette names (`blue`, `rose` …); empty picks
    /// one from the id.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    /// What it should know about its work and how it should do it, in the
    /// person's words; added to its system prompt.
    #[serde(default)]
    pub persona: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub kind: MemberKind,
    #[serde(default)]
    pub permission: MemberPermission,
    /// May hand work on to other members (depth limits still apply).
    #[serde(default)]
    pub can_assign: bool,
    /// Image members: folder (relative to the work folder) for new images.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_dir: Option<String>,
    /// Image members: size such as `1024*1024`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_size: Option<String>,
}

impl GroupMember {
    /// Runs without changing anything (reviewer, advisor).
    pub fn read_only(&self) -> bool {
        self.permission != MemberPermission::Writer
    }
}

/// Limits of one group run (one message from the person and everything it sets off).
/// The person sets only the cost; the others are wide safety caps, so a run
/// takes as many hand-offs, steps and minutes as its work needs.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct GroupBudgets {
    pub max_assignments: u32,
    /// Model requests of the lead and every member together.
    pub max_steps: u32,
    pub max_cost_usd: f64,
    pub max_minutes: u32,
}

impl GroupBudgets {
    pub const AUTO_ASSIGNMENTS: u32 = 500;
    pub const AUTO_STEPS: u32 = 5000;
    pub const AUTO_MINUTES: u32 = 24 * 60;
}

impl Default for GroupBudgets {
    fn default() -> Self {
        Self { max_assignments: Self::AUTO_ASSIGNMENTS, max_steps: Self::AUTO_STEPS, max_cost_usd: 5.0, max_minutes: Self::AUTO_MINUTES }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Group {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub members: Vec<GroupMember>,
    /// Id of the member that receives the person's messages.
    pub lead: String,
    /// Approval level of the group's conversations (members never get more).
    #[serde(default)]
    pub approval_policy: ApprovalPolicy,
    #[serde(default)]
    pub budgets: GroupBudgets,
    /// Who answers a message that names nobody.
    #[serde(default)]
    pub reply: ReplyMode,
    /// Work folder of its conversations: a path, "" for a scratch folder, or
    /// none for the folder the app has open when the conversation starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// Keep working: always on, and the limits a new run starts with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent: Option<crate::persistent::PersistentDefaults>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

impl Group {
    pub fn member(&self, id_or_name: &str) -> Option<&GroupMember> {
        let k = id_or_name.trim().trim_start_matches('@');
        self.members
            .iter()
            .find(|m| m.id == k)
            .or_else(|| self.members.iter().find(|m| m.id.eq_ignore_ascii_case(k) || m.name.eq_ignore_ascii_case(k)))
    }
    pub fn lead_member(&self) -> Option<&GroupMember> {
        self.member(&self.lead)
    }
}

/// `assign` mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AssignMode {
    /// Produce something.
    #[default]
    Work,
    /// Only give an opinion; change nothing.
    Consult,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AssignStatus {
    #[default]
    Queued,
    Running,
    Completed,
    /// The member asked its requester a question (see `question`).
    NeedsInput,
    Failed,
    Cancelled,
    /// Never ran: a guard said no (`error` says why).
    Refused,
}

impl AssignStatus {
    pub fn settled(self) -> bool {
        !matches!(self, AssignStatus::Queued | AssignStatus::Running)
    }
}

/// `ask` categories. The first five always go to the person.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AskCategory {
    Secret,
    Spend,
    Publish,
    Destructive,
    Taste,
    Other,
}

impl AskCategory {
    pub fn for_human(self) -> bool {
        self != AskCategory::Other
    }
}

/// A question asked with the `ask` tool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupQuestion {
    pub question: String,
    pub category: AskCategory,
    pub default: String,
    /// Member id of who asked.
    pub from: String,
    /// The answer once given (None while open).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

/// One hand-off.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Assignment {
    /// `a1`, `a2` … (unique in the conversation).
    pub id: String,
    /// The `assign` call that created it.
    pub call_id: String,
    /// Member id.
    pub member: String,
    /// Member id of who asked, or `user` (an @mention).
    pub requester: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// 2 = assigned by the lead, 3 = by a member working for the lead.
    pub depth: u8,
    /// The run it belongs to.
    pub run: u32,
    pub brief: String,
    #[serde(default)]
    pub done_when: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
    #[serde(default)]
    pub mode: AssignMode,
    #[serde(default)]
    pub rework: bool,
    /// A turn in the room (the member answers the conversation), not a hand-off.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub room: bool,
    #[serde(default)]
    pub status: AssignStatus,
    /// The member's report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    /// Image members: saved image paths (relative to the work folder).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<GroupQuestion>,
    /// RFC 3339.
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub duration_ms: u64,
}

/// Counters of the current run (reset by each message from the person).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct GroupRun {
    pub index: u32,
    /// RFC 3339.
    pub started_at: String,
    pub assignments: u32,
    pub steps: u32,
    pub cost_usd: f64,
    pub failures_in_row: u32,
    /// Why the run stopped (a budget, a loop); None while it may go on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<GroupPause>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupPause {
    /// `assignments` | `steps` | `cost` | `time` | `repeated` | `failures`
    pub reason: String,
    pub message: String,
}

/// A member's persistent session in this conversation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct MemberSession {
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub total_usage: Usage,
    #[serde(default)]
    pub cost_usd: f64,
}

/// A conversation's group: the definition it runs with and its state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupThread {
    pub group: Group,
    #[serde(default)]
    pub sessions: BTreeMap<String, MemberSession>,
    #[serde(default)]
    pub assignments: Vec<Assignment>,
    #[serde(default)]
    pub run: GroupRun,
    /// Revision of the shared plan (0 = none yet).
    #[serde(default)]
    pub plan_revision: u64,
    /// The room's history from before a compaction: the messages the summary
    /// replaced, kept so the room can still show them (never sent to a model).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub earlier: Vec<Message>,
    /// When the person said each of their messages (RFC3339), in order across
    /// `earlier` and the history (compaction summaries don't count).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub said_at: Vec<String>,
    /// Keep working: the current (or last) run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent: Option<crate::persistent::PersistentRun>,
    /// Earlier runs, newest last (at most 20).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub past_runs: Vec<crate::persistent::RunSummary>,
}

impl GroupThread {
    pub fn new(group: Group) -> Self {
        Self { group, sessions: BTreeMap::new(), assignments: vec![], run: GroupRun::default(), plan_revision: 0, earlier: vec![], said_at: vec![], persistent: None, past_runs: vec![] }
    }
}

/// What a member is doing now (inspector).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemberStatus {
    pub id: String,
    /// `idle` | `queued` | `working` | `waiting` | `done` | `failed`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignment: Option<String>,
}

/// Snapshot sent with `Event::GroupUpdate`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupStatus {
    pub group: Group,
    pub members: Vec<MemberStatus>,
    pub run: GroupRun,
    /// Assignments of the current run.
    pub assignments: Vec<Assignment>,
    pub plan_revision: u64,
}

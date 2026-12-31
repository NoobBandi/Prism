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
    /// The group's own picture, small, as a `data:` URL; empty: its members'
    /// faces. Only in groups.json: a conversation's copy goes without it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub icon: String,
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
    /// The question; with `items`, a short lead-in (may be empty).
    pub question: String,
    pub category: AskCategory,
    pub default: String,
    /// Member id of who asked.
    pub from: String,
    /// The answer once given (None while open).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    /// The decisions to pick from (a structured question); empty: plain text.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<AskItem>,
}

// ── Structured questions ────────────────────────────────────────────────────

/// One choice of a structured question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

/// One decision of a structured question (`ask` with `items`): a short
/// header chip, the question, 2–5 options (the recommended one first) and
/// the labels taken by default. The person may always write their own
/// answer instead ("Other…").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskItem {
    /// A chip of at most [`AskItem::HEADER_MAX`] characters ("技術棧", "Folder").
    pub header: String,
    pub question: String,
    pub options: Vec<AskOption>,
    /// Several options may be picked (checkboxes).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub multi: bool,
    /// The labels taken when the person keeps the defaults (one unless `multi`).
    #[serde(default)]
    pub default: Vec<String>,
}

/// The person's pick for one item of a structured question (by position).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct AskPick {
    /// The chosen option labels (one unless the item is `multi`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    /// Their own words ("Other…"): instead of an option, or besides them when `multi`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other: Option<String>,
}

/// The person's reply to a question (`Op::Answer`): `text` alone for a plain
/// question (None: the default); for a structured one, `picks` (one per item;
/// none: every item's default) with `text` as a note.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AskReply {
    pub text: Option<String>,
    pub picks: Vec<AskPick>,
}

impl AskReply {
    pub fn text(text: Option<String>) -> Self {
        AskReply { text, picks: vec![] }
    }

    /// The trimmed text, if any.
    pub fn note(&self) -> Option<&str> {
        self.text.as_deref().map(str::trim).filter(|t| !t.is_empty())
    }
}

impl AskItem {
    /// Longest header (characters).
    pub const HEADER_MAX: usize = 12;
    /// Items in one question.
    pub const MAX_ITEMS: usize = 5;
    /// Options of one item.
    pub const MIN_OPTIONS: usize = 2;
    pub const MAX_OPTIONS: usize = 5;

    /// The option label `s` names (trimmed, any case).
    pub fn option(&self, s: &str) -> Option<&str> {
        let s = s.trim();
        self.options.iter().map(|o| o.label.as_str()).find(|l| l.eq_ignore_ascii_case(s) || l.trim() == s)
    }

    /// What a pick (None: the defaults) amounts to: the chosen labels in the
    /// options' order, the person's own words, and whether it is the default.
    /// A label that names no option counts as their own words; a
    /// single-choice item with nothing picked keeps its default.
    pub fn resolve(&self, pick: Option<&AskPick>) -> (Vec<String>, Option<String>, bool) {
        let Some(p) = pick else { return (self.default.clone(), None, true) };
        let mut words: Vec<String> = vec![];
        let mut chosen: Vec<&str> = vec![];
        for l in &p.labels {
            match self.option(l) {
                Some(o) if !chosen.contains(&o) => chosen.push(o),
                Some(_) => {}
                None if !l.trim().is_empty() => words.push(l.trim().to_string()),
                None => {}
            }
        }
        if let Some(o) = p.other.as_deref().map(str::trim).filter(|o| !o.is_empty()) {
            words.push(o.to_string());
        }
        let other = Some(words.join(" / ")).filter(|w| !w.is_empty());
        let mut labels: Vec<String> = self.options.iter().map(|o| o.label.clone()).filter(|l| chosen.contains(&l.as_str())).collect();
        if !self.multi {
            if other.is_some() {
                return (vec![], other, false);
            }
            if labels.is_empty() {
                return (self.default.clone(), None, true);
            }
            labels.truncate(1);
        }
        let is_default = other.is_none() && labels.len() == self.default.len() && labels.iter().all(|l| self.default.contains(l));
        (labels, other, is_default)
    }
}

const CIRCLED: [&str; 10] = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];

fn circled(i: usize) -> &'static str {
    CIRCLED.get(i).copied().unwrap_or("•")
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| matches!(c as u32, 0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF))
}

/// The little words of an answer, in the question's language.
struct AnswerWords {
    sep: &'static str,
    default: &'static str,
    other: &'static str,
    none: &'static str,
    join: &'static str,
    note: &'static str,
}

fn answer_words(items: &[AskItem]) -> AnswerWords {
    if items.iter().any(|i| has_cjk(&i.header) || has_cjk(&i.question)) {
        AnswerWords { sep: "：", default: "（預設）", other: "（自填）", none: "（都不選）", join: "、", note: "備註：" }
    } else {
        AnswerWords { sep: ": ", default: " (default)", other: " (own words)", none: "(none)", join: ", ", note: "Note: " }
    }
}

/// The person's answer to a structured question, one line per item —
/// "① 技術棧：Astro 5（預設）", "② 資料夾：~/lumen（自填）" — then their
/// note. `picks[i]` answers `items[i]`; a missing pick is that item's default.
pub fn ask_answer(items: &[AskItem], picks: &[AskPick], note: Option<&str>) -> String {
    let w = answer_words(items);
    let mut lines: Vec<String> = items
        .iter()
        .enumerate()
        .map(|(i, it)| {
            let (labels, other, is_default) = it.resolve(picks.get(i));
            let mut parts = labels;
            if let Some(o) = other {
                parts.push(format!("{o}{}", w.other));
            }
            let what = if parts.is_empty() { w.none.to_string() } else { parts.join(w.join) };
            format!("{} {}{}{what}{}", circled(i), it.header, w.sep, if is_default { w.default } else { "" })
        })
        .collect();
    if let Some(n) = note.map(str::trim).filter(|n| !n.is_empty()) {
        lines.push(format!("{}{n}", w.note));
    }
    lines.join("\n")
}

/// The defaults of a structured question on one line ("Astro 5 · 繁中＋英文").
pub fn ask_defaults(items: &[AskItem]) -> String {
    let w = answer_words(items);
    items.iter().map(|i| if i.default.is_empty() { w.none.to_string() } else { i.default.join(w.join) }).collect::<Vec<_>>().join(" · ")
}

/// A structured question in one line ("技術棧 · 資料夾 · 語言"), for lists.
pub fn ask_summary(question: &str, items: &[AskItem]) -> String {
    let q = question.split_whitespace().collect::<Vec<_>>().join(" ");
    if !q.is_empty() || items.is_empty() {
        return q;
    }
    items.iter().map(|i| i.header.as_str()).collect::<Vec<_>>().join(" · ")
}

/// A structured question as plain text for a model that answers it
/// ("① 技術棧 — 用哪個框架？ Astro 5 (default) | Next.js").
pub fn ask_text(question: &str, items: &[AskItem]) -> String {
    let mut out: Vec<String> = vec![];
    if !question.trim().is_empty() {
        out.push(question.trim().to_string());
    }
    for (i, it) in items.iter().enumerate() {
        let opts: Vec<String> = it
            .options
            .iter()
            .map(|o| {
                let mut s = o.label.clone();
                if it.default.contains(&o.label) {
                    s.push_str(" (default)");
                }
                if !o.description.is_empty() {
                    s.push_str(&format!(" — {}", o.description));
                }
                s
            })
            .collect();
        out.push(format!("{} {} — {}{} {}", circled(i), it.header, it.question, if it.multi { " (pick any)" } else { "" }, opts.join(" | ")));
    }
    out.join("\n")
}

/// Where the work a member does in its own copy of the folder stands (members
/// that write work at the same time, each in a copy).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MergeState {
    /// At work in its own copy.
    Copy,
    /// It changed the same places as someone else: doing those again on the latest version.
    Redo,
    /// In the work folder.
    Merged,
    /// Not in the work folder: its changes are kept as a patch.
    Kept,
    /// Written by a newer Prism.
    #[serde(other)]
    Other,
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
    /// Image members: reference pictures used and given, when not all were
    /// (the model takes fewer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refs_used: Option<[u32; 2]>,
    /// Work done in the member's own copy of the folder: where that stands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge: Option<MergeState>,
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
    pub fn new(mut group: Group) -> Self {
        group.icon.clear();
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

#[cfg(test)]
mod tests {
    use super::*;

    fn item(multi: bool, default: &[&str]) -> AskItem {
        AskItem {
            header: "Look".into(),
            question: "Which?".into(),
            options: ["Calm", "Dark", "Loud"].iter().map(|l| AskOption { label: l.to_string(), description: String::new() }).collect(),
            multi,
            default: default.iter().map(|s| s.to_string()).collect(),
        }
    }
    fn pick(labels: &[&str], other: Option<&str>) -> AskPick {
        AskPick { labels: labels.iter().map(|s| s.to_string()).collect(), other: other.map(str::to_string) }
    }

    #[test]
    fn a_single_choice_is_one_thing() {
        let it = item(false, &["Calm"]);
        assert_eq!(it.resolve(None), (vec!["Calm".into()], None, true));
        assert_eq!(it.resolve(Some(&pick(&[], Some("  ")))), (vec!["Calm".into()], None, true));
        assert_eq!(it.resolve(Some(&pick(&[" dark "], None))), (vec!["Dark".into()], None, false));
        assert_eq!(it.resolve(Some(&pick(&["Loud", "Dark"], None))).0, ["Dark"]);
        // Their own words stand instead of an option.
        assert_eq!(it.resolve(Some(&pick(&["Dark"], Some("Neon")))), (vec![], Some("Neon".into()), false));
    }

    #[test]
    fn several_choices_keep_the_order_of_the_options() {
        let it = item(true, &["Calm", "Dark"]);
        assert_eq!(it.resolve(Some(&pick(&["Dark", "Calm", "dark"], None))), (vec!["Calm".into(), "Dark".into()], None, true));
        assert_eq!(it.resolve(Some(&pick(&["Loud", "Neon"], Some("Soft")))), (vec!["Loud".into()], Some("Neon / Soft".into()), false));
        assert_eq!(it.resolve(Some(&pick(&[], None))), (vec![], None, false));
    }

    #[test]
    fn a_question_in_one_line() {
        assert_eq!(ask_summary(" Which\n one? ", &[]), "Which one?");
        assert_eq!(ask_summary("", &[item(false, &["Calm"]), item(true, &[])]), "Look · Look");
        assert_eq!(ask_defaults(&[item(true, &["Calm", "Dark"]), item(true, &[])]), "Calm, Dark · (none)");
    }
}

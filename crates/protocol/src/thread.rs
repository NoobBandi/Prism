//! Persisted thread (conversation) records, as shown in the UI sidebar/history.

use serde::{Deserialize, Serialize};

use crate::errors::ProviderErrorInfo;
use crate::events::{CheckpointInfo, FileChange, PlanItem, TurnEndReason};
use crate::message::{Effort, Message, Usage};
use crate::ops::{AgentMode, ApprovalPolicy};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadSummary {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub provider: String,
    pub model: String,
    /// RFC3339
    pub created_at: String,
    /// RFC3339
    pub updated_at: String,
    pub message_count: usize,
    /// The group's name, for a group conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// The group's id, for a group conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    /// SSH hosts attached to the conversation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ssh_hosts: Vec<String>,
    /// Keep working: where the conversation's run stands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent: Option<crate::persistent::RunStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadRecord {
    pub id: String,
    pub title: String,
    /// Who named it. None: the title is the first message's first line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_by: Option<TitleBy>,
    pub cwd: String,
    pub provider: String,
    pub model: String,
    pub effort: Effort,
    pub mode: AgentMode,
    pub approval_policy: ApprovalPolicy,
    pub created_at: String,
    pub updated_at: String,
    /// Full model-visible history (after any compaction, the summary appears as a message).
    pub messages: Vec<Message>,
    /// What the summary at the start of `messages` replaced, as it was, up to
    /// and including the latest prompt in it: that prompt can still be taken
    /// back, edited or answered again. Never part of a model request.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub folded: Vec<Message>,
    #[serde(default)]
    pub plan: Vec<PlanItem>,
    #[serde(default)]
    pub checkpoints: Vec<CheckpointInfo>,
    #[serde(default)]
    pub total_usage: Usage,
    #[serde(default)]
    pub context_tokens: u64,
    /// What `context_tokens` is made of, as last measured (for the UI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_breakdown: Option<Vec<crate::ContextPart>>,
    /// Files written by each tool call (by call id), for the UI's line counts.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub file_changes: std::collections::BTreeMap<String, Vec<FileChange>>,
    /// Subagents this conversation started, by the `spawn_agent` call id.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub subagents: std::collections::BTreeMap<String, SubagentRecord>,
    /// Notices shown in the conversation (a provider error that ended a turn),
    /// each at its place among `messages`. They are for the UI only: never
    /// part of a model request or a compaction summary.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<ThreadNotice>,
    /// Set when the conversation belongs to a group: the group it runs with,
    /// its members' sessions, the assignments and the current run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<Box<crate::group::GroupThread>>,
    /// The repo map made when the conversation started. Sent with the first
    /// user message of every request (not stored in `messages`, not shown),
    /// and never changed afterwards so the prompt cache stays valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_map: Option<String>,
    /// SSH hosts attached to the conversation (ids from `[ssh_hosts]`): the
    /// agent gets the `ssh_*` tools for them. A host deleted since stays
    /// listed, without tools.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ssh_hosts: Vec<String>,
    /// Keep working in a chat (one agent): the current (or last) run. A
    /// group's run lives in `group.persistent`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent: Option<crate::persistent::PersistentRun>,
    /// A chat's earlier runs, newest last (at most 20).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub past_runs: Vec<crate::persistent::RunSummary>,
    /// Answers kept when a prompt was answered again (「重新生成」), one
    /// entry per prompt that has more than one. Never part of a model request.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub replies: Vec<ReplyVersions>,
    /// The first checkpoint taken in the latest turn: restoring it undoes
    /// that turn's file changes (offered before answering it again).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_checkpoint: Option<String>,
    /// The extra system prompt picked for this conversation (None: the
    /// model's own, see [`crate::ExtraPrompt`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_prompt: Option<crate::ExtraPrompt>,
}

/// Who gave a conversation its title. A person's is never replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TitleBy {
    Model,
    User,
}

/// The answers of one prompt: the one in `messages` and the others kept.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplyVersions {
    /// Index in `messages` of the prompt they answer.
    pub at: usize,
    /// The answer in `messages` now.
    pub current: ReplyMeta,
    /// The other answers, by `n`.
    #[serde(default)]
    pub others: Vec<ReplyVersion>,
}

impl ReplyVersions {
    /// How many answers there are (the current one included).
    pub fn count(&self) -> usize {
        self.others.len() + 1
    }
}

/// Which answer this is and how it was made.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplyMeta {
    /// Order of the answers: 1 is the first one; a new one gets the highest.
    pub n: u32,
    /// The adjustment it was made with (None: the first answer or a plain regenerate).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjust: Option<crate::ops::Adjust>,
    /// RFC3339 ('' for the first answer, which is older than the versions).
    #[serde(default)]
    pub created_at: String,
}

/// An answer that is not in the conversation now: its messages and what
/// belonged to them, as they were.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplyVersion {
    #[serde(flatten)]
    pub meta: ReplyMeta,
    /// The answer's messages (assistant and tool), in order.
    pub messages: Vec<Message>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub file_changes: std::collections::BTreeMap<String, Vec<FileChange>>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub subagents: std::collections::BTreeMap<String, SubagentRecord>,
    /// Its notices, `at` counted from its first message.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<ThreadNotice>,
    /// Its turn's first checkpoint (see `ThreadRecord::turn_checkpoint`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<String>,
}

/// Most answers kept per prompt (the oldest go first).
pub const MAX_REPLY_VERSIONS: usize = 10;

impl ThreadRecord {
    /// Take the answer to the prompt at `at` (the messages after it) out of
    /// the conversation, with its line counts, subagents, notices and its
    /// turn's checkpoint. `at` must be the latest prompt.
    fn take_answer(&mut self, at: usize) -> ReplyVersion {
        let messages = if at < self.messages.len() { self.messages.split_off(at + 1) } else { Vec::new() };
        let ids: std::collections::BTreeSet<&str> = messages.iter().flat_map(|m| m.tool_calls().map(|(id, _, _)| id)).collect();
        // Subagents are kept by call id; a group's members as "<call id>/<member>".
        let mine = |k: &String| ids.contains(k.split('/').next().unwrap_or(k));
        let (file_changes, keep): (std::collections::BTreeMap<_, _>, _) = std::mem::take(&mut self.file_changes).into_iter().partition(|(k, _)| mine(k));
        self.file_changes = keep;
        let (subagents, keep): (std::collections::BTreeMap<_, _>, _) = std::mem::take(&mut self.subagents).into_iter().partition(|(k, _)| mine(k));
        self.subagents = keep;
        let base = at + 1;
        let (mut notices, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut self.notices).into_iter().partition(|n| n.at >= base);
        self.notices = keep;
        for n in &mut notices {
            n.at -= base;
        }
        ReplyVersion {
            meta: ReplyMeta { n: 0, adjust: None, created_at: String::new() },
            messages,
            file_changes,
            subagents,
            notices,
            checkpoint: self.turn_checkpoint.take(),
        }
    }

    /// Answer the prompt at `at` again (it must be the latest prompt): its
    /// current answer is set aside as an earlier version (unless it is empty),
    /// and the answer about to be made is recorded as made with `adjust` at
    /// `now`. `messages` end with the prompt afterwards.
    pub fn set_aside_reply(&mut self, at: usize, adjust: Option<crate::ops::Adjust>, now: &str) {
        let mut old = self.take_answer(at);
        let i = match self.replies.iter().position(|r| r.at == at) {
            Some(i) => i,
            None => {
                self.replies.push(ReplyVersions { at, current: ReplyMeta { n: 1, adjust: None, created_at: String::new() }, others: Vec::new() });
                self.replies.len() - 1
            }
        };
        let r = &mut self.replies[i];
        let next = ReplyMeta { n: 0, adjust, created_at: now.to_string() };
        if old.messages.is_empty() && old.notices.is_empty() {
            // Nothing was said (stopped before a word): replaced, not kept.
            r.current = ReplyMeta { n: r.current.n, ..next };
            return;
        }
        let n = r.others.iter().map(|v| v.meta.n).chain([r.current.n]).max().unwrap_or(1) + 1;
        old.meta = std::mem::replace(&mut r.current, ReplyMeta { n, ..next });
        r.others.push(old);
        while r.others.len() >= MAX_REPLY_VERSIONS {
            r.others.remove(0);
        }
    }

    /// Make kept answer `n` of the prompt at `at` (the latest prompt) the one
    /// in the conversation; the current one is kept in its place.
    pub fn select_reply(&mut self, at: usize, n: u32) -> Result<(), String> {
        let ri = self.replies.iter().position(|r| r.at == at).ok_or("this message has no other answers")?;
        if self.replies[ri].current.n == n {
            return Ok(());
        }
        let vi = self.replies[ri].others.iter().position(|v| v.meta.n == n).ok_or("that answer is no longer kept")?;
        let chosen = self.replies[ri].others.remove(vi);
        let mut old = self.take_answer(at);
        let r = &mut self.replies[ri];
        old.meta = std::mem::replace(&mut r.current, chosen.meta);
        r.others.push(old);
        r.others.sort_by_key(|v| v.meta.n);
        let base = self.messages.len();
        self.messages.extend(chosen.messages);
        self.file_changes.extend(chosen.file_changes);
        self.subagents.extend(chosen.subagents);
        self.notices.extend(chosen.notices.into_iter().map(|mut x| {
            x.at += base;
            x
        }));
        self.turn_checkpoint = chosen.checkpoint;
        Ok(())
    }

    /// The history from message `from` on was cut off (rewind, edit): the
    /// answers kept for prompts there go too.
    pub fn drop_replies_from(&mut self, from: usize) {
        self.replies.retain(|r| r.at < from);
    }

    /// Compaction replaced the messages before `boundary` with `head`
    /// messages (the summary): kept answers move with their prompts, or go
    /// with the summarized part.
    pub fn shift_replies(&mut self, boundary: usize, head: usize) {
        self.replies.retain(|r| r.at >= boundary);
        for r in &mut self.replies {
            r.at = r.at - boundary + head;
        }
    }
}

impl ThreadRecord {
    /// The conversation's Keep-working run (a group's or a chat's).
    pub fn run(&self) -> Option<&crate::persistent::PersistentRun> {
        match self.group.as_deref() {
            Some(g) => g.persistent.as_ref(),
            None => self.persistent.as_ref(),
        }
    }
}

/// A notice kept with the conversation so it is still there after reopening it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadNotice {
    /// Shown after the first `at` messages of the history.
    pub at: usize,
    pub kind: NoticeKind,
    /// The event's text (`Event::Error.message` for `error`).
    #[serde(default)]
    pub message: String,
    /// `error`: the structured provider error, its raw `detail` capped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ProviderErrorInfo>,
    /// RFC3339.
    #[serde(default)]
    pub created_at: String,
}

/// What a [`ThreadNotice`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeKind {
    /// A failure that ended the turn (an `Event::Error`).
    Error,
    /// Keep working: the run started, paused, resumed, ended … (`message`
    /// is a code: `paused:cost`, `resumed`, `stopped`, `done`, `expired`).
    Persistent,
    /// A group's room: a round ended with asks nobody got to (`message` is a
    /// code and the names: `hops:Coder, Writer` after too many links in a
    /// row, `turns:…` after too many turns).
    Room,
    /// A kind written by a newer Prism: kept in the file, not shown.
    #[serde(other)]
    Other,
}

impl ThreadNotice {
    /// Longest stored `message` / `error.detail` (bytes): a whole HTML error
    /// page must not bloat the thread file.
    pub const MAX_TEXT: usize = 4096;
    /// Most model ids kept from a `model_not_found` error.
    pub const MAX_MODELS: usize = 20;

    /// An error notice after the first `at` messages, its long texts capped.
    pub fn error(at: usize, message: &str, error: Option<&ProviderErrorInfo>, created_at: String) -> Self {
        let error = error.map(|e| {
            let mut e = e.clone();
            e.message = cap(&e.message, Self::MAX_TEXT);
            e.detail = e.detail.as_deref().map(|d| cap(d, Self::MAX_TEXT));
            if let Some(m) = e.models.as_mut() {
                m.truncate(Self::MAX_MODELS);
            }
            e
        });
        Self { at, kind: NoticeKind::Error, message: cap(message, Self::MAX_TEXT), error, created_at }
    }
}

/// `s` cut to at most `max` bytes (on a char boundary), marked when cut.
fn cap(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated]", &s[..end])
}

/// What a subagent did: its whole history, kept so the UI can show its steps
/// after the conversation is reopened. The parent's history has only the
/// subagent's final report (as the `spawn_agent` result).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubagentRecord {
    /// Agent type (`general`, `explorer` or a custom agent's name).
    pub agent: String,
    /// Short title of the task.
    pub description: String,
    pub provider: String,
    pub model: String,
    pub mode: AgentMode,
    /// The subagent's history: its task prompt first.
    pub messages: Vec<Message>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub file_changes: std::collections::BTreeMap<String, Vec<FileChange>>,
    #[serde(default)]
    pub total_usage: Usage,
    /// How it ended (None: it never finished, e.g. the app quit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<TurnEndReason>,
    /// The error that ended it, at its place (see [`ThreadRecord::notices`]).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<ThreadNotice>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A thread saved by v0.1 (no plan / checkpoints / usage fields, an image
    /// part on the user message) still loads: attachments added no fields.
    #[test]
    fn v01_record_with_image_loads() {
        let json = r#"{
            "id": "t1", "title": "old", "cwd": "/tmp", "provider": "p", "model": "m",
            "effort": "medium", "mode": "build", "approval_policy": "always_ask",
            "created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
            "messages": [
                {"role": "user", "parts": [
                    {"type": "image", "mime": "image/png", "data": "AAAA"},
                    {"type": "text", "text": "what is this?"}
                ]},
                {"role": "assistant", "parts": [{"type": "text", "text": "a square"}]}
            ]
        }"#;
        let rec: ThreadRecord = serde_json::from_str(json).expect("v0.1 record loads");
        assert_eq!(rec.messages.len(), 2);
        assert!(rec.plan.is_empty() && rec.checkpoints.is_empty());
        assert!(matches!(&rec.messages[0].parts[0], crate::Part::Image { mime, .. } if mime == "image/png"));
        assert!(rec.notices.is_empty());
    }

    /// A reply's numbers and the conversation's extra prompt survive a
    /// save and load; records without them (older Prism) still load, and
    /// nothing is written when they are unset.
    #[test]
    fn reply_stats_and_extra_prompt_round_trip() {
        let stats = crate::ReplyStats {
            first_token_ms: Some(812),
            first_text_ms: Some(1_420),
            total_ms: 12_300,
            input_tokens: 9_800,
            output_tokens: 1_234,
            tokens_per_sec: Some(98.5),
            tool_calls: 3,
            continuations: 1,
        };
        let mut m = crate::Message::assistant_text("answer");
        m.stats = Some(stats.clone());
        let json = serde_json::to_value(&m).unwrap();
        assert_eq!(json["stats"]["first_token_ms"], 812);
        assert_eq!(json["stats"]["continuations"], 1);
        let back: crate::Message = serde_json::from_value(json).unwrap();
        assert_eq!(back.stats, Some(stats));
        // Unset: no key at all; zero counts are left out.
        let plain = serde_json::to_string(&crate::Message::assistant_text("x")).unwrap();
        assert!(!plain.contains("stats"), "{plain}");
        let few = serde_json::to_string(&crate::ReplyStats { total_ms: 5, ..Default::default() }).unwrap();
        assert_eq!(few, r#"{"total_ms":5,"input_tokens":0,"output_tokens":0}"#);

        let json = r#"{
            "id": "t1", "title": "t", "cwd": "/tmp", "provider": "p", "model": "m",
            "effort": "medium", "mode": "build", "approval_policy": "always_ask",
            "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z",
            "messages": [{"role": "assistant", "parts": [{"type": "text", "text": "a"}]}],
            "extra_prompt": {"type": "preset", "id": "p1"}
        }"#;
        let rec: ThreadRecord = serde_json::from_str(json).unwrap();
        assert_eq!(rec.extra_prompt, Some(crate::ExtraPrompt::Preset { id: "p1".into() }));
        assert!(rec.messages[0].stats.is_none());
        let again: ThreadRecord = serde_json::from_str(&serde_json::to_string(&rec).unwrap()).unwrap();
        assert_eq!(again, rec);
    }

    /// The reply's numbers ride on the usage event; old events (no `reply`) parse.
    #[test]
    fn token_usage_carries_the_reply() {
        let ev = crate::Event::TokenUsage {
            last: crate::Usage::default(),
            total: crate::Usage::default(),
            context_tokens: 10,
            context_window: Some(100),
            cost_usd: None,
            breakdown: None,
            reply: Some(crate::ReplyStats { total_ms: 1_000, output_tokens: 50, tokens_per_sec: Some(50.0), ..Default::default() }),
        };
        let json = serde_json::to_string(&ev).unwrap();
        assert!(json.contains(r#""reply":{"total_ms":1000"#), "{json}");
        assert_eq!(serde_json::from_str::<crate::Event>(&json).unwrap(), ev);
        let old = r#"{"type":"token_usage","last":{"input_tokens":1,"output_tokens":2},"total":{"input_tokens":1,"output_tokens":2},"context_tokens":3,"context_window":null,"cost_usd":null}"#;
        assert!(matches!(serde_json::from_str::<crate::Event>(old).unwrap(), crate::Event::TokenUsage { reply: None, breakdown: None, .. }));
    }

    /// The parts ride on the usage event; empty item lists are not written.
    #[test]
    fn token_usage_carries_the_breakdown() {
        let part = crate::ContextPart { id: "system".into(), tokens: 10, items: vec![] };
        let ev = crate::Event::TokenUsage {
            last: crate::Usage::default(),
            total: crate::Usage::default(),
            context_tokens: 10,
            context_window: Some(100),
            cost_usd: None,
            reply: None,
            breakdown: Some(vec![part]),
        };
        let json = serde_json::to_string(&ev).unwrap();
        assert!(json.contains(r#""breakdown":[{"id":"system","tokens":10}]"#), "{json}");
        assert_eq!(serde_json::from_str::<crate::Event>(&json).unwrap(), ev);
    }

    /// Stored errors keep their place, cap their long texts, survive a
    /// round trip, and a notice kind from a newer Prism doesn't break loading.
    #[test]
    fn notices_round_trip_capped_and_forward_compatible() {
        let info = crate::ProviderErrorInfo::new(crate::ErrorCode::BadRequest)
            .with_status(400)
            .with_detail("x".repeat(50_000));
        let n = ThreadNotice::error(3, "bad request", Some(&info), "2026-12-15T00:00:00Z".into());
        let d = n.error.as_ref().unwrap().detail.as_deref().unwrap();
        assert!(d.len() < ThreadNotice::MAX_TEXT + 32, "detail capped: {}", d.len());
        let json = serde_json::to_string(&n).unwrap();
        assert!(json.len() < 5_000);
        let back: ThreadNotice = serde_json::from_str(&json).unwrap();
        assert_eq!(back, n);
        // Multi-byte text is cut on a char boundary.
        let long = "錯".repeat(3000);
        assert!(ThreadNotice::error(0, &long, None, String::new()).message.ends_with("[truncated]"));

        let newer = r#"{"at": 1, "kind": "compacted", "message": "x"}"#;
        let n: ThreadNotice = serde_json::from_str(newer).expect("unknown kind loads");
        assert_eq!(n.kind, NoticeKind::Other);
    }

    fn record(messages: Vec<Message>) -> ThreadRecord {
        let json = r#"{"id": "t", "title": "", "cwd": "/w", "provider": "p", "model": "m",
            "effort": "medium", "mode": "build", "approval_policy": "always_ask",
            "created_at": "", "updated_at": "", "messages": []}"#;
        let mut r: ThreadRecord = serde_json::from_str(json).unwrap();
        r.messages = messages;
        r
    }

    fn call(id: &str) -> Message {
        Message { role: crate::Role::Assistant, parts: vec![crate::Part::ToolCall { id: id.into(), name: "write_file".into(), arguments: serde_json::json!({}) }], stats: None }
    }

    fn change(path: &str) -> Vec<FileChange> {
        serde_json::from_value(serde_json::json!([{ "path": path, "kind": "modified", "added": 1, "removed": 0 }])).unwrap()
    }

    /// 重新生成: the answer goes aside with what belongs to it, numbered;
    /// switching swaps it back; a rewind or a compaction moves or drops them.
    #[test]
    fn reply_versions_set_aside_select_and_follow_the_history() {
        let mut r = record(vec![
            Message::user_text("first"),
            Message::assistant_text("one"),
            Message::user_text("second"),
            call("c1"),
            Message::assistant_text("answer A"),
        ]);
        r.file_changes.insert("c1".into(), change("a.rs"));
        r.file_changes.insert("old".into(), change("b.rs"));
        r.notices.push(ThreadNotice::error(5, "boom", None, String::new()));
        r.notices.push(ThreadNotice::error(1, "earlier", None, String::new()));
        r.turn_checkpoint = Some("cpA".into());

        r.set_aside_reply(2, Some(crate::Adjust::Concise), "2026-12-22T00:00:00Z");
        assert_eq!(r.messages.len(), 3, "the history ends with the prompt");
        assert_eq!(r.file_changes.keys().collect::<Vec<_>>(), ["old"], "the answer's line counts went with it");
        assert_eq!(r.notices.len(), 1);
        assert_eq!(r.turn_checkpoint, None);
        let v = &r.replies[0];
        assert_eq!((v.at, v.current.n, v.current.adjust), (2, 2, Some(crate::Adjust::Concise)));
        assert_eq!(v.others.len(), 1);
        let a = &v.others[0];
        assert_eq!((a.meta.n, a.meta.adjust), (1, None));
        assert_eq!(a.messages.len(), 2);
        assert!(a.file_changes.contains_key("c1"));
        assert_eq!((a.notices.len(), a.notices[0].at), (1, 2), "notice `at` counted from the answer's start");
        assert_eq!(a.checkpoint.as_deref(), Some("cpA"));

        // The new answer arrives; then switch back to version 1.
        r.messages.push(Message::assistant_text("answer B"));
        r.turn_checkpoint = Some("cpB".into());
        r.select_reply(2, 1).unwrap();
        assert_eq!(r.messages.last().unwrap().text(), "answer A");
        assert!(r.file_changes.contains_key("c1"));
        assert_eq!(r.notices.iter().find(|n| n.message == "boom").unwrap().at, 5, "notice back at its place");
        assert_eq!(r.turn_checkpoint.as_deref(), Some("cpA"));
        let v = &r.replies[0];
        assert_eq!(v.current.n, 1);
        assert_eq!(v.others.iter().map(|o| o.meta.n).collect::<Vec<_>>(), [2]);
        assert_eq!(v.others[0].messages[0].text(), "answer B");
        assert_eq!(v.others[0].checkpoint.as_deref(), Some("cpB"));
        assert!(r.select_reply(2, 9).is_err(), "an answer that isn't kept");
        assert!(r.select_reply(2, 1).is_ok(), "the current one: nothing to do");

        // The record round-trips with its versions.
        let back: ThreadRecord = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
        assert_eq!(back, r);

        // A third answer: numbered 3; an empty answer (stopped before a word) is replaced, not kept.
        r.set_aside_reply(2, None, "t3");
        assert_eq!((r.replies[0].current.n, r.replies[0].count()), (3, 3));
        r.set_aside_reply(2, Some(crate::Adjust::English), "t4");
        assert_eq!((r.replies[0].current.n, r.replies[0].count()), (3, 3));
        assert_eq!(r.replies[0].current.adjust, Some(crate::Adjust::English));

        // At most MAX_REPLY_VERSIONS answers per prompt, the oldest go first.
        for i in 0..20 {
            r.messages.push(Message::assistant_text(format!("x{i}")));
            r.set_aside_reply(2, None, "t");
        }
        assert_eq!(r.replies[0].count(), MAX_REPLY_VERSIONS);
        assert!(r.replies[0].others.iter().all(|o| o.meta.n > 2));

        // Compaction: the prompt moves with the tail; a rewind before it drops them.
        let mut c = r.clone();
        c.shift_replies(1, 2);
        assert_eq!(c.replies[0].at, 3);
        let mut c = r.clone();
        c.shift_replies(3, 2);
        assert!(c.replies.is_empty(), "summarized with its prompt");
        r.drop_replies_from(3);
        assert_eq!(r.replies.len(), 1);
        r.drop_replies_from(2);
        assert!(r.replies.is_empty());
    }

    /// 匯出對話（JSON） writes the record as it is: no field of a thread
    /// record (a group's included) is named like a secret, even fully filled.
    #[test]
    fn a_thread_record_holds_no_secret_fields() {
        let mut r = record(vec![Message::user_text("hi"), call("c1"), Message::assistant_text("ok")]);
        r.file_changes.insert("c1".into(), change("a.rs"));
        r.notices.push(ThreadNotice::error(1, "x", Some(&crate::ProviderErrorInfo::new(crate::ErrorCode::AuthFailed).with_status(401)), String::new()));
        r.set_aside_reply(0, Some(crate::Adjust::Concise), "t");
        r.turn_checkpoint = Some("cp".into());
        let group: crate::Group = serde_json::from_value(serde_json::json!({
            "id": "g", "name": "G", "lead": "a", "members": [{ "id": "a", "name": "A", "provider": "p", "model": "m" }]
        }))
        .unwrap();
        r.group = Some(Box::new(crate::GroupThread::new(group)));
        fn walk(v: &serde_json::Value, out: &mut Vec<String>) {
            match v {
                serde_json::Value::Object(m) => {
                    for (k, x) in m {
                        out.push(k.to_ascii_lowercase());
                        walk(x, out);
                    }
                }
                serde_json::Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
                _ => {}
            }
        }
        let mut keys = Vec::new();
        walk(&serde_json::to_value(&r).unwrap(), &mut keys);
        assert!(keys.iter().any(|k| k == "replies") && keys.iter().any(|k| k == "group"), "the record was filled");
        for k in &keys {
            assert!(!["api_key", "apikey", "secret", "password", "access_token", "refresh_token", "authorization", "bearer"].iter().any(|s| k == s || k.ends_with(&format!("_{s}"))), "secret-looking field {k}");
        }
    }

    /// A thread file written before versions existed has none; one with them
    /// keeps an adjustment a newer Prism wrote.
    #[test]
    fn reply_versions_load_old_and_newer_files() {
        let r = record(vec![]);
        assert!(r.replies.is_empty() && r.turn_checkpoint.is_none());
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("replies") && !json.contains("turn_checkpoint"), "nothing written when empty");
        let v: ReplyVersions = serde_json::from_str(r#"{"at": 0, "current": {"n": 2, "adjust": "haiku"}, "others": [{"n": 1, "messages": []}]}"#).unwrap();
        assert_eq!(v.current.adjust, Some(crate::Adjust::Other));
        assert_eq!(v.others[0].meta.n, 1);
    }
}

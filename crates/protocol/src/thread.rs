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
    #[serde(default)]
    pub plan: Vec<PlanItem>,
    #[serde(default)]
    pub checkpoints: Vec<CheckpointInfo>,
    #[serde(default)]
    pub total_usage: Usage,
    #[serde(default)]
    pub context_tokens: u64,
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
    /// The extra system prompt picked for this conversation (None: the
    /// model's own, see [`crate::ExtraPrompt`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_prompt: Option<crate::ExtraPrompt>,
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
            reply: Some(crate::ReplyStats { total_ms: 1_000, output_tokens: 50, tokens_per_sec: Some(50.0), ..Default::default() }),
        };
        let json = serde_json::to_string(&ev).unwrap();
        assert!(json.contains(r#""reply":{"total_ms":1000"#), "{json}");
        assert_eq!(serde_json::from_str::<crate::Event>(&json).unwrap(), ev);
        let old = r#"{"type":"token_usage","last":{"input_tokens":1,"output_tokens":2},"total":{"input_tokens":1,"output_tokens":2},"context_tokens":3,"context_window":null,"cost_usd":null}"#;
        assert!(matches!(serde_json::from_str::<crate::Event>(old).unwrap(), crate::Event::TokenUsage { reply: None, .. }));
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
}

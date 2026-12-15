//! Persisted thread (conversation) records, as shown in the UI sidebar/history.

use serde::{Deserialize, Serialize};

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
    /// The repo map made when the conversation started. Sent with the first
    /// user message of every request (not stored in `messages`, not shown),
    /// and never changed afterwards so the prompt cache stays valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_map: Option<String>,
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
    }
}

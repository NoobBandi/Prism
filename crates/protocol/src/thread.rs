//! Persisted thread (conversation) records, as shown in the UI sidebar/history.

use serde::{Deserialize, Serialize};

use crate::events::{CheckpointInfo, FileChange, PlanItem};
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

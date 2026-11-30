//! Persisted thread (conversation) records, as shown in the UI sidebar/history.

use serde::{Deserialize, Serialize};

use crate::events::{CheckpointInfo, PlanItem};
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
}

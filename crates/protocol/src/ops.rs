//! Operations sent from a front-end to a running thread.

use serde::{Deserialize, Serialize};

use crate::message::Effort;

/// Agent mode. `Plan` exposes only tools that can't change files (read-only
/// tools, and web_fetch).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AgentMode {
    #[default]
    Build,
    Plan,
}

/// Approval policy (three levels from the plan).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalPolicy {
    /// Ask for every tool call that is not read-only.
    #[default]
    AlwaysAsk,
    /// Ask only for dangerous operations (writes outside allow rules, non-whitelisted shell).
    DangerousOnly,
    /// Never ask (still subject to workspace limits + command blacklist).
    FullAuto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    /// Allow this single call.
    Approve,
    /// Allow this call and similar calls for the rest of the session
    /// (same tool; for shell, same command prefix).
    ApproveForSession,
    Deny,
    /// Deny this call and end the turn there ("No, and tell Prism what to do
    /// instead"): nothing after it runs and no further model request is made;
    /// the agent waits for the person's next message, which starts a new turn.
    /// Where a turn is not the person's to end — a group's turn, a Keep
    /// working wake, a subagent — it is a plain `Deny` (the work goes on).
    Abort,
}

impl ApprovalDecision {
    /// The call doesn't run (`Deny` or `Abort`).
    pub fn denies(self) -> bool {
        matches!(self, ApprovalDecision::Deny | ApprovalDecision::Abort)
    }
}

/// Which extra system prompt a conversation adds after Prism's own
/// (Settings › Providers: a model's 「額外系統提示詞」, Settings › General:
/// named presets). A conversation without a choice (`None` where this is
/// optional) uses its model's own extra prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExtraPrompt {
    /// No extra prompt (「無」), not even the model's own.
    Off,
    /// A named preset (`[[system_prompts]]`, by id). A preset deleted since
    /// falls back to the model's own prompt.
    Preset { id: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImageInput {
    pub mime: String,
    /// base64 without data: prefix
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Op {
    /// Start a new turn (or, if a turn is running, queue as mid-turn interjection:
    /// it is appended to history before the next model request).
    UserMessage {
        text: String,
        #[serde(default)]
        images: Vec<ImageInput>,
    },
    /// Cancel the running turn.
    Interrupt,
    /// Answer an `Event::ApprovalRequest`.
    Approval { request_id: String, decision: ApprovalDecision },
    /// Answer an `Event::Question`. `answer: None` takes the asker's default.
    /// A structured question (`items`): `picks`, one per item in order, with
    /// `answer` as a note; no picks and no answer take every item's default.
    Answer {
        request_id: String,
        #[serde(default)]
        answer: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        picks: Vec<crate::group::AskPick>,
    },
    /// Switch model for subsequent requests. `provider` is a provider id from config.
    SetModel { provider: String, model: String },
    SetEffort { effort: Effort },
    SetMode { mode: AgentMode },
    SetApprovalPolicy { policy: ApprovalPolicy },
    /// The conversation's extra system prompt from the next model request
    /// on. `None`: the model's own (the default).
    SetExtraPrompt {
        #[serde(default)]
        choice: Option<ExtraPrompt>,
    },
    /// A group conversation: read the group's definition again now (its
    /// approval level, members' permissions and models), also mid-run, so an
    /// edit in the group's panel applies at once. Other conversations ignore it.
    ReloadGroup,
    /// Attach these SSH hosts (ids from `[ssh_hosts]`) to the conversation,
    /// replacing the attached set. The `ssh_*` tools change from the next
    /// model request on.
    SetHosts { hosts: Vec<String> },
    /// Force a context compaction now.
    Compact,
    /// Replace an earlier user prompt and rerun from there; everything after it
    /// is dropped from history. `from_end` counts user prompts backwards from
    /// the most recent one (0 = last); `original` must match its text so a
    /// stale UI cannot rewrite the wrong message. Only valid while idle.
    EditUserMessage { from_end: usize, original: String, text: String },
    /// Take an earlier user prompt and everything after it out of the
    /// conversation, without answering again ("Rewind to here"). Same
    /// `from_end` / `original` rules as `EditUserMessage`. Only valid while idle.
    RewindToUserMessage { from_end: usize, original: String },
    /// Restore workspace files to a checkpoint.
    RestoreCheckpoint { checkpoint_id: String },
    /// Keep working: start, pause, resume, stop, answer … (group conversations).
    Persistent { action: crate::persistent::PersistentAction },
    /// Keep working: the scheduler wakes a resting run.
    Wake { why: crate::persistent::WakeWhy },
    /// Stop the thread task.
    Shutdown,
}

/// An `Op` with a client-chosen id, echoed in related events where useful.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Submission {
    pub id: String,
    pub op: Op,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_decisions_round_trip() {
        for (d, wire) in [
            (ApprovalDecision::Approve, "approve"),
            (ApprovalDecision::ApproveForSession, "approve_for_session"),
            (ApprovalDecision::Deny, "deny"),
            (ApprovalDecision::Abort, "abort"),
        ] {
            let op = Op::Approval { request_id: "r1".into(), decision: d };
            let json = serde_json::to_string(&op).unwrap();
            assert_eq!(json, format!(r#"{{"type":"approval","request_id":"r1","decision":"{wire}"}}"#));
            assert_eq!(serde_json::from_str::<Op>(&json).unwrap(), op);
        }
        assert!(ApprovalDecision::Abort.denies() && ApprovalDecision::Deny.denies());
        assert!(!ApprovalDecision::Approve.denies() && !ApprovalDecision::ApproveForSession.denies());
    }

    #[test]
    fn extra_prompt_choice_round_trips() {
        for (choice, wire) in [
            (None, r#"{"type":"set_extra_prompt","choice":null}"#),
            (Some(ExtraPrompt::Off), r#"{"type":"set_extra_prompt","choice":{"type":"off"}}"#),
            (Some(ExtraPrompt::Preset { id: "p1".into() }), r#"{"type":"set_extra_prompt","choice":{"type":"preset","id":"p1"}}"#),
        ] {
            let op = Op::SetExtraPrompt { choice };
            assert_eq!(serde_json::to_string(&op).unwrap(), wire);
            assert_eq!(serde_json::from_str::<Op>(wire).unwrap(), op);
        }
        // An older UI that leaves `choice` out means the model's own.
        assert_eq!(serde_json::from_str::<Op>(r#"{"type":"set_extra_prompt"}"#).unwrap(), Op::SetExtraPrompt { choice: None });
    }
}

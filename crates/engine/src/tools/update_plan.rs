//! `update_plan`: maintain a visible to-do list for the current task.

use async_trait::async_trait;
use prism_protocol::{ApprovalKind, Event, PlanItem, PlanStatus};
use serde::Deserialize;
use serde_json::json;

use super::util::parse_args;
use super::{Tool, ToolContext, ToolError, ToolOutput};

pub struct UpdatePlan;

#[derive(Deserialize)]
struct Args {
    items: Vec<ItemArg>,
    #[serde(default)]
    explanation: Option<String>,
}

#[derive(Deserialize)]
struct ItemArg {
    step: String,
    #[serde(default)]
    status: Option<String>,
}

fn parse_status(s: Option<&str>) -> Result<PlanStatus, ToolError> {
    let s = s.unwrap_or("pending").trim().to_ascii_lowercase().replace(['-', ' '], "_");
    match s.as_str() {
        "pending" | "todo" | "not_started" => Ok(PlanStatus::Pending),
        "in_progress" | "inprogress" | "active" | "doing" => Ok(PlanStatus::InProgress),
        "completed" | "complete" | "done" => Ok(PlanStatus::Completed),
        other => Err(ToolError::InvalidArgs(format!("unknown status {other:?}; use pending, in_progress or completed"))),
    }
}

#[async_trait]
impl Tool for UpdatePlan {
    fn name(&self) -> &str {
        "update_plan"
    }
    fn description(&self) -> &str {
        "Create or update the step-by-step plan for the current task; it is shown to the user. \
         Send the FULL list each time (it replaces the previous plan). Each item has a short `step` \
         description and a `status`: pending, in_progress or completed. Keep at most one step \
         in_progress. Use it for multi-step tasks; skip it for trivial ones. Keep it current as you \
         work: mark a step completed as soon as it is done and move in_progress to the next one. \
         Before your final answer, update it so it shows what is actually done (finished steps \
         completed; steps that no longer apply removed)."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "items": {
                    "type": "array",
                    "description": "The complete plan, in order.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "step": {"type": "string", "description": "Short description of the step."},
                            "status": {"type": "string", "enum": ["pending", "in_progress", "completed"]}
                        },
                        "required": ["step", "status"],
                        "additionalProperties": false
                    }
                },
                "explanation": {"type": "string", "description": "Optional note on why the plan changed."}
            },
            "required": ["items"],
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::Other { description: "update the task plan".into() })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let items = a
            .items
            .into_iter()
            .filter(|i| !i.step.trim().is_empty())
            .map(|i| Ok(PlanItem { step: i.step.trim().to_string(), status: parse_status(i.status.as_deref())? }))
            .collect::<Result<Vec<_>, ToolError>>()?;
        let mut out = String::from("Plan updated:\n");
        for it in &items {
            let mark = match it.status {
                PlanStatus::Pending => "[ ]",
                PlanStatus::InProgress => "[~]",
                PlanStatus::Completed => "[x]",
            };
            out.push_str(&format!("{mark} {}\n", it.step));
        }
        if let Some(e) = a.explanation.filter(|e| !e.trim().is_empty()) {
            out.push_str(&format!("Note: {}\n", e.trim()));
        }
        // A closed receiver (no front-end listening) is not an error for the model.
        let _ = ctx.events.send(Event::PlanUpdate { items });
        Ok(ToolOutput::ok(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Models write a status in their own way.
    #[test]
    fn a_status_in_other_words() {
        for (said, status) in [
            (None, PlanStatus::Pending),
            (Some("TODO"), PlanStatus::Pending),
            (Some("not started"), PlanStatus::Pending),
            (Some("In Progress"), PlanStatus::InProgress),
            (Some("in-progress"), PlanStatus::InProgress),
            (Some("doing"), PlanStatus::InProgress),
            (Some(" done "), PlanStatus::Completed),
            (Some("Complete"), PlanStatus::Completed),
        ] {
            assert_eq!(parse_status(said).unwrap(), status, "{said:?}");
        }
        let e = parse_status(Some("blocked")).unwrap_err().to_string();
        assert!(e.contains("blocked") && e.contains("in_progress"), "{e}");
    }
}

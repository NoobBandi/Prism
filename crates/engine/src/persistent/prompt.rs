//! The lead's Keep-working prompt section, the wake packet and the tools.
//!
//! The prompt is adapted from OpenAI Codex's `prompts/templates/persistent_mode.md`
//! and Goal mode's `continuation.md` (Apache-2.0; see NOTICE).

use chrono::{DateTime, Utc};
use prism_protocol::{PendingKind, PersistentRun, ToolSpec, WakeWhy};
use serde_json::json;

use super::{local_hhmm, local_long, parse};

pub const REST_TOOL: &str = "rest";
pub const POST_TOOL: &str = "post";
pub const FINISH_TOOL: &str = "finish";
pub const SCHEDULE_TOOL: &str = "schedule";

pub fn is_persist_tool(name: &str) -> bool {
    matches!(name, REST_TOOL | POST_TOOL | FINISH_TOOL | SCHEDULE_TOOL)
}

/// Most characters of the plan carried in a wake packet.
const PLAN_CHARS: usize = 1500;

pub fn tool_specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: REST_TOOL.into(),
            description: "Rest until a time or an event, then Prism wakes you. This ends the current wake at once; nothing more runs until you wake. \
Give the soonest time worth checking (for_minutes, or until as HH:MM local time), what you are waiting for (reason) and what you will do when you wake (next_check). \
Prefer an event over a guess: watch_jobs wakes you when those background processes end, watch_pattern when they print a matching line. \
The person's messages and answers to pending requests always wake you early. state: waiting (a deliberate wait on something specific) or blocked (you can't go on until something changes)."
                .into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "for_minutes": { "type": "number", "description": "Minutes from now (at least 1)." },
                    "until": { "type": "string", "description": "Local time HH:MM (today, or tomorrow if past), or an RFC 3339 time." },
                    "reason": { "type": "string", "description": "What you wait for, in a few words (shown to the person)." },
                    "next_check": { "type": "string", "description": "What you will check or do when you wake." },
                    "watch_jobs": { "type": "array", "items": { "type": "string" }, "description": "Background job ids (bg1 …) whose end wakes you." },
                    "watch_pattern": { "type": "string", "description": "A regular expression: a new output line of a watched job that matches wakes you." },
                    "state": { "type": "string", "enum": ["waiting", "blocked"] }
                },
                "required": ["reason", "next_check"]
            }),
        },
        ToolSpec {
            name: POST_TOOL.into(),
            description: "Put a message in the room for the person without ending the wake. Your plain text during a wake is a private work note; only post reaches the room. \
Post only meaningful changes (a result, a decision needed, a blocker), leading with the finding. Never repeat an earlier post. notify: also send a system notification (for what the person should see soon)."
                .into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "Markdown." },
                    "notify": { "type": "boolean" },
                    "kind": { "type": "string", "enum": ["update", "result", "blocker"] }
                },
                "required": ["text"]
            }),
        },
        ToolSpec {
            name: FINISH_TOOL.into(),
            description: "The standing order is done and verified: end Keep working. summary goes to the room; evidence says how you verified the done-when condition (commands, results, files). \
Never finish because the budget is low or because you are tired of waiting; a pending, running or unchanged result is not completion."
                .into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "summary": { "type": "string" },
                    "evidence": { "type": "string" }
                },
                "required": ["summary"]
            }),
        },
        ToolSpec {
            name: SCHEDULE_TOOL.into(),
            description: "Repeating wakes, for orders that ask for a cadence (\"every morning\", \"every 30 minutes\"). add with every_minutes (≥ 5) or daily_at (HH:MM local) and a note of what to do; remove by id; list."
                .into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["add", "remove", "list"] },
                    "every_minutes": { "type": "integer" },
                    "daily_at": { "type": "string" },
                    "note": { "type": "string" },
                    "id": { "type": "string" }
                },
                "required": ["action"]
            }),
        },
    ]
}

/// The lead's system prompt section while a run is active.
pub fn system_section(run: &PersistentRun) -> String {
    let done_when = run.done_when.as_deref().unwrap_or("not set: decide from the evidence, then finish");
    let deadline = parse(&run.deadline_at).map(local_long).unwrap_or_default();
    format!(
        "\n\n# Keep working\n\
The person switched this room to Keep working. You keep working toward their standing order for hours or days, in wakes, resting in between.\n\
Standing order:\n<order>\n{}\n</order>\nDone when: {done_when}\nDeadline: {deadline}\n\n\
How it works:\n\
- Each wake starts with a `[Wake …]` message from Prism, not from the person: the time, why you woke, the run's budget and what changed. Re-check the current state before acting on memory.\n\
- Work toward the order. When it is done and verified against done-when, call `finish` with the evidence. Never finish because the budget is low or because you are stopping.\n\
- When waiting is useful, call `rest` with a concrete next_check and the soonest time worth checking. Prefer watch_jobs (a background process ending, or printing watch_pattern) over guessing a time. \
Absent a cadence from the person, use 1–3 minutes for active near-term work and back off when progress is slow. Don't rest long while an earlier check is still due.\n\
- If you end a wake without `rest` or `finish`, Prism wakes you again soon. Wakes without progress back off, and three in a row pause the run, so rest deliberately.\n\
- Keep `## State`, `## Open loops` and `## Next check` in the shared plan (group_plan) current: it is your memory across rests and context resets.\n\
- During a wake your plain text is a private work note, folded away. Only `post` puts a message in the room. Post meaningful changes only (a result, a decision needed, a blocker); lead with the finding. \
Don't repeat an earlier post, question or approval request unless something changed or the person asked. Being woken is not a reason to post. When the person writes to you, answer them as usual.\n\
- A pending, running, inconclusive or unchanged result is not completion. Don't invent early stopping points for monitoring the person asked for.\n\
- Classify each wake honestly: progress, a deliberate wait (rest with state waiting) or blocked (state blocked). The same blocker three times pauses the run, so ask the person (ask) and rest.\n\
- Persistence never widens what you may do. Anything new, out of scope or touching the outside world needs the person's approval. While they are away such steps wait as pending requests: keep working on what doesn't depend on them, or rest. An answer wakes you.\n\
- Before a rest longer than 30 minutes, stop background processes the wait doesn't depend on.\n\
- Only you rest, post, finish and schedule; members work through `assign` within your wake.\n",
        run.order.trim()
    )
}

/// What a wake is about, in a few words (the packet's first line).
pub fn why_words(why: &WakeWhy, run: &PersistentRun) -> String {
    match why {
        WakeWhy::Start => "the standing order".into(),
        WakeWhy::Timer => match run.wakes.last() {
            Some(_) => "your rest ended".into(),
            None => "time to check".into(),
        },
        WakeWhy::Schedule { id } => {
            let note = run.schedules.iter().find(|s| &s.id == id).map(|s| s.note.clone()).unwrap_or_default();
            if note.is_empty() {
                format!("schedule {id}")
            } else {
                format!("schedule {id}: {note}")
            }
        }
        WakeWhy::Watch { job, .. } => format!("background job {job} changed"),
        WakeWhy::Person => "the person wrote".into(),
        WakeWhy::Answer { request } => format!("the person answered {request}"),
        WakeWhy::Continue => "your last wake ended without rest or finish".into(),
        WakeWhy::CatchUp { missed, .. } => {
            if *missed > 1 {
                format!("catching up ({missed} checks were missed)")
            } else {
                "catching up (a check was missed)".into()
            }
        }
        WakeWhy::Manual => "the person asked you to wake now".into(),
        WakeWhy::Restarted => "Prism restarted".into(),
    }
}

fn dur(secs: i64) -> String {
    let m = secs.max(0) / 60;
    if m < 60 {
        format!("{m} min")
    } else {
        format!("{} h {} min", m / 60, m % 60)
    }
}

/// The synthetic message that starts a wake.
pub fn wake_packet(id: &str, why: &WakeWhy, run: &PersistentRun, now: DateTime<Utc>, plan: Option<(u64, String)>) -> String {
    let mut s = format!("[Wake {id}] {} · why: {}\n", local_long(now), why_words(why, run));
    s.push_str(&format!("Standing order: {}\n", run.order.trim()));
    s.push_str(&format!("Done when: {}\n", run.done_when.as_deref().unwrap_or("not set: decide from the evidence, then finish")));
    let started = parse(&run.started_at).unwrap_or(now);
    let deadline = parse(&run.deadline_at).unwrap_or(now);
    let b = run.budget;
    let sp = &run.spent;
    s.push_str(&format!(
        "Run: {} of {} · spent ${:.2} of ${:.2} (today ${:.2} of ${:.2}) · wake {} · active {} of {} min\n",
        dur((now - started).num_seconds()),
        dur((deadline - started).num_seconds()),
        sp.cost_usd,
        b.max_cost_usd,
        sp.cost_today_usd,
        b.max_cost_per_day_usd,
        sp.wakes_total,
        sp.active_secs / 60,
        b.max_active_minutes
    ));
    match why {
        WakeWhy::CatchUp { missed, since } => {
            let from = parse(since).map(local_hhmm).unwrap_or_default();
            s.push_str(&format!(
                "Prism was asleep or closed from {from} to {}; {missed} check(s) were missed and are caught up in this one wake. Check the current state before acting.\n",
                local_hhmm(now)
            ));
        }
        WakeWhy::Restarted => s.push_str("Prism stopped during your last wake (quit or crash). Check the current state before repeating anything with side effects.\n"),
        WakeWhy::Watch { detail, .. } => s.push_str(&format!("{}\n", detail.trim())),
        WakeWhy::Continue => s.push_str(
            "No-progress check: classify your last wake as progress, a verified wait or no progress. If you are waiting on something, rest (with state waiting and a watch if you can). If the order is done and verified, finish. Otherwise take the next concrete step.\n",
        ),
        _ => {}
    }
    // Answers since the last wake.
    let answers: Vec<String> = run
        .pending
        .iter()
        .filter_map(|p| {
            let a = p.answer.as_ref().filter(|a| !a.told)?;
            Some(match (p.kind, a.expired, a.approved) {
                (_, true, _) => format!("- {} expired without an answer ({}): treat it as denied.", p.id, p.summary),
                (PendingKind::Approval, _, Some(true)) => format!("- {} approved: `{}`. If it is still needed, run it again now (the approval holds once, for 30 minutes).", p.id, p.summary),
                (PendingKind::Approval, _, _) => format!("- {} denied: `{}`. Don't retry it unchanged.", p.id, p.summary),
                (PendingKind::Question, _, _) => {
                    let text = a.text.as_deref().map(str::trim).filter(|t| !t.is_empty()).unwrap_or("(use your default)");
                    // A structured question's answer: one line per item.
                    if text.contains('\n') {
                        format!("- {} \"{}\" answered:\n{}", p.id, p.summary, text.lines().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n"))
                    } else {
                        format!("- {} \"{}\" answered: {text}", p.id, p.summary)
                    }
                }
            })
        })
        .collect();
    if !answers.is_empty() {
        s.push_str(&format!("Answers from the person:\n{}\n", answers.join("\n")));
    }
    let open: Vec<String> = run.open_pending().map(|p| format!("- {} {}: {}", p.id, if p.kind == PendingKind::Approval { "approval" } else { "question" }, p.summary)).collect();
    if !open.is_empty() {
        s.push_str(&format!("Still waiting for the person (don't ask again):\n{}\n", open.join("\n")));
    }
    if let Some(last) = run.wakes.last() {
        if !last.note.is_empty() {
            s.push_str(&format!("Last wake ({}): {}\n", last.id, last.note));
        }
    }
    let sched: Vec<String> = run
        .schedules
        .iter()
        .filter(|x| x.enabled)
        .map(|x| format!("- {} next {} — {}", x.id, x.next_at.as_deref().and_then(parse).map(local_hhmm).unwrap_or_default(), x.note))
        .collect();
    if !sched.is_empty() {
        s.push_str(&format!("Schedules:\n{}\n", sched.join("\n")));
    }
    if let Some((rev, text)) = plan.filter(|(r, _)| *r > 0) {
        let excerpt = plan_excerpt(&text);
        s.push_str(&format!("Shared plan (revision {rev}), State and Next check (read the rest with group_plan):\n{excerpt}\n"));
    }
    s.push_str("Go on toward the order: rest, post or finish as needed.");
    s
}

/// The plan's `## State`, `## Open loops` and `## Next check` sections (else its start), cut.
fn plan_excerpt(text: &str) -> String {
    let mut out = String::new();
    let mut keep = false;
    for l in text.lines() {
        if let Some(h) = l.strip_prefix("## ") {
            let t = h.trim().to_lowercase();
            keep = t.starts_with("state") || t.starts_with("open loops") || t.starts_with("next check");
        }
        if keep {
            out.push_str(l);
            out.push('\n');
        }
    }
    if out.trim().is_empty() {
        out = text.to_string();
    }
    if out.chars().count() > PLAN_CHARS {
        out = format!("{}…", out.chars().take(PLAN_CHARS).collect::<String>());
    }
    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistent::{fmt, new_run};

    #[test]
    fn packet_carries_the_order_and_the_run() {
        let now = parse("2026-12-19T06:00:00Z").unwrap();
        let mut run = new_run("p1".into(), "Watch CI on PR #12", Some("CI is green"), Default::default(), now);
        run.spent.cost_usd = 1.84;
        let p = wake_packet("w3", &WakeWhy::CatchUp { missed: 26, since: fmt(now) }, &run, now, Some((9, "# Plan\n\n## State\nwaiting\n\n## Decisions\nlots\n".into())));
        assert!(p.starts_with("[Wake w3] "));
        assert!(prism_protocol::is_wake_text(&p));
        assert!(p.contains("Standing order: Watch CI on PR #12"));
        assert!(p.contains("Done when: CI is green"));
        assert!(p.contains("spent $1.84 of $10.00"));
        assert!(p.contains("26 check(s) were missed"));
        assert!(p.contains("## State\nwaiting"));
        assert!(!p.contains("lots"), "only the state sections");
        let sys = system_section(&run);
        assert!(sys.contains("Watch CI on PR #12") && sys.contains("`rest`"));
        assert_eq!(tool_specs().len(), 4);
    }
}

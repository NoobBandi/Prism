//! The Keep-working prompt section, the wake packet and the tools, for a
//! group's lead and for a chat's agent (which keeps its memory in its own plan
//! and the notes it gives `rest`, not in a shared plan).
//!
//! The prompt is adapted from OpenAI Codex's `prompts/templates/persistent_mode.md`
//! and Goal mode's `continuation.md` (Apache-2.0; see NOTICE).

use chrono::{DateTime, Utc};
use prism_protocol::{PendingKind, PersistentRun, PlanItem, PlanStatus, ToolSpec, WakeWhy};
use serde_json::json;

use super::{local_hhmm, local_long, parse};

pub const REST_TOOL: &str = "rest";
pub const POST_TOOL: &str = "post";
pub const FINISH_TOOL: &str = "finish";
pub const SCHEDULE_TOOL: &str = "schedule";
pub const SET_CHECKS_TOOL: &str = "set_checks";

pub fn is_persist_tool(name: &str) -> bool {
    matches!(name, REST_TOOL | POST_TOOL | FINISH_TOOL | SCHEDULE_TOOL | SET_CHECKS_TOOL)
}

/// Most characters of the plan carried in a wake packet.
const PLAN_CHARS: usize = 1500;
/// Most characters of a chat run's notes kept (and carried in a wake packet).
pub const NOTES_CHARS: usize = 2000;

/// What the agent remembers across rests: a group's shared plan, or a chat's
/// own plan (update_plan) with the run's notes.
pub enum Memory<'a> {
    /// The shared plan (revision, text); None: no plan store.
    Group(Option<(u64, String)>),
    /// The chat's plan items (the notes are on the run).
    Chat(&'a [PlanItem]),
}

/// The tools of a run. `chat`: a chat's agent (the conversation, not a room;
/// notes with `rest` instead of the shared plan).
pub fn tool_specs(chat: bool) -> Vec<ToolSpec> {
    let mut v = group_tool_specs();
    if chat {
        for t in v.iter_mut() {
            match t.name.as_str() {
                REST_TOOL => {
                    t.description.push_str(" notes: where things stand in a few lines (what you found, what is left); they are your memory across rests and context resets, shown in your next wake.");
                    if let Some(props) = t.parameters.get_mut("properties").and_then(|p| p.as_object_mut()) {
                        props.insert("notes".into(), json!({ "type": "string", "description": "Where things stand, in a few lines: kept across rests and context resets." }));
                    }
                }
                POST_TOOL => {
                    t.description = "Put a message in the conversation for the person without ending the wake. Your plain text during a wake is a private work note; only post reaches the person. \
Post only meaningful changes (a result, a decision needed, a blocker), leading with the finding. Never repeat an earlier post. notify: also send a system notification (for what the person should see soon)."
                        .into();
                }
                FINISH_TOOL => {
                    t.description = t.description.replace("summary goes to the room", "summary goes to the conversation");
                    // The plan stays on screen after the run: let it show what was done.
                    t.description.push_str(" Before finishing, mark the done steps of your plan completed with update_plan.");
                }
                _ => {}
            }
        }
    }
    v
}

fn group_tool_specs() -> Vec<ToolSpec> {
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
                    "state": { "type": "string", "enum": ["waiting", "blocked"] },
                    "approach": { "type": "string", "description": "After a failed verification: one line of what you tried this time (remembered, so you don't repeat it)." }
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
            name: SET_CHECKS_TOOL.into(),
            description: "Say how completion will be verified, early (in your first wake): concrete checks Prism runs itself when you call finish. \
kind command: a shell command that must exit 0 in the work folder (expect: optional regex its output must match; timeout_secs ≤ 600). \
http: GET a public URL (status, default 200; expect: regex the text must match); for a local server use a command such as `curl -fsS`. \
file: a path in the work folder exists (expect: regex its text must match). judgement: what can't be checked mechanically (name says what the review should judge). \
Turn the done-when into checks; if there is none, derive them from the order yourself (never ask the person to confirm). Prefer a few strong checks over many weak ones. \
Changing them later needs a reason (each revision is kept and reviewed); never loosen a check just to pass it."
                .into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "checks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string", "description": "What it shows, in a few words." },
                                "kind": { "type": "string", "enum": ["command", "http", "file", "judgement"] },
                                "command": { "type": "string" },
                                "url": { "type": "string" },
                                "status": { "type": "integer" },
                                "path": { "type": "string" },
                                "expect": { "type": "string" },
                                "timeout_secs": { "type": "integer" }
                            },
                            "required": ["name", "kind"]
                        }
                    },
                    "reason": { "type": "string", "description": "Why the checks change (needed for any change after the first set)." }
                },
                "required": ["checks"]
            }),
        },
        ToolSpec {
            name: FINISH_TOOL.into(),
            description: "The standing order is done: end Keep working. Prism then runs your checks itself and an independent review looks at the work; only if both pass does the run end. \
If not, the result says what failed and you keep working on it (a repair attempt). summary goes to the room; evidence says how you verified the done-when condition. \
approach: after a failed attempt, one line of what you changed this time. answers: your answer to each issue of the last review you didn't fix, with a reason. \
Never finish because the budget is low or because you are tired of waiting; a pending, running or unchanged result is not completion."
                .into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "summary": { "type": "string" },
                    "evidence": { "type": "string" },
                    "approach": { "type": "string" },
                    "answers": { "type": "string" }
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

/// The system prompt section while a run is active (`chat`: a chat's agent).
pub fn system_section(run: &PersistentRun, chat: bool) -> String {
    if chat {
        return chat_section(run);
    }
    let done_when = run.done_when.as_deref().unwrap_or("not set: decide from the evidence, then finish");
    let deadline = parse(&run.deadline_at).map(local_long).unwrap_or_default();
    format!(
        "\n\n# Keep working\n\
The person switched this room to Keep working. You keep working toward their standing order for hours or days, in wakes, resting in between.\n\
Standing order:\n<order>\n{}\n</order>\nDone when: {done_when}\nDeadline: {deadline}\n\n\
How it works:\n\
- Each wake starts with a `[Wake …]` message from Prism, not from the person: the time, why you woke, the run's budget and what changed. Re-check the current state before acting on memory.\n\
- In your first wake, say how completion will be verified with `set_checks` (from the done-when, or from the order when there is none; don't ask the person). \
When the work is done, call `finish`: Prism runs the checks itself and an independent review looks at the work. A failure comes back as repair work: fix the cause, never loosen a check, and don't repeat an approach listed under 「Tried and failed」. \
Never finish because the budget is low or because you are stopping.\n\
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
- Only you set checks, rest, post, finish and schedule; members work through `assign` within your wake.\n",
        run.order.trim()
    )
}

/// A chat's section: the same rules, with its own plan and notes as memory.
fn chat_section(run: &PersistentRun) -> String {
    let done_when = run.done_when.as_deref().unwrap_or("not set: decide from the evidence, then finish");
    let deadline = parse(&run.deadline_at).map(local_long).unwrap_or_default();
    format!(
        "\n\n# Keep working\n\
The person switched this conversation to Keep working. You keep working toward their standing order for hours or days, in wakes, resting in between.\n\
Standing order:\n<order>\n{}\n</order>\nDone when: {done_when}\nDeadline: {deadline}\n\n\
How it works:\n\
- Each wake starts with a `[Wake …]` message from Prism, not from the person: the time, why you woke, the run's budget and what changed. Re-check the current state before acting on memory.\n\
- In your first wake, say how completion will be verified with `set_checks` (from the done-when, or from the order when there is none; don't ask the person). \
When the work is done, bring your plan up to date and call `finish`: Prism runs the checks itself and an independent review looks at the work. A failure comes back as repair work: fix the cause, never loosen a check, and don't repeat an approach listed under 「Tried and failed」. \
Never finish because the budget is low or because you are stopping.\n\
- When waiting is useful, call `rest` with a concrete next_check and the soonest time worth checking. Prefer watch_jobs (a background process ending, or printing watch_pattern) over guessing a time. \
Absent a cadence from the person, use 1–3 minutes for active near-term work and back off when progress is slow. Don't rest long while an earlier check is still due.\n\
- If you end a wake without `rest` or `finish`, Prism wakes you again soon. Wakes without progress back off, and three in a row pause the run, so rest deliberately.\n\
- Your memory across rests and context resets: keep your plan current with update_plan, and give `rest` short notes of where things stand (what you found, what is left). Both come back in your next wake.\n\
- During a wake your plain text is a private work note, folded away. Only `post` puts a message in the conversation. Post meaningful changes only (a result, a decision needed, a blocker); lead with the finding. \
Don't repeat an earlier post, question or approval request unless something changed or the person asked. Being woken is not a reason to post. When the person writes to you, answer them as usual (that reply is shown).\n\
- A pending, running, inconclusive or unchanged result is not completion. Don't invent early stopping points for monitoring the person asked for.\n\
- Classify each wake honestly: progress, a deliberate wait (rest with state waiting) or blocked (state blocked). The same blocker three times pauses the run, so ask the person (ask) and rest.\n\
- Persistence never widens what you may do. Anything new, out of scope or touching the outside world needs the person's approval. While they are away such steps wait as pending requests: keep working on what doesn't depend on them, or rest. An answer wakes you.\n\
- Before a rest longer than 30 minutes, stop background processes the wait doesn't depend on.\n",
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
pub fn wake_packet(id: &str, why: &WakeWhy, run: &PersistentRun, now: DateTime<Utc>, memory: Memory<'_>) -> String {
    let mut s = format!("[Wake {id}] {} · why: {}\n", local_long(now), why_words(why, run));
    s.push_str(&format!("Standing order: {}\n", run.order.trim()));
    s.push_str(&format!("Done when: {}\n", run.done_when.as_deref().unwrap_or("not set: decide from the evidence, then finish")));
    let started = parse(&run.started_at).unwrap_or(now);
    let deadline = parse(&run.deadline_at).unwrap_or(now);
    let b = run.budget;
    let sp = &run.spent;
    // The run's money: of its budget (and today's, where there is a per-day
    // cap), or none when the person chose no spending limit.
    let money = if b.no_spend_limit {
        format!("spent ${:.2} (no spending limit)", sp.cost_usd)
    } else if b.max_cost_per_day_usd > 0.0 {
        format!("spent ${:.2} of ${:.2} (today ${:.2} of ${:.2})", sp.cost_usd, b.max_cost_usd, sp.cost_today_usd, b.max_cost_per_day_usd)
    } else {
        format!("spent ${:.2} of ${:.2}", sp.cost_usd, b.max_cost_usd)
    };
    s.push_str(&format!(
        "Run: {} of {} · {money} · wake {} · worked {} min\n",
        dur((now - started).num_seconds()),
        dur((deadline - started).num_seconds()),
        sp.wakes_total,
        sp.active_secs / 60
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
    // How completion is verified, and what didn't work.
    if run.checks.is_empty() {
        s.push_str("Verification: not set yet. Call set_checks first: how Prism will check that the order is done.\n");
    } else {
        s.push_str(&format!("Verification (Prism runs these at finish):\n{}\n", super::verify::check_lines(&run.checks).join("\n")));
    }
    let tried = super::verify::tried_lines(run);
    if !tried.is_empty() {
        s.push_str(&format!("Tried and failed (don't repeat these):\n{}\n", tried.join("\n")));
        if let Some(r) = run.reviews.last().filter(|r| !r.passed && !r.issues.is_empty()) {
            s.push_str(&format!("Open review issues (fix, or answer with a reason in your next finish):\n{}\n", r.issues.iter().enumerate().map(|(i, x)| format!("{}. {x}", i + 1)).collect::<Vec<_>>().join("\n")));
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
    match memory {
        Memory::Group(plan) => {
            if let Some((rev, text)) = plan.filter(|(r, _)| *r > 0) {
                let excerpt = plan_excerpt(&text);
                s.push_str(&format!("Shared plan (revision {rev}), State and Next check (read the rest with group_plan):\n{excerpt}\n"));
            }
        }
        Memory::Chat(items) => {
            if !items.is_empty() {
                let mut lines = String::new();
                for it in items {
                    let mark = match it.status {
                        PlanStatus::Completed => "[done]",
                        PlanStatus::InProgress => "[now]",
                        PlanStatus::Pending => "[ ]",
                    };
                    lines.push_str(&format!("- {mark} {}\n", it.step.trim()));
                }
                s.push_str(&format!("Your plan (update_plan):\n{}\n", cut(lines.trim_end(), PLAN_CHARS)));
            }
            if !run.notes.trim().is_empty() {
                s.push_str(&format!("Your notes from your last rest:\n{}\n", cut(run.notes.trim(), PLAN_CHARS)));
            }
        }
    }
    s.push_str("Go on toward the order: rest, post or finish as needed.");
    s
}

fn cut(s: &str, n: usize) -> String {
    if s.chars().count() > n {
        format!("{}…", s.chars().take(n).collect::<String>())
    } else {
        s.to_string()
    }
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
    use prism_protocol::{PlanItem, PlanStatus};

    #[test]
    fn packet_carries_the_order_and_the_run() {
        let now = parse("2026-12-19T06:00:00Z").unwrap();
        let mut run = new_run("p1".into(), "Watch CI on PR #12", Some("CI is green"), Default::default(), now);
        run.spent.cost_usd = 1.84;
        let p = wake_packet("w3", &WakeWhy::CatchUp { missed: 26, since: fmt(now) }, &run, now, Memory::Group(Some((9, "# Plan\n\n## State\nwaiting\n\n## Decisions\nlots\n".into()))));
        assert!(p.starts_with("[Wake w3] "));
        assert!(prism_protocol::is_wake_text(&p));
        assert!(p.contains("Standing order: Watch CI on PR #12"));
        assert!(p.contains("Done when: CI is green"));
        assert!(p.contains("spent $1.84 of $10.00 · wake"), "no per-day cap, no today: {p}");
        let mut capped = run.clone();
        capped.budget.max_cost_per_day_usd = 3.0;
        let p2 = wake_packet("w3", &WakeWhy::Timer, &capped, now, Memory::Group(None));
        assert!(p2.contains("spent $1.84 of $10.00 (today $0.00 of $3.00)"), "{p2}");
        let mut open = run.clone();
        open.budget.no_spend_limit = true;
        let p3 = wake_packet("w3", &WakeWhy::Timer, &open, now, Memory::Group(None));
        assert!(p3.contains("spent $1.84 (no spending limit) · wake"), "{p3}");
        assert!(p.contains("26 check(s) were missed"));
        assert!(p.contains("## State\nwaiting"));
        assert!(!p.contains("lots"), "only the state sections");
        let sys = system_section(&run, false);
        assert!(sys.contains("Watch CI on PR #12") && sys.contains("`rest`") && sys.contains("group_plan"));
        assert_eq!(tool_specs(false).len(), 5);
        assert!(p.contains("Verification: not set yet"), "a run without checks is told to set them");
    }

    #[test]
    fn a_chat_remembers_with_its_plan_and_notes() {
        let now = parse("2026-12-19T06:00:00Z").unwrap();
        let mut run = new_run("p1".into(), "Watch status.txt", Some("it says done"), Default::default(), now);
        run.notes = "status.txt said 'running' at 14:02.".into();
        let plan = vec![
            PlanItem { step: "Read status.txt".into(), status: PlanStatus::Completed },
            PlanItem { step: "Wait for done".into(), status: PlanStatus::InProgress },
        ];
        let p = wake_packet("w2", &WakeWhy::Timer, &run, now, Memory::Chat(&plan));
        assert!(p.contains("- [done] Read status.txt\n- [now] Wait for done"), "{p}");
        assert!(p.contains("Your notes from your last rest:\nstatus.txt said 'running'"), "{p}");
        assert!(!p.contains("group_plan"));
        let sys = system_section(&run, true);
        assert!(sys.contains("this conversation") && sys.contains("update_plan") && !sys.contains("group_plan") && !sys.contains("assign"));
        let tools = tool_specs(true);
        let rest = tools.iter().find(|t| t.name == REST_TOOL).unwrap();
        assert!(rest.parameters["properties"]["notes"].is_object());
        assert!(tools.iter().find(|t| t.name == POST_TOOL).unwrap().description.contains("conversation"));
        assert!(tools.iter().find(|t| t.name == FINISH_TOOL).unwrap().description.contains("update_plan"));
        assert!(tool_specs(false).iter().find(|t| t.name == REST_TOOL).unwrap().parameters["properties"].get("notes").is_none());
    }
}

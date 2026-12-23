//! The assignment tree and its guards: who may hand what to whom, duplicate
//! and loop detection, failure streaks and per-run budgets. Pure logic on
//! [`GroupThread`] (no I/O, the clock is passed in) so every rule is tested
//! on its own. Modelled on OpenMausBot's `admit()` (see the research notes).

use chrono::{DateTime, Utc};
use prism_protocol::{
    AssignMode, AssignStatus, Assignment, GroupPause, GroupQuestion, GroupRun, GroupStatus, GroupThread, MemberKind,
    MemberStatus,
};

/// Deepest assignment: the lead is level 1, its members 2, their helpers 3.
pub const MAX_DEPTH: u8 = 3;
/// The same assignment (member + normalized brief) this many times in a run stops it.
pub const MAX_REPEATS: u32 = 3;
/// Failed assignments in a row that stop a run.
pub const MAX_FAILURES_IN_ROW: u32 = 5;
/// Requester id of work the person addressed to a member (`@Designer …`).
pub const USER: &str = "user";

/// One `assign` target, checked by [`admit`].
#[derive(Debug, Clone, Default)]
pub struct AssignRequest {
    pub call_id: String,
    /// Member id of who asks, or [`USER`].
    pub requester: String,
    /// The assignment the requester is working on (None: the lead's own turn, or the person).
    pub parent: Option<String>,
    /// Member id or name.
    pub to: String,
    pub brief: String,
    pub done_when: String,
    pub files: Vec<String>,
    pub mode: AssignMode,
    pub rework: bool,
    /// Id of an assignment whose question this answers.
    pub answers: Option<String>,
    /// A turn in the room (the member answers the conversation): never a
    /// duplicate of an earlier one, and never "already done".
    pub room: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Admit {
    /// A new assignment: run it.
    Run(String),
    /// The same work is already there (running or done): use it, don't redo it.
    Existing(String),
    /// Not allowed. `code` is stable (tests, UI); `message` is for the model.
    Refused { code: &'static str, message: String },
}

/// `Fix  the  Header.` → `fix the header`.
pub fn normalize_brief(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .trim_end_matches(['.', '!', '?', '。', '！', '？'])
        .to_string()
}

/// Whether a brief only thanks or approves ("thanks, great job", "辛苦了，做得很好！"):
/// no work in it, so sending it would cost a turn for nothing.
pub fn is_thanks(brief: &str) -> bool {
    const PHRASES: [&str; 22] = [
        "謝謝", "感謝", "多謝", "谢谢", "感谢", "辛苦", "做得很好", "做得好", "做得不錯", "很棒", "太棒", "很好", "不錯", "讚", "沒問題", "没问题", "核准", "通過", "通过", "收到", "好的", "完美",
    ];
    const THANKS: [&str; 18] =
        ["thanks", "thank", "thx", "great", "good", "nice", "perfect", "excellent", "awesome", "approved", "approve", "lgtm", "ok", "okay", "well", "done", "received", "acknowledged"];
    const FILLER: [&str; 24] =
        ["you", "your", "so", "much", "very", "job", "work", "it", "is", "all", "the", "a", "looks", "look", "for", "this", "that", "and", "to", "me", "s", "really", "everything", "team"];
    let mut t = brief.to_lowercase();
    let mut thanked = false;
    for p in PHRASES {
        if t.contains(p) {
            thanked = true;
            t = t.replace(p, " ");
        }
    }
    for w in t.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()) {
        if THANKS.contains(&w) {
            thanked = true;
        } else if !FILLER.contains(&w) {
            return false;
        }
    }
    // What is left of it in Chinese: particles ("了", "你的") at most.
    thanked && t.chars().filter(|c| !c.is_ascii() && c.is_alphanumeric()).count() <= 3
}

fn refuse(code: &'static str, message: impl Into<String>) -> Admit {
    Admit::Refused { code, message: message.into() }
}

fn parse_time(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc))
}

/// A new run starts (a message from the person): fresh counters.
pub fn start_run(g: &mut GroupThread, now: DateTime<Utc>) {
    let index = g.run.index + 1;
    g.run = GroupRun { index, started_at: now.to_rfc3339(), ..Default::default() };
}

fn pause(run: &mut GroupRun, reason: &str, message: String) {
    if run.paused.is_none() {
        run.paused = Some(GroupPause { reason: reason.into(), message });
    }
}

/// Check the step, cost and time budgets; pause the run when one is used up.
/// Returns true if the run is paused (now or before).
pub fn check_budgets(g: &mut GroupThread, now: DateTime<Utc>) -> bool {
    let b = g.group.budgets;
    let run = &mut g.run;
    if run.paused.is_some() {
        return true;
    }
    if run.steps >= b.max_steps {
        pause(run, "steps", format!("The group used its step budget for this run ({} model requests).", b.max_steps));
    } else if run.cost_usd >= b.max_cost_usd {
        pause(run, "cost", format!("The group used its cost budget for this run (${:.2} of ${:.2}).", run.cost_usd, b.max_cost_usd));
    } else if let Some(t0) = parse_time(&run.started_at) {
        let mins = (now - t0).num_seconds() as f64 / 60.0;
        if mins >= b.max_minutes as f64 {
            pause(run, "time", format!("The group used its time budget for this run ({} minutes).", b.max_minutes));
        }
    }
    run.paused.is_some()
}

/// One model request of the lead or a member, and what it cost.
/// Returns true if this pauses the run.
pub fn record_step(g: &mut GroupThread, cost_delta: f64, now: DateTime<Utc>) -> bool {
    let was = g.run.paused.is_some();
    g.run.steps += 1;
    if cost_delta.is_finite() && cost_delta > 0.0 {
        g.run.cost_usd += cost_delta;
    }
    check_budgets(g, now) && !was
}

pub fn find<'a>(g: &'a GroupThread, id: &str) -> Option<&'a Assignment> {
    g.assignments.iter().find(|a| a.id == id)
}

fn find_mut<'a>(g: &'a mut GroupThread, id: &str) -> Option<&'a mut Assignment> {
    g.assignments.iter_mut().find(|a| a.id == id)
}

/// Member ids above an assignment's worker: its requester chain (nearest first).
pub fn ancestors(g: &GroupThread, parent: Option<&str>, requester: &str) -> Vec<String> {
    let mut out = vec![requester.to_string()];
    let mut cur = parent.and_then(|p| find(g, p));
    while let Some(a) = cur {
        if !out.contains(&a.member) {
            out.push(a.member.clone());
        }
        if !out.contains(&a.requester) {
            out.push(a.requester.clone());
        }
        cur = a.parent.as_deref().and_then(|p| find(g, p));
    }
    out
}

/// Whether `ancestor` is `id` or one of its parents.
pub fn is_lineage(g: &GroupThread, ancestor: &str, id: &str) -> bool {
    let mut cur = find(g, id);
    while let Some(a) = cur {
        if a.id == ancestor {
            return true;
        }
        cur = a.parent.as_deref().and_then(|p| find(g, p));
    }
    false
}

/// Decide what to do with one `assign` target (see the module docs).
pub fn admit(g: &mut GroupThread, req: &AssignRequest, now: DateTime<Utc>) -> Admit {
    let Some(member) = g.group.member(&req.to).cloned() else {
        let ids: Vec<&str> = g.group.members.iter().map(|m| m.id.as_str()).collect();
        return refuse("unknown_member", format!("There is no member '{}'. Members: {}.", req.to, ids.join(", ")));
    };
    if let Some(p) = &g.run.paused {
        return refuse("paused", format!("The group run is paused: {} Don't assign more work; tell the user where things stand and what you need.", p.message));
    }
    if req.brief.trim().is_empty() {
        return refuse("empty_brief", "The brief is empty: say what the member should do.");
    }
    let parent = req.parent.as_deref().and_then(|p| find(g, p)).cloned();
    let depth = parent.as_ref().map(|p| p.depth + 1).unwrap_or(2);
    if req.requester == member.id {
        return refuse("self", "You can't assign work to yourself. Do it yourself.");
    }
    let chain = ancestors(g, req.parent.as_deref(), &req.requester);
    if chain.contains(&member.id) || (req.requester != USER && member.id == g.group.lead && req.requester != g.group.lead) {
        return refuse(
            "ancestor",
            format!("{} is above you in this assignment; results return to them automatically. Never assign work back up: finish your part and report.", member.name),
        );
    }
    if depth > MAX_DEPTH {
        return refuse("depth", format!("Assignments can go at most {MAX_DEPTH} levels deep (lead → member → helper). Do this part yourself or report back."));
    }
    let norm = normalize_brief(&req.brief);
    let run = g.run.index;
    let same: Vec<&Assignment> = g
        .assignments
        .iter()
        .filter(|a| !req.room && !a.room && a.run == run && a.member == member.id && a.status != AssignStatus::Refused && normalize_brief(&a.brief) == norm)
        .collect();
    // The same brief while it is still being worked on: wait for that one.
    if let Some(a) = same.iter().find(|a| !a.status.settled()) {
        return Admit::Existing(a.id.clone());
    }
    // The same brief, already done: return that result instead of redoing it.
    if !req.rework && req.answers.is_none() {
        if let Some(a) = same.iter().rev().find(|a| matches!(a.status, AssignStatus::Completed | AssignStatus::NeedsInput)) {
            return Admit::Existing(a.id.clone());
        }
    }
    if same.len() as u32 + 1 >= MAX_REPEATS {
        let message = format!(
            "{} was given the same assignment {MAX_REPEATS} times in this run. The group stopped so it doesn't go round in circles: tell the user what keeps repeating and ask how to go on.",
            member.name
        );
        pause(&mut g.run, "repeated", message.clone());
        return refuse("repeated", message);
    }
    if let Some(q) = &req.answers {
        match find(g, q) {
            Some(a) if a.member == member.id && a.status == AssignStatus::NeedsInput => {}
            _ => return refuse("bad_answer", format!("'{q}' is not an assignment of {} waiting for an answer.", member.name)),
        }
    } else if !req.rework && !req.room && req.mode == AssignMode::Work && req.done_when.trim().is_empty() && req.files.is_empty() && is_thanks(&req.brief) {
        let done = g.assignments.iter().rev().find(|a| {
            !a.room && a.run == run && a.member == member.id && a.requester == req.requester && a.status == AssignStatus::Completed && a.mode == AssignMode::Work
        });
        if let Some(a) = done {
            return refuse(
                "already_completed",
                format!(
                    "{} already finished work for you in this run ({}) and gets nothing to do from thanks or approval: don't send it as work. If something has to change or be made, say exactly what.",
                    member.name, a.id
                ),
            );
        }
    }
    if check_budgets(g, now) {
        let msg = g.run.paused.as_ref().map(|p| p.message.clone()).unwrap_or_default();
        return refuse("paused", format!("The group run is paused: {msg} Don't assign more work; tell the user where things stand."));
    }
    if g.run.assignments >= g.group.budgets.max_assignments {
        let message = format!("The group used its assignment budget for this run ({} assignments).", g.group.budgets.max_assignments);
        pause(&mut g.run, "assignments", message.clone());
        return refuse("paused", format!("The group run is paused: {message} Tell the user where things stand."));
    }
    if let Some(q) = &req.answers {
        let answer = req.brief.clone();
        if let Some(a) = find_mut(g, q) {
            if let Some(question) = a.question.as_mut() {
                question.answer = Some(answer);
            }
            a.status = AssignStatus::Completed;
        }
    }
    let id = format!("a{}", g.assignments.len() + 1);
    let mode = if member.kind == MemberKind::Image { AssignMode::Work } else { req.mode };
    g.assignments.push(Assignment {
        id: id.clone(),
        call_id: req.call_id.clone(),
        member: member.id.clone(),
        requester: req.requester.clone(),
        parent: req.parent.clone(),
        depth,
        run,
        brief: req.brief.trim().to_string(),
        done_when: req.done_when.trim().to_string(),
        files: req.files.clone(),
        mode,
        rework: req.rework,
        room: req.room,
        status: AssignStatus::Queued,
        result: None,
        images: vec![],
        refs_used: None,
        merge: None,
        error: None,
        question: None,
        started_at: now.to_rfc3339(),
        duration_ms: 0,
    });
    g.run.assignments += 1;
    Admit::Run(id)
}

/// Whether the assignment runs without changing anything.
pub fn read_only(g: &GroupThread, id: &str) -> bool {
    let Some(a) = find(g, id) else { return true };
    let member = g.group.member(&a.member);
    a.mode == AssignMode::Consult || member.map(|m| m.read_only()).unwrap_or(true)
}

/// Whether a writer assignment may start: only one writer at a time, except
/// that a writer's own helpers may write while it waits for them.
pub fn writer_may_start(g: &GroupThread, holder: Option<&str>, id: &str) -> bool {
    match holder {
        None => true,
        Some(h) => h == id || is_lineage(g, h, id),
    }
}

pub fn mark_running(g: &mut GroupThread, id: &str, now: DateTime<Utc>) {
    if let Some(a) = find_mut(g, id) {
        a.status = AssignStatus::Running;
        a.started_at = now.to_rfc3339();
    }
}

/// How an assignment ended.
#[derive(Debug, Clone, Default)]
pub struct Outcome {
    pub status: AssignStatus,
    pub result: Option<String>,
    pub images: Vec<String>,
    pub error: Option<String>,
    pub question: Option<GroupQuestion>,
    pub duration_ms: u64,
}

/// Record an assignment's end. Returns true if this pauses the run (failure streak).
pub fn finish(g: &mut GroupThread, id: &str, out: Outcome) -> bool {
    let failed = matches!(out.status, AssignStatus::Failed);
    let succeeded = matches!(out.status, AssignStatus::Completed | AssignStatus::NeedsInput);
    let Some(a) = find_mut(g, id) else { return false };
    a.status = out.status;
    a.result = out.result;
    a.images = out.images;
    a.error = out.error;
    if out.question.is_some() {
        a.question = out.question;
    }
    a.duration_ms = out.duration_ms;
    let run = &mut g.run;
    if failed {
        run.failures_in_row += 1;
        if run.failures_in_row >= MAX_FAILURES_IN_ROW && run.paused.is_none() {
            pause(run, "failures", format!("{MAX_FAILURES_IN_ROW} assignments failed in a row. The group stopped: tell the user what keeps failing."));
            return true;
        }
    } else if succeeded {
        run.failures_in_row = 0;
    }
    false
}

/// Snapshot for the UI.
pub fn status(g: &GroupThread) -> GroupStatus {
    let run = g.run.index;
    let current: Vec<_> = g.assignments.iter().filter(|a| a.run == run).cloned().collect();
    let members = g
        .group
        .members
        .iter()
        .map(|m| {
            let mine: Vec<&prism_protocol::Assignment> = current.iter().filter(|a| a.member == m.id).collect();
            let live = mine.iter().rev().find(|a| !a.status.settled());
            let (state, assignment) = match live {
                Some(a) if a.status == AssignStatus::Queued => ("queued", Some(a.id.clone())),
                Some(a) if a.question.as_ref().is_some_and(|q| q.answer.is_none()) => ("waiting", Some(a.id.clone())),
                Some(a) => ("working", Some(a.id.clone())),
                None => match mine.last() {
                    Some(a) if a.status == AssignStatus::Completed => ("done", Some(a.id.clone())),
                    Some(a) if a.status == AssignStatus::NeedsInput => ("waiting", Some(a.id.clone())),
                    Some(a) if a.status == AssignStatus::Failed => ("failed", Some(a.id.clone())),
                    _ => ("idle", None),
                },
            };
            MemberStatus { id: m.id.clone(), state: state.into(), assignment }
        })
        .collect();
    GroupStatus { group: g.group.clone(), members, run: g.run.clone(), assignments: current, plan_revision: g.plan_revision }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism_protocol::{Group, GroupBudgets, GroupMember, MemberPermission};

    fn m(id: &str, kind: MemberKind, permission: MemberPermission) -> GroupMember {
        GroupMember { id: id.into(), name: id.to_uppercase(), title: String::new(), color: String::new(), persona: String::new(), provider: "p".into(), model: "m".into(), kind, permission, can_assign: true, output_dir: None, image_size: None }
    }

    fn thread(budgets: GroupBudgets) -> GroupThread {
        let mut g = GroupThread::new(Group {
            id: "g".into(),
            name: "G".into(),
            description: String::new(),
            icon: String::new(),
            members: vec![
                m("lead", MemberKind::Chat, MemberPermission::Writer),
                m("coder", MemberKind::Chat, MemberPermission::Writer),
                m("helper", MemberKind::Chat, MemberPermission::Writer),
                m("extra", MemberKind::Chat, MemberPermission::Writer),
                m("rev", MemberKind::Chat, MemberPermission::Reviewer),
                m("art", MemberKind::Image, MemberPermission::Writer),
            ],
            lead: "lead".into(),
            approval_policy: Default::default(),
            budgets,
            reply: Default::default(),
            folder: None,
            persistent: None,
            created_at: String::new(),
            updated_at: String::new(),
        });
        start_run(&mut g, now());
        g
    }

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-15T10:00:00Z").unwrap().with_timezone(&Utc)
    }

    fn req(from: &str, parent: Option<&str>, to: &str, brief: &str) -> AssignRequest {
        AssignRequest { call_id: "c".into(), requester: from.into(), parent: parent.map(str::to_string), to: to.into(), brief: brief.into(), ..Default::default() }
    }

    fn run_id(a: Admit) -> String {
        match a {
            Admit::Run(id) => id,
            other => panic!("expected Run, got {other:?}"),
        }
    }

    fn code(a: Admit) -> &'static str {
        match a {
            Admit::Refused { code, .. } => code,
            other => panic!("expected Refused, got {other:?}"),
        }
    }

    fn done(g: &mut GroupThread, id: &str) {
        finish(g, id, Outcome { status: AssignStatus::Completed, result: Some(format!("result of {id}")), ..Default::default() });
    }

    #[test]
    fn depth_is_at_most_three() {
        let mut g = thread(GroupBudgets::default());
        let a1 = run_id(admit(&mut g, &req("lead", None, "coder", "build"), now()));
        assert_eq!(find(&g, &a1).unwrap().depth, 2);
        let a2 = run_id(admit(&mut g, &req("coder", Some(&a1), "helper", "part"), now()));
        assert_eq!(find(&g, &a2).unwrap().depth, 3);
        assert_eq!(code(admit(&mut g, &req("helper", Some(&a2), "extra", "deeper"), now())), "depth");
    }

    #[test]
    fn work_never_goes_back_up() {
        let mut g = thread(GroupBudgets::default());
        let a1 = run_id(admit(&mut g, &req("lead", None, "coder", "build"), now()));
        assert_eq!(code(admit(&mut g, &req("coder", Some(&a1), "lead", "check this"), now())), "ancestor");
        let a2 = run_id(admit(&mut g, &req("coder", Some(&a1), "helper", "part"), now()));
        assert_eq!(code(admit(&mut g, &req("helper", Some(&a2), "coder", "your turn"), now())), "ancestor");
        assert_eq!(code(admit(&mut g, &req("helper", Some(&a2), "lead", "boss"), now())), "ancestor");
        assert_eq!(code(admit(&mut g, &req("coder", Some(&a1), "coder", "me"), now())), "self");
        assert_eq!(code(admit(&mut g, &req("lead", None, "nobody", "x"), now())), "unknown_member");
    }

    #[test]
    fn identical_brief_returns_the_existing_assignment() {
        let mut g = thread(GroupBudgets::default());
        let a1 = run_id(admit(&mut g, &req("lead", None, "rev", "Review the header."), now()));
        // Still running: the same one.
        assert_eq!(admit(&mut g, &req("lead", None, "rev", "review   the header"), now()), Admit::Existing(a1.clone()));
        done(&mut g, &a1);
        // Done: its result, not a rerun.
        assert_eq!(admit(&mut g, &req("lead", None, "rev", "Review the header"), now()), Admit::Existing(a1.clone()));
        assert_eq!(g.run.assignments, 1, "duplicates don't count");
    }

    #[test]
    fn thanks_are_no_work_but_new_work_is() {
        let mut g = thread(GroupBudgets::default());
        let a1 = run_id(admit(&mut g, &req("lead", None, "coder", "build the page"), now()));
        done(&mut g, &a1);
        assert_eq!(code(admit(&mut g, &req("lead", None, "coder", "thanks, great job"), now())), "already_completed");
        // Another piece of work is just that, without a flag.
        let a2 = run_id(admit(&mut g, &req("lead", None, "coder", "write the contact form"), now()));
        done(&mut g, &a2);
        // Consult mode is fine (it changes nothing).
        let mut consult = req("lead", None, "coder", "what do you think of the colors?");
        consult.mode = AssignMode::Consult;
        assert!(matches!(admit(&mut g, &consult, now()), Admit::Run(_)));
        let mut fix = req("lead", None, "coder", "the button overlaps the title: fix it");
        fix.rework = true;
        assert!(matches!(admit(&mut g, &fix, now()), Admit::Run(_)));
        // Another requester may still give it work.
        assert!(matches!(admit(&mut g, &req(USER, None, "coder", "add a footer"), now()), Admit::Run(_)));
    }

    #[test]
    fn only_words_of_thanks_are_thanks() {
        for t in ["thanks, great job", "Thank you so much!", "LGTM, approved.", "謝謝，辛苦了！", "做得很好，感謝你", "OK 沒問題"] {
            assert!(is_thanks(t), "{t}");
        }
        for t in ["", "the", "good, now fix the footer", "謝謝，再把頁尾改成藍色", "Approve the pull request 12", "檢查登入是否通過測試", "做一個很棒的首頁", "write a thank-you page", "把按鈕改大"] {
            assert!(!is_thanks(t), "{t}");
        }
    }

    #[test]
    fn room_turns_are_never_duplicates() {
        let mut g = thread(GroupBudgets::default());
        let room = |brief: &str| AssignRequest { room: true, ..req(USER, None, "coder", brief) };
        let a1 = run_id(admit(&mut g, &room("what do you think?"), now()));
        done(&mut g, &a1);
        // The same words again are a new turn in the conversation, not old work.
        let a2 = run_id(admit(&mut g, &room("what do you think?"), now()));
        assert_ne!(a1, a2);
        assert!(find(&g, &a2).unwrap().room);
        done(&mut g, &a2);
        assert!(matches!(admit(&mut g, &room("and now?"), now()), Admit::Run(_)));
    }

    #[test]
    fn the_same_assignment_three_times_stops_the_run() {
        let mut g = thread(GroupBudgets::default());
        let mut r = req("lead", None, "coder", "fix the build");
        r.rework = true;
        let a1 = run_id(admit(&mut g, &r, now()));
        finish(&mut g, &a1, Outcome { status: AssignStatus::Failed, error: Some("x".into()), ..Default::default() });
        let a2 = run_id(admit(&mut g, &r, now()));
        done(&mut g, &a2);
        assert_eq!(code(admit(&mut g, &r, now())), "repeated");
        assert_eq!(g.run.paused.as_ref().unwrap().reason, "repeated");
        // Paused: nothing else runs either.
        assert_eq!(code(admit(&mut g, &req("lead", None, "rev", "other"), now())), "paused");
        // The next message from the person starts a fresh run.
        start_run(&mut g, now());
        assert!(matches!(admit(&mut g, &r, now()), Admit::Run(_)));
    }

    #[test]
    fn five_failures_in_a_row_stop_the_run() {
        let mut g = thread(GroupBudgets::default());
        for i in 0..4 {
            let id = run_id(admit(&mut g, &req("lead", None, "coder", &format!("try {i}")), now()));
            assert!(!finish(&mut g, &id, Outcome { status: AssignStatus::Failed, ..Default::default() }));
        }
        let ok = run_id(admit(&mut g, &req("lead", None, "rev", "look"), now()));
        done(&mut g, &ok);
        assert_eq!(g.run.failures_in_row, 0, "a success ends the streak");
        let mut stopped = false;
        for i in 0..5 {
            let id = run_id(admit(&mut g, &req("lead", None, "helper", &format!("again {i}")), now()));
            stopped = finish(&mut g, &id, Outcome { status: AssignStatus::Failed, ..Default::default() });
        }
        assert!(stopped);
        assert_eq!(g.run.paused.as_ref().unwrap().reason, "failures");
    }

    #[test]
    fn budgets_pause_the_run() {
        // Assignments.
        let mut g = thread(GroupBudgets { max_assignments: 2, ..Default::default() });
        run_id(admit(&mut g, &req("lead", None, "coder", "a"), now()));
        run_id(admit(&mut g, &req("lead", None, "rev", "b"), now()));
        assert_eq!(code(admit(&mut g, &req("lead", None, "helper", "c"), now())), "paused");
        assert_eq!(g.run.paused.as_ref().unwrap().reason, "assignments");

        // Steps.
        let mut g = thread(GroupBudgets { max_steps: 3, ..Default::default() });
        assert!(!record_step(&mut g, 0.0, now()));
        assert!(!record_step(&mut g, 0.0, now()));
        assert!(record_step(&mut g, 0.0, now()), "the third step uses the budget up");
        assert!(!record_step(&mut g, 0.0, now()), "already paused: not newly");
        assert_eq!(g.run.paused.as_ref().unwrap().reason, "steps");
        assert_eq!(code(admit(&mut g, &req("lead", None, "coder", "a"), now())), "paused");

        // Cost (from the usage accounting).
        let mut g = thread(GroupBudgets { max_cost_usd: 1.0, ..Default::default() });
        record_step(&mut g, 0.6, now());
        assert!(g.run.paused.is_none());
        assert!(record_step(&mut g, 0.5, now()));
        let p = g.run.paused.clone().unwrap();
        assert_eq!(p.reason, "cost");
        assert!(p.message.contains("$1.10 of $1.00"), "{}", p.message);

        // Wall time.
        let mut g = thread(GroupBudgets { max_minutes: 10, ..Default::default() });
        let later = now() + chrono::Duration::minutes(11);
        assert_eq!(code(admit(&mut g, &req("lead", None, "coder", "a"), later)), "paused");
        assert_eq!(g.run.paused.as_ref().unwrap().reason, "time");
    }

    #[test]
    fn one_writer_at_a_time_and_read_only_runs() {
        let mut g = thread(GroupBudgets::default());
        let w = run_id(admit(&mut g, &req("lead", None, "coder", "write"), now()));
        let r = run_id(admit(&mut g, &req("lead", None, "rev", "review"), now()));
        let mut c = req("lead", None, "helper", "opinion?");
        c.mode = AssignMode::Consult;
        let c = run_id(admit(&mut g, &c, now()));
        assert!(!read_only(&g, &w));
        assert!(read_only(&g, &r), "reviewers are read-only");
        assert!(read_only(&g, &c), "consult is read-only");
        let w2 = run_id(admit(&mut g, &req("lead", None, "extra", "write too"), now()));
        assert!(writer_may_start(&g, None, &w2));
        assert!(!writer_may_start(&g, Some(&w), &w2), "another writer waits");
        let helper = run_id(admit(&mut g, &req("coder", Some(&w), "helper", "help write"), now()));
        assert!(writer_may_start(&g, Some(&w), &helper), "the writer's own helper may write");
    }

    #[test]
    fn answering_a_question() {
        let mut g = thread(GroupBudgets::default());
        let a1 = run_id(admit(&mut g, &req("lead", None, "coder", "build"), now()));
        let q = GroupQuestion { question: "which port?".into(), category: prism_protocol::AskCategory::Other, default: "3000".into(), from: "coder".into(), answer: None, items: vec![] };
        finish(&mut g, &a1, Outcome { status: AssignStatus::NeedsInput, question: Some(q), ..Default::default() });
        assert_eq!(status(&g).members.iter().find(|m| m.id == "coder").unwrap().state, "waiting");
        let mut ans = req("lead", None, "coder", "use 8080");
        ans.answers = Some(a1.clone());
        assert!(matches!(admit(&mut g, &ans, now()), Admit::Run(_)));
        assert_eq!(find(&g, &a1).unwrap().question.as_ref().unwrap().answer.as_deref(), Some("use 8080"));
        let mut bad = req("lead", None, "rev", "x");
        bad.answers = Some(a1);
        assert_eq!(code(admit(&mut g, &bad, now())), "bad_answer");
    }
}

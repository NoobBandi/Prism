//! Keep working verifies its own work (the thread's side; the rules are in
//! `persistent::verify`): `set_checks` records how completion is checked, and
//! `finish` makes Prism run the mechanical checks itself — commands through
//! the same approval gate and sandbox as the model's own calls, HTTP under
//! web_fetch's network rules — then has a fresh-context, read-only reviewer
//! look at the work. A failure is the finish's result: the run goes on as a
//! repair attempt, remembered on the run.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use prism_protocol::{AgentMode, ApprovalKind, AttemptStage, CheckKind, CheckResult, MemberKind, MemberPermission, NotifyKind, PersistentRun, ReviewRound, RunCheck, RunStatus, Verification, VerifyState};
use serde_json::{json, Value};

use super::subagent::{final_report, ChildJob, ChildSpec, ChildWork, NoHooks, SubagentRole, Wrap};
use super::turn::{Call, Gate};
use super::{new_id, new_record, Cancelled, Thread};
use crate::persistent::{self as ps, verify as vf};
use crate::tools::{Tool, ToolOutput};

/// Characters of the run's diff a reviewer is given.
const DIFF_CHARS: usize = 14_000;
/// Characters of a page an HTTP check keeps.
const PAGE_CHARS: usize = 4000;
/// Most bytes of a file a file check reads.
const FILE_BYTES: u64 = 1_048_576;

const REVIEWER_INSTRUCTIONS: &str = "You review another agent's work before it is declared done. You have fresh context and you never change anything: \
read the files to confirm what the summary claims, and judge only from what you see. Be concrete and brief.";

fn str_arg(args: &Value, k: &str) -> String {
    args.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("").to_string()
}

fn failed(detail: impl Into<String>, output: impl Into<String>) -> CheckResult {
    CheckResult { passed: false, at: String::new(), detail: detail.into(), output: vf::tail(&output.into()), pending: false }
}

/// The text matches the check's `expect`, when it has one.
fn matches(expect: &Option<String>, text: &str) -> bool {
    match expect {
        Some(e) => regex::Regex::new(e).map(|r| r.is_match(text)).unwrap_or(false),
        None => true,
    }
}

/// What came back from a review.
enum Review {
    Verdict(vf::Verdict, String),
    Unavailable(String),
}

impl Thread {
    // ── set_checks ───────────────────────────────────────────────────────

    pub(super) fn tool_set_checks(&mut self, args: &Value) -> ToolOutput {
        let list = args.get("checks").unwrap_or(&Value::Null);
        // No checks at all in place of mechanical ones: say what is needed instead.
        if list.as_array().is_some_and(|a| a.is_empty()) && self.with_run(|r| r.checks.iter().any(|c| c.kind.mechanical())).unwrap_or(false) {
            return ToolOutput::err("Removing every mechanical check needs a judgement check in its place: what the review should judge instead.");
        }
        let checks = match vf::parse_checks(list) {
            Ok(c) => c,
            Err(e) => return ToolOutput::err(e),
        };
        let reason = str_arg(args, "reason");
        let now = self.clock_now();
        match self.with_run(|r| vf::set_checks(r, checks, &reason, now)) {
            Some(Ok(rev)) => {
                let lines = self.with_run(|r| vf::check_lines(&r.checks)).unwrap_or_default();
                ToolOutput::ok(format!(
                    "Checks set (revision {rev}). Prism runs the mechanical ones itself when you call finish, then an independent review; you don't need to run them for it.\n{}",
                    lines.join("\n")
                ))
            }
            Some(Err(e)) => ToolOutput::err(e),
            None => ToolOutput::err("Keep working is not on."),
        }
    }

    // ── finish ───────────────────────────────────────────────────────────

    fn set_verify(&mut self, state: Option<VerifyState>) {
        self.with_run(|r| r.verify = state);
        self.emit_persistent();
    }

    /// `finish`: run the checks, then the review; finish only when they pass.
    pub(super) async fn tool_finish(&mut self, call: &Call) -> Result<ToolOutput, Cancelled> {
        let args = &call.args;
        let summary = str_arg(args, "summary");
        let evidence = str_arg(args, "evidence");
        let approach = str_arg(args, "approach");
        let answers = str_arg(args, "answers");
        if summary.is_empty() {
            return Ok(ToolOutput::err("finish needs a summary."));
        }
        let Some(run) = self.with_run(|r| r.clone()) else { return Ok(ToolOutput::err("Keep working is not on.")) };
        if run.done_when.is_some() && evidence.is_empty() {
            return Ok(ToolOutput::err("The person set a done-when condition: say how you verified it (evidence), or keep working."));
        }
        if run.checks.is_empty() {
            return Ok(ToolOutput::err(
                "Say how completion is verified first: call set_checks with concrete checks (a command that must pass, an http check, a file check, or a judgement for what can't be checked mechanically), then finish again. Prism runs them itself.",
            ));
        }

        // 1. The mechanical checks, run by Prism.
        self.set_verify(Some(VerifyState::Checking));
        let mut results: Vec<(RunCheck, CheckResult)> = Vec::new();
        for c in run.checks.iter().filter(|c| c.kind.mechanical()) {
            let mut res = self.run_check(call, c).await?;
            res.at = ps::fmt(self.clock_now());
            results.push((c.clone(), res));
        }
        let now = self.clock_now();
        self.with_run(|r| {
            for (c, res) in &results {
                if let Some(x) = r.checks.iter_mut().find(|x| x.id == c.id) {
                    x.last = Some(res.clone());
                }
            }
        });
        let bad: Vec<&(RunCheck, CheckResult)> = results.iter().filter(|(_, r)| !r.passed && !r.pending).collect();
        if !bad.is_empty() {
            return Ok(self.checks_failed(&results, &bad, &approach, now));
        }
        if let Some((c, r)) = results.iter().find(|(_, r)| r.pending) {
            self.set_verify(None);
            return Ok(ToolOutput::err(format!(
                "Not finished: check {} ({}) is {}. It waits like any request: keep working on what doesn't depend on it, or rest; finish again after the answer.",
                c.id, c.name, r.detail
            )));
        }

        // 2. The independent review.
        let mechanical = run.checks.iter().any(|c| c.kind.mechanical());
        let round = run.reviews.len() as u32 + 1;
        let last_issues = run.reviews.last().filter(|v| !v.passed && v.unavailable.is_none()).map(|v| v.issues.clone()).unwrap_or_default();
        let mut verification = Verification { rounds: run.reviews.len() as u32, ..Default::default() };
        if vf::deadline_near(&run, now) {
            if !mechanical {
                self.set_verify(None);
                return Ok(ToolOutput::err("Not finished: the deadline is near and only a review can verify this run (it has no mechanical check), and it hasn't passed. Rest or ask the person."));
            }
            verification.unresolved = last_issues;
            verification.note = Some("the deadline was near: not reviewed again".into());
        } else {
            self.set_verify(Some(VerifyState::Reviewing));
            let (by, review) = self.run_review(call, &summary, &evidence, &answers).await?;
            let at = ps::fmt(self.clock_now());
            match review {
                Review::Verdict(vf::Verdict::Pass, _) => {
                    self.with_run(|r| r.reviews.push(ReviewRound { n: round, at, passed: true, issues: vec![], by, unavailable: None }));
                    verification.reviewed = true;
                }
                Review::Verdict(vf::Verdict::Issues(issues), _) => {
                    self.with_run(|r| r.reviews.push(ReviewRound { n: round, at, passed: false, issues: issues.clone(), by, unavailable: None }));
                    if round < vf::MAX_REVIEW_ROUNDS || !mechanical {
                        return Ok(self.review_failed(round, &issues, &approach, mechanical));
                    }
                    // The last round: the run finishes with them listed.
                    verification.unresolved = issues;
                }
                Review::Verdict(vf::Verdict::Unclear, report) => {
                    let why = format!("the reviewer gave no verdict: {}", report.chars().take(160).collect::<String>());
                    if let Some(out) = self.review_unavailable(round, at, by, why.clone(), mechanical) {
                        return Ok(out);
                    }
                    verification.note = Some(why);
                }
                Review::Unavailable(why) => {
                    if let Some(out) = self.review_unavailable(round, at, by, why.clone(), mechanical) {
                        return Ok(out);
                    }
                    verification.note = Some(format!("review unavailable: {why}"));
                }
            }
            verification.rounds = round;
        }

        // 3. Done.
        let now = self.clock_now();
        let fin = self.with_run(|r| {
            verification.checks = r.checks.clone();
            verification.repairs = r.attempts.len() as u32;
            r.verify = Some(VerifyState::Verified);
            r.status = RunStatus::Done;
            r.rest = None;
            r.finished = Some(prism_protocol::RunFinish { summary: summary.clone(), evidence: evidence.clone(), at: ps::fmt(now), verification: Some(verification.clone()) });
            verification.clone()
        });
        if let Some(w) = self.wake.as_mut() {
            w.finished = true;
        }
        self.persist_notice("done");
        self.persist_notify(NotifyKind::Done, &summary);
        let fin = fin.unwrap_or_default();
        let passed = fin.checks.iter().filter(|c| c.last.as_ref().is_some_and(|r| r.passed)).count();
        let review = if fin.reviewed {
            "the review passed".to_string()
        } else if !fin.unresolved.is_empty() {
            format!("{} review issue(s) are listed as unresolved", fin.unresolved.len())
        } else {
            fin.note.clone().unwrap_or_else(|| "not reviewed".into())
        };
        Ok(ToolOutput::ok(format!("Verified: {passed} check(s) passed; {review}. Keep working is finished. This wake ends now.")))
    }

    /// Some checks failed: a repair attempt (or, the same failure too often, a blocker and a pause).
    fn checks_failed(&mut self, results: &[(RunCheck, CheckResult)], bad: &[&(RunCheck, CheckResult)], approach: &str, now: chrono::DateTime<chrono::Utc>) -> ToolOutput {
        let lines: Vec<String> = bad.iter().map(|(c, r)| vf::failure_line(c, r)).collect();
        let sig = vf::signature(&bad[0].0, &bad[0].1);
        let (same, repairs, tried) = self
            .with_run(|r| {
                vf::record_attempt(r, AttemptStage::Checks, &lines.join("\n"), &sig, approach, now);
                let repairs = vf::repairs(r);
                r.verify = Some(VerifyState::Repairing { attempt: repairs });
                (vf::same_failures(r), repairs, vf::tried_lines(r))
            })
            .unwrap_or((0, 0, vec![]));
        if same >= vf::SAME_FAILURE_LIMIT {
            return self.blocked_on_repeats();
        }
        self.emit_persistent();
        let details: Vec<String> = bad.iter().map(|(c, r)| format!("✗ {} {} — {}{}", c.id, c.name, r.detail, if r.output.is_empty() { String::new() } else { format!("\n{}", r.output) })).collect();
        let passed: Vec<String> = results.iter().filter(|(_, r)| r.passed).map(|(c, _)| format!("✓ {} {}", c.id, c.name)).collect();
        ToolOutput::err(format!(
            "Not finished: Prism ran your checks and {} of {} failed.\n{}{}\n\nThis is repair attempt {repairs}. Fix the cause (never loosen a check to pass it), then finish again with `approach`: one line of what you changed.\nTried and failed so far:\n{}",
            bad.len(),
            results.len(),
            details.join("\n"),
            if passed.is_empty() { String::new() } else { format!("\n{}", passed.join("\n")) },
            tried.join("\n")
        ))
    }

    /// The review found issues: fix them (a judgement-only run can't finish
    /// with them listed; after its last round it is blocked).
    fn review_failed(&mut self, round: u32, issues: &[String], approach: &str, mechanical: bool) -> ToolOutput {
        let now = self.clock_now();
        let list: Vec<String> = issues.iter().enumerate().map(|(i, x)| format!("{}. {x}", i + 1)).collect();
        self.with_run(|r| {
            vf::record_attempt(r, AttemptStage::Review, &format!("review round {round}: {} issue(s)\n{}", issues.len(), list.join("\n")), &format!("review:{round}"), approach, now);
            r.verify = Some(VerifyState::Fixing { issues: issues.len() as u32 });
        });
        if !mechanical && round >= vf::MAX_REVIEW_ROUNDS {
            return self.blocked("The review still has issues after its last round, and nothing else can verify this run.");
        }
        self.emit_persistent();
        let left = vf::MAX_REVIEW_ROUNDS.saturating_sub(round);
        ToolOutput::err(format!(
            "Not finished: the independent review (round {round} of {}) found {} issue(s):\n{}\n\nFix each one, or answer it with a reason in your next finish (`answers`), then finish again.{}",
            vf::MAX_REVIEW_ROUNDS,
            issues.len(),
            list.join("\n"),
            if mechanical && left == 1 { " After the next round the run finishes with whatever issues are left listed as unresolved." } else { "" }
        ))
    }

    /// The reviewer failed: a run with mechanical checks finishes with a note
    /// (None); a judgement-only one can't (the result to give).
    fn review_unavailable(&mut self, round: u32, at: String, by: String, why: String, mechanical: bool) -> Option<ToolOutput> {
        self.with_run(|r| r.reviews.push(ReviewRound { n: round, at, passed: false, issues: vec![], by, unavailable: Some(why.clone()) }));
        if mechanical {
            return None;
        }
        self.set_verify(None);
        Some(ToolOutput::err(format!("Not finished: the review couldn't be done ({why}), and only a review can verify this run. Try finishing again later.")))
    }

    /// The same check failure three times in a row: post what is going on,
    /// tell the person, pause (the guard for being stuck).
    fn blocked_on_repeats(&mut self) -> ToolOutput {
        self.blocked(&format!("The same check failed {} times in a row.", vf::SAME_FAILURE_LIMIT))
    }

    fn blocked(&mut self, why: &str) -> ToolOutput {
        let now = self.clock_now();
        let text = self.with_run(|r| {
            let b = vf::blocker(r, now);
            let text = b.text.clone();
            r.blocker = Some(b);
            text
        });
        let text = text.unwrap_or_default();
        self.persist_notice("blocker");
        self.persist_notify(NotifyKind::NeedsYou, &text);
        self.with_run(|r| ps::pause(r, "blocked", format!("{why} Prism posted what it tried."), now));
        self.persist_notice("paused:blocked");
        self.emit_persistent();
        self.save();
        ToolOutput::err(format!("Not finished, and the run is paused: {why} Prism posted a summary for the person (what you're trying, what was tried, where it fails). Stop here; the person will look."))
    }

    // ── one check ────────────────────────────────────────────────────────

    async fn run_check(&mut self, call: &Call, check: &RunCheck) -> Result<CheckResult, Cancelled> {
        Ok(match &check.kind {
            CheckKind::Command { command, expect, timeout_secs } => self.check_command(call, command, expect, *timeout_secs).await?,
            CheckKind::Http { url, status, expect } => self.check_http(call, url, status.unwrap_or(200), expect).await?,
            CheckKind::File { path, expect } => self.check_file(path, expect),
            CheckKind::Judgement => failed("not run (judgement)", ""),
        })
    }

    /// The approval gate's answer, as a check result when it says no.
    async fn gate_check(&mut self, call: &Call, name: &str, args: Value, kind: &ApprovalKind) -> Result<Option<CheckResult>, Cancelled> {
        let gated = Call { id: call.id.clone(), name: name.into(), args, invalid: None };
        Ok(match self.approve(&gated, kind).await? {
            Gate::Allowed(_) => None,
            Gate::Refused(why) => Some(failed(format!("refused by policy: {why}"), "")),
            Gate::Denied(_) => Some(failed("you denied running it", "")),
            Gate::Queued(out) => {
                let id = regex::Regex::new(r"request (r\d+)").ok().and_then(|re| re.captures(&out.content).map(|c| c[1].to_string())).unwrap_or_default();
                Some(CheckResult { passed: false, at: String::new(), detail: format!("waiting for your approval{}", if id.is_empty() { String::new() } else { format!(" ({id})") }), output: String::new(), pending: true })
            }
        })
    }

    /// A command check: through the approval gate and the sandbox, like the
    /// model's own shell calls; its time bounded; never moved to the background.
    async fn check_command(&mut self, call: &Call, command: &str, expect: &Option<String>, timeout: Option<u32>) -> Result<CheckResult, Cancelled> {
        let Some(tool) = self.tools.get("shell") else { return Ok(failed("no shell here to run it", "")) };
        let secs = timeout.unwrap_or(vf::DEFAULT_TIMEOUT_SECS).clamp(1, vf::MAX_TIMEOUT_SECS);
        let args = json!({ "command": command, "timeout_secs": secs });
        let mut ctx = self.tool_context();
        ctx.background = None;
        let kind = {
            let (t, a, c) = (tool.clone(), args.clone(), ctx.clone());
            match self.drive(async move { t.describe(&a, &c).await }).await? {
                Ok(k) => k,
                Err(e) => return Ok(failed(format!("couldn't run it: {e}"), "")),
            }
        };
        if let Some(no) = self.gate_check(call, "shell", args.clone(), &kind).await? {
            return Ok(no);
        }
        let sandbox = match &kind {
            ApprovalKind::Command { command, .. } if !self.session.allows_unsandboxed(command, &self.config.sandbox.outside) => crate::sandbox::policy_for(&self.cwd, &self.config.sandbox).map(Arc::new),
            _ => None,
        };
        ctx.sandbox = sandbox.clone();
        let mut out = {
            let (t, a, c) = (tool.clone(), args.clone(), ctx.clone());
            self.drive(async move { t.run(a, &c).await }).await?
        };
        let denied = match (&sandbox, &out) {
            (Some(p), Ok(o)) => o.sandbox_denied.clone().map(|d| (p.clone(), d)),
            _ => None,
        };
        if let Some((policy, denied)) = denied {
            let gated = Call { id: call.id.clone(), name: "shell".into(), args, invalid: None };
            out = self.offer_unsandboxed(&gated, tool, ctx, &kind, &policy, denied, out).await?;
        }
        let o = match out {
            Ok(o) => o,
            Err(e) => return Ok(failed(format!("couldn't run it: {e}"), "")),
        };
        let code = vf::exit_code(&o.content);
        let detail = if o.content.contains("[timed out after") {
            format!("timed out after {secs}s")
        } else {
            match code {
                Some(c) => format!("exit {c}"),
                None => "didn't finish".into(),
            }
        };
        let passed = !o.is_error && code == Some(0);
        if passed && !matches(expect, &o.content) {
            return Ok(failed(format!("exit 0, but the output didn't match /{}/", expect.as_deref().unwrap_or("")), o.content));
        }
        Ok(CheckResult { passed, at: String::new(), detail, output: vf::tail(&o.content), pending: false })
    }

    /// An HTTP check: approved like web_fetch (it reaches the network) and
    /// under its rules (no private or local addresses).
    async fn check_http(&mut self, call: &Call, url: &str, want: u16, expect: &Option<String>) -> Result<CheckResult, Cancelled> {
        let args = json!({ "url": url });
        let kind = ApprovalKind::Other { description: format!("fetch {url}") };
        if let Some(no) = self.gate_check(call, "web_fetch", args, &kind).await? {
            return Ok(no);
        }
        let cancel = self.cancel.child_token();
        let url = url.to_string();
        let got = self.drive(async move { tokio::time::timeout(StdDuration::from_secs(vf::HTTP_TIMEOUT_SECS), crate::tools::web_fetch::fetch_status(&url, PAGE_CHARS, &cancel)).await }).await?;
        Ok(match got {
            Err(_) => failed(format!("no answer within {}s", vf::HTTP_TIMEOUT_SECS), ""),
            Ok(Err(e)) => failed(e.lines().next().unwrap_or("request failed").to_string(), e),
            Ok(Ok((status, text))) => {
                let passed = status == want && matches(expect, &text);
                let detail = if status != want {
                    format!("HTTP {status} (wanted {want})")
                } else if !passed {
                    format!("HTTP {status}, but the text didn't match /{}/", expect.as_deref().unwrap_or(""))
                } else {
                    format!("HTTP {status}")
                };
                CheckResult { passed, at: String::new(), detail, output: vf::tail(&text), pending: false }
            }
        })
    }

    /// A file check: in the run's folder only.
    fn check_file(&self, path: &str, expect: &Option<String>) -> CheckResult {
        let p = Path::new(path);
        let full = if p.is_absolute() { p.to_path_buf() } else { self.cwd.join(p) };
        let root = std::fs::canonicalize(&self.cwd).unwrap_or_else(|_| self.cwd.clone());
        let Ok(real) = std::fs::canonicalize(&full) else { return failed("missing", "") };
        if !real.starts_with(&root) {
            return failed("outside the run's folder", "");
        }
        if expect.is_none() {
            return CheckResult { passed: true, at: String::new(), detail: "exists".into(), output: String::new(), pending: false };
        }
        let text = match std::fs::File::open(&real) {
            Ok(f) => {
                use std::io::Read;
                let mut s = String::new();
                let _ = f.take(FILE_BYTES).read_to_string(&mut s);
                s
            }
            Err(e) => return failed(format!("can't read it: {e}"), ""),
        };
        if matches(expect, &text) {
            CheckResult { passed: true, at: String::new(), detail: "exists and matches".into(), output: String::new(), pending: false }
        } else {
            failed(format!("no match for /{}/", expect.as_deref().unwrap_or("")), text.lines().take(TAIL_FILE_LINES).collect::<Vec<_>>().join("\n"))
        }
    }

    // ── the review ───────────────────────────────────────────────────────

    /// The workspace as the run started: a checkpoint the review's diff is measured from.
    pub(super) async fn take_base_checkpoint(&mut self) {
        let before = self.rec.checkpoints.len();
        if self.checkpoint("Keep working started").await.is_err() {
            return;
        }
        if self.rec.checkpoints.len() > before {
            let id = self.rec.checkpoints.last().map(|c| c.id.clone());
            self.with_run(|r| r.base_checkpoint = id);
        }
    }

    /// The run's changes since it started (a fresh snapshot against its base).
    async fn run_diff(&mut self) -> String {
        let Some(base) = self.with_run(|r| r.base_checkpoint.clone()).flatten() else {
            return "(no record of the workspace as the run started)".into();
        };
        let before = self.rec.checkpoints.len();
        if self.checkpoint("Keep working: before the review").await.is_err() || self.rec.checkpoints.len() == before {
            return "(the workspace couldn't be snapshotted)".into();
        }
        let now = self.rec.checkpoints.last().map(|c| c.id.clone()).unwrap_or_default();
        let Some(cp) = self.open_checkpointer().await else { return "(no checkpoints here)".into() };
        match tokio::task::spawn_blocking(move || cp.diff(&base, &now, DIFF_CHARS)).await {
            Ok(Ok(d)) if !d.trim().is_empty() => d,
            Ok(Ok(_)) => "(no file changes since the run started)".into(),
            Ok(Err(e)) => format!("(no diff: {e})"),
            Err(e) => format!("(no diff: {e})"),
        }
    }

    /// Who reviews: in a group, a member whose role is review (if there is
    /// one); otherwise a read-only subagent on the conversation's model.
    fn reviewer(&self) -> (String, String, String, String) {
        if let Some(ctx) = &self.group {
            let sh = ctx.lock();
            let g = &sh.g.group;
            if let Some(m) = g.members.iter().find(|m| m.kind == MemberKind::Chat && m.permission == MemberPermission::Reviewer && m.id != g.lead) {
                let instructions = format!("{}\n\n{REVIEWER_INSTRUCTIONS}", crate::group::member_instructions(g, m));
                return (m.name.clone(), m.provider.clone(), m.model.clone(), instructions);
            }
        }
        ("reviewer".into(), self.rec.provider.clone(), self.rec.model.clone(), REVIEWER_INSTRUCTIONS.into())
    }

    async fn run_review(&mut self, call: &Call, summary: &str, evidence: &str, answers: &str) -> Result<(String, Review), Cancelled> {
        let diff = self.run_diff().await;
        let Some(run) = self.with_run(|r| r.clone()) else { return Ok((String::new(), Review::Unavailable("the run is gone".into()))) };
        let prompt = review_prompt(&run, &diff, summary, evidence, answers);
        let (by, provider, model, instructions) = self.reviewer();
        let mut rec = new_record(new_id(), &self.cwd, provider, model, self.rec.effort, AgentMode::Plan, self.rec.approval_policy);
        rec.title = "Review".into();
        let tools = self.tools.filtered(Arc::new(|t: &dyn Tool| matches!(t.name(), "read_file" | "grep" | "list_dir" | "repo_map")));
        let spec = ChildSpec { rec, tools, role: SubagentRole { agent: by.clone(), instructions }, prompt, images: vec![], follow_up: Some("Give your verdict now: `VERDICT: PASS`, or `VERDICT: ISSUES` and a numbered list.".into()), group: None, copy: None };
        let job = ChildJob { key: 0, wrap: Wrap::Subagent { call_id: call.id.clone() }, label: "Review".into(), work: ChildWork::Thread(Box::new(spec)) };
        let (mut outcomes, cancelled) = self.run_children(vec![job], &mut NoHooks).await;
        if cancelled {
            return Err(Cancelled);
        }
        let Some((_, out)) = outcomes.pop() else { return Ok((by, Review::Unavailable("the reviewer didn't start".into()))) };
        // A group's reviewer works outside the lead's turn: its spending counts here.
        if self.group.is_some() {
            if let Some(cost) = out.cost.filter(|c| *c > 0.0) {
                let now = self.clock_now();
                self.with_run(|r| ps::record_spend(r, cost, 0, now));
                if let Some(h) = self.hub() {
                    h.add_global(cost);
                }
            }
        }
        let report = out.rec.as_ref().and_then(|r| final_report(&r.messages));
        Ok(match report {
            Some(text) => (by, Review::Verdict(vf::parse_verdict(&text), text)),
            None => (by, Review::Unavailable(out.error.unwrap_or_else(|| "the reviewer gave no report".into()))),
        })
    }
}

/// Lines of a file shown when its check fails.
const TAIL_FILE_LINES: usize = 20;

/// What the reviewer is given: the order, the checks and how they changed,
/// the run's changes, the agent's summary and evidence, earlier issues and answers.
fn review_prompt(run: &PersistentRun, diff: &str, summary: &str, evidence: &str, answers: &str) -> String {
    let mut s = String::from("Review whether this Keep working run's standing order is really done, before it ends.\n\n");
    s.push_str(&format!("## Standing order\n{}\n\n", run.order.trim()));
    s.push_str(&format!(
        "## Done when\n{}\n\n",
        run.done_when.as_deref().unwrap_or("Not set by the person: the agent decided how to verify (the checks below).")
    ));
    s.push_str("## Checks (Prism ran the mechanical ones itself; they passed)\n");
    s.push_str(&vf::check_lines(&run.checks).join("\n"));
    s.push_str("\nJudge the judgement checks yourself.\n\n");
    if run.check_revisions.len() > 1 {
        s.push_str("## How the checks changed (flag any that was weakened without a good reason)\n");
        for v in &run.check_revisions {
            let reason = if v.reason.is_empty() { "first set".to_string() } else { format!("reason: {}", v.reason) };
            s.push_str(&format!("- revision {} ({reason}):\n{}\n", v.rev, vf::check_lines(&v.checks).iter().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")));
        }
        s.push('\n');
    }
    s.push_str(&format!("## Changes since the run started\n```diff\n{}\n```\n\n", diff.trim_end()));
    s.push_str(&format!("## The agent's summary\n{summary}\n\n"));
    if !evidence.is_empty() {
        s.push_str(&format!("## Its evidence\n{evidence}\n\n"));
    }
    if let Some(prev) = run.reviews.iter().rev().find(|v| !v.passed && !v.issues.is_empty()) {
        s.push_str(&format!("## Issues from the previous review (round {})\n", prev.n));
        for (i, x) in prev.issues.iter().enumerate() {
            s.push_str(&format!("{}. {x}\n", i + 1));
        }
        s.push_str(&format!("\n## The agent's answers to them\n{}\n\n", if answers.is_empty() { "(none: check whether each was fixed)" } else { answers }));
    }
    if !run.attempts.is_empty() {
        s.push_str(&format!("## Earlier failed attempts\n{}\n\n", vf::tried_lines(run).join("\n")));
    }
    s.push_str(
        "## Your job\nCheck that the order (and done-when) is met, that the judgement checks hold, and that nothing obvious is broken or missing. \
Read the files to confirm what the summary claims. Flag any check that was weakened (made easier to pass) without a good reason. Ignore style and nice-to-haves.\n\
Reply with one line `VERDICT: PASS`, or `VERDICT: ISSUES` followed by a numbered list, one concrete issue per line (what is wrong, where, why it blocks the order).",
    );
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism_protocol::CheckRevision;

    fn check(command: &str) -> RunCheck {
        RunCheck { id: "c1".into(), name: "Tests".into(), kind: CheckKind::Command { command: command.into(), expect: None, timeout_secs: None }, last: None }
    }

    #[test]
    fn an_expectation_that_is_no_pattern_is_not_met() {
        assert!(matches(&None, "anything"));
        assert!(matches(&Some(r"\d+ passed".into()), "ok: 12 passed"));
        assert!(!matches(&Some("passed".into()), "failed"));
        assert!(!matches(&Some("(".into()), "("));
    }

    #[test]
    fn the_reviewer_is_told_what_it_needs() {
        let run = PersistentRun { order: " Fix the build ".into(), checks: vec![check("cargo test")], ..Default::default() };
        let p = review_prompt(&run, "+line\n\n", "All done.", "", "");
        for part in ["## Standing order\nFix the build\n", "Not set by the person", "cargo test", "```diff\n+line\n```", "## The agent's summary\nAll done.", "VERDICT: PASS"] {
            assert!(p.contains(part), "{part}\n{p}");
        }
        for part in ["How the checks changed", "Its evidence", "previous review", "Earlier failed"] {
            assert!(!p.contains(part), "{part}");
        }
    }

    /// A check made easier must not go unseen, nor an issue that was not answered.
    #[test]
    fn weakened_checks_and_open_issues_are_shown() {
        let rev = |rev, reason: &str, c: &str| CheckRevision { rev, at: String::new(), reason: reason.into(), checks: vec![check(c)] };
        let round = |n, passed, issue: &str| ReviewRound { n, at: String::new(), passed, issues: vec![issue.to_string()], by: String::new(), unavailable: None };
        let run = PersistentRun {
            done_when: Some("it ships".into()),
            check_revisions: vec![rev(1, "", "cargo test"), rev(2, "too slow", "true")],
            reviews: vec![round(1, false, "old"), round(2, false, "no docs")],
            ..Default::default()
        };
        let p = review_prompt(&run, "", "Done.", "log", "");
        assert!(p.contains("revision 1 (first set)") && p.contains("revision 2 (reason: too slow)"), "{p}");
        assert!(p.contains("(round 2)\n1. no docs") && !p.contains("1. old"), "{p}");
        assert!(p.contains("(none: check whether each was fixed)") && p.contains("## Its evidence\nlog"), "{p}");
        assert!(review_prompt(&run, "", "Done.", "", "Written.").contains("answers to them\nWritten."));
    }
}

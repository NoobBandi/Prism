//! Keep working's verification, the pure part: the agent's checks (parsed and
//! guarded against being weakened), failure signatures and repeats, output
//! tails, the reviewer's verdict and what the wake packet carries about it.
//!
//! How it fits: early in a run the agent sets checks (`set_checks`); when it
//! calls `finish`, Prism runs the mechanical ones itself (`agent::verify`), then
//! an independent read-only reviewer looks at the work. A failure comes back
//! as the tool's result and the run goes on as a repair attempt; every failed
//! attempt is remembered so the agent doesn't repeat itself, and the same
//! failure three times in a row posts a blocker summary and pauses the run.

use chrono::{DateTime, Utc};
use prism_protocol::{AttemptStage, CheckKind, CheckResult, CheckRevision, PersistentRun, RunBlocker, RunCheck, VerifyAttempt};
use serde_json::Value;

use super::fmt;

/// Most checks a run may have.
pub const MAX_CHECKS: usize = 12;
/// A command check's time when it names none, and the most it may ask for.
pub const DEFAULT_TIMEOUT_SECS: u32 = 120;
pub const MAX_TIMEOUT_SECS: u32 = 600;
/// An HTTP check's time.
pub const HTTP_TIMEOUT_SECS: u64 = 30;
/// What is kept of a check's output: its last lines, at most this many characters.
pub const TAIL_LINES: usize = 30;
pub const TAIL_CHARS: usize = 1500;
/// Review rounds before a run may finish with the review's issues listed.
pub const MAX_REVIEW_ROUNDS: u32 = 3;
/// The same failure this many times in a row: a blocker post, then a pause.
pub const SAME_FAILURE_LIMIT: usize = 3;
/// Closer than this to the deadline, the run finishes with the review's
/// issues listed instead of starting another round.
pub const REVIEW_DEADLINE_MARGIN_MINUTES: i64 = 10;
/// Failed attempts a wake packet carries.
pub const TRIED_IN_PACKET: usize = 3;

fn text(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("").to_string()
}

fn regex_of(v: &Value, what: &str) -> Result<Option<String>, String> {
    let e = text(v, "expect");
    if e.is_empty() {
        return Ok(None);
    }
    regex::Regex::new(&e).map_err(|err| format!("{what}: expect is not a valid regular expression: {err}"))?;
    Ok(Some(e))
}

/// The checks of a `set_checks` call, numbered `c1` … in order.
pub fn parse_checks(list: &Value) -> Result<Vec<RunCheck>, String> {
    let items = list.as_array().ok_or("checks must be a list.")?;
    if items.is_empty() {
        return Err("Give at least one check.".into());
    }
    if items.len() > MAX_CHECKS {
        return Err(format!("At most {MAX_CHECKS} checks."));
    }
    let mut out = Vec::new();
    for (i, it) in items.iter().enumerate() {
        let id = format!("c{}", i + 1);
        let name = text(it, "name");
        let name: String = name.chars().take(160).collect();
        let what = format!("check {}", i + 1);
        let kind = match text(it, "kind").as_str() {
            "command" => {
                let command = text(it, "command");
                if command.is_empty() {
                    return Err(format!("{what}: a command check needs `command`."));
                }
                let timeout = it.get("timeout_secs").and_then(Value::as_u64).map(|t| (t as u32).clamp(1, MAX_TIMEOUT_SECS));
                CheckKind::Command { command, expect: regex_of(it, &what)?, timeout_secs: timeout }
            }
            "http" => {
                let url = text(it, "url");
                match reqwest::Url::parse(&url) {
                    Ok(u) if matches!(u.scheme(), "http" | "https") => {}
                    _ => return Err(format!("{what}: an http check needs an http(s) `url`.")),
                }
                let status = match it.get("status").and_then(Value::as_u64) {
                    Some(s) if (100..=599).contains(&s) => Some(s as u16),
                    Some(_) => return Err(format!("{what}: status must be an HTTP status (100–599).")),
                    None => None,
                };
                CheckKind::Http { url, status, expect: regex_of(it, &what)? }
            }
            "file" => {
                let path = text(it, "path");
                if path.is_empty() {
                    return Err(format!("{what}: a file check needs `path`."));
                }
                CheckKind::File { path, expect: regex_of(it, &what)? }
            }
            "judgement" | "judgment" => {
                if name.is_empty() && text(it, "description").is_empty() {
                    return Err(format!("{what}: a judgement check needs `name`: what the review should judge."));
                }
                CheckKind::Judgement
            }
            other => return Err(format!("{what}: kind must be command, http, file or judgement (not {other:?}).")),
        };
        let name = if name.is_empty() { text(it, "description").chars().take(160).collect() } else { name };
        let name = if name.is_empty() { default_name(&kind) } else { name };
        out.push(RunCheck { id, name, kind, last: None });
    }
    Ok(out)
}

fn default_name(kind: &CheckKind) -> String {
    match kind {
        CheckKind::Command { command, .. } => command.chars().take(80).collect(),
        CheckKind::Http { url, .. } => format!("GET {url}"),
        CheckKind::File { path, .. } => path.clone(),
        CheckKind::Judgement => "judgement".into(),
    }
}

/// Without results: what a revision keeps, and what two sets are compared by.
fn bare(checks: &[RunCheck]) -> Vec<RunCheck> {
    checks.iter().map(|c| RunCheck { last: None, ..c.clone() }).collect()
}

/// Set or change the run's checks. The first set needs no reason; a change
/// does, and removing every mechanical check needs a judgement check in its
/// place. Every revision is kept. Returns the revision (unchanged checks:
/// the current one).
pub fn set_checks(run: &mut PersistentRun, checks: Vec<RunCheck>, reason: &str, now: DateTime<Utc>) -> Result<u32, String> {
    let first = run.check_revisions.is_empty();
    if !first && bare(&run.checks) == bare(&checks) {
        return Ok(run.check_revisions.len() as u32);
    }
    let reason = reason.trim();
    if !first && reason.is_empty() {
        return Err("Changing the checks needs a reason: why the earlier ones were wrong or can't work. Never loosen a check just to pass it.".into());
    }
    let had_mechanical = run.checks.iter().any(|c| c.kind.mechanical());
    let mechanical = checks.iter().any(|c| c.kind.mechanical());
    let judgement = checks.iter().any(|c| !c.kind.mechanical());
    if had_mechanical && !mechanical && !judgement {
        return Err("Removing every mechanical check needs a judgement check in its place: what the review should judge instead.".into());
    }
    let rev = run.check_revisions.len() as u32 + 1;
    run.check_revisions.push(CheckRevision { rev, at: fmt(now), reason: reason.chars().take(300).collect(), checks: bare(&checks) });
    run.checks = checks;
    Ok(rev)
}

/// The last lines of an output, at most [`TAIL_CHARS`] characters (its end kept).
pub fn tail(output: &str) -> String {
    let lines: Vec<&str> = output.trim_end().lines().collect();
    let from = lines.len().saturating_sub(TAIL_LINES);
    let s = lines[from..].join("\n");
    let n = s.chars().count();
    if n > TAIL_CHARS {
        format!("…{}", s.chars().skip(n - TAIL_CHARS).collect::<String>())
    } else {
        s
    }
}

/// A command's exit code from the shell tool's footer (`[exit code: 101; …]`).
pub fn exit_code(output: &str) -> Option<i32> {
    let i = output.rfind("[exit code: ")?;
    output[i + 12..].split([';', ']']).next()?.trim().parse().ok()
}

/// Lowercase, digits and hex runs as `#`, single spaces, capped: the same
/// failure on another run of it reads the same.
fn normalize(s: &str) -> String {
    let mut out = String::new();
    let mut last_hash = false;
    let mut last_space = true;
    for ch in s.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_digit() {
            if !last_hash {
                out.push('#');
            }
            last_hash = true;
            last_space = false;
        } else if ch.is_whitespace() {
            if !last_space {
                out.push(' ');
            }
            last_space = true;
            last_hash = false;
        } else {
            out.push(ch);
            last_hash = false;
            last_space = false;
        }
        if out.chars().count() >= 160 {
            break;
        }
    }
    out.trim().to_string()
}

/// The first lines of an output that look like the error (else its first lines).
fn error_lines(output: &str) -> Vec<String> {
    const MARKS: [&str; 9] = ["error", "fail", "panic", "assert", "expected", "exception", "not found", "denied", "cannot"];
    let lines: Vec<&str> = output.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("[exit code:")).collect();
    let errs: Vec<String> = lines.iter().filter(|l| { let x = l.to_lowercase(); MARKS.iter().any(|m| x.contains(m)) }).take(2).map(|l| l.to_string()).collect();
    if errs.is_empty() {
        lines.iter().take(2).map(|l| l.to_string()).collect()
    } else {
        errs
    }
}

/// A failed check's signature: the check and its first error lines, normalized.
pub fn signature(check: &RunCheck, result: &CheckResult) -> String {
    let what = match &check.kind {
        CheckKind::Command { command, .. } => command.as_str(),
        CheckKind::Http { url, .. } => url.as_str(),
        CheckKind::File { path, .. } => path.as_str(),
        CheckKind::Judgement => "",
    };
    let errs = error_lines(&result.output).join(" / ");
    format!("{}|{}|{} {}", check.id, normalize(what), normalize(&result.detail), normalize(&errs))
}

/// One line of what a failed check said: `c1 cargo test: exit 101 — error[E0308]: …`.
pub fn failure_line(check: &RunCheck, result: &CheckResult) -> String {
    let errs = error_lines(&result.output);
    let first = errs.first().map(|l| format!(" — {}", l.chars().take(160).collect::<String>())).unwrap_or_default();
    format!("{} {}: {}{first}", check.id, check.name, result.detail)
}

/// Record a verification that didn't pass. `approach`: what the agent says it
/// tried (else what it last said with `rest`). Returns the attempt's number.
pub fn record_attempt(run: &mut PersistentRun, stage: AttemptStage, failed: &str, signature: &str, approach: &str, now: DateTime<Utc>) -> u32 {
    let n = run.attempts.len() as u32 + 1;
    let approach = if approach.trim().is_empty() { std::mem::take(&mut run.approach) } else { approach.trim().to_string() };
    run.approach.clear();
    run.attempts.push(VerifyAttempt { n, at: fmt(now), stage, failed: failed.chars().take(600).collect(), signature: signature.to_string(), approach: approach.chars().take(300).collect() });
    n
}

/// How many attempts in a row, ending with the latest, failed the checks the
/// same way (a review in between breaks the run).
pub fn same_failures(run: &PersistentRun) -> usize {
    let Some(last) = run.attempts.last().filter(|a| a.stage == AttemptStage::Checks && !a.signature.is_empty()) else { return 0 };
    run.attempts.iter().rev().take_while(|a| a.stage == AttemptStage::Checks && a.signature == last.signature).count()
}

/// The check-failure repair attempts so far (for "修復中（第 N 次）").
pub fn repairs(run: &PersistentRun) -> u32 {
    run.attempts.iter().filter(|a| a.stage == AttemptStage::Checks).count() as u32
}

/// What a blocker post says: the goal, where it fails, what was tried.
pub fn blocker(run: &PersistentRun, now: DateTime<Utc>) -> RunBlocker {
    let goal = run.order.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().chars().take(160).collect::<String>();
    let last = run.attempts.last();
    let failing = last.map(|a| a.failed.lines().next().unwrap_or("").to_string()).unwrap_or_default();
    let tried: Vec<String> = run.attempts.iter().rev().take(SAME_FAILURE_LIMIT).rev().map(|a| if a.approach.is_empty() { format!("attempt {}: (no note)", a.n) } else { format!("attempt {}: {}", a.n, a.approach) }).collect();
    let text = format!(
        "Stuck: the same check failed {SAME_FAILURE_LIMIT} times in a row.\nTrying to: {goal}\nFails at: {failing}\nTried:\n{}",
        tried.iter().map(|t| format!("- {t}")).collect::<Vec<_>>().join("\n")
    );
    RunBlocker { at: fmt(now), text, signature: last.map(|a| a.signature.clone()).unwrap_or_default() }
}

/// 「Tried and failed」: the last few attempts, for the wake packet and the
/// finish's failure result.
pub fn tried_lines(run: &PersistentRun) -> Vec<String> {
    run.attempts
        .iter()
        .rev()
        .take(TRIED_IN_PACKET)
        .rev()
        .map(|a| {
            let stage = match a.stage {
                AttemptStage::Checks => "checks",
                AttemptStage::Review => "review",
            };
            let first = a.failed.lines().next().unwrap_or("");
            let tried = if a.approach.is_empty() { String::new() } else { format!(" — tried: {}", a.approach) };
            format!("- attempt {} ({stage}): {first}{tried}", a.n)
        })
        .collect()
}

/// The checks in a line each, for the wake packet and the review.
pub fn check_lines(checks: &[RunCheck]) -> Vec<String> {
    checks
        .iter()
        .map(|c| {
            let what = match &c.kind {
                CheckKind::Command { command, expect, .. } => format!("command `{command}`{}", expect.as_ref().map(|e| format!(" output ~ /{e}/")).unwrap_or_default()),
                CheckKind::Http { url, status, expect } => format!("GET {url} → {}{}", status.unwrap_or(200), expect.as_ref().map(|e| format!(", text ~ /{e}/")).unwrap_or_default()),
                CheckKind::File { path, expect } => format!("file {path}{}", expect.as_ref().map(|e| format!(" ~ /{e}/")).unwrap_or_default()),
                CheckKind::Judgement => "judgement (the review decides)".into(),
            };
            let last = match &c.last {
                Some(r) if r.pending => format!(" — waiting: {}", r.detail),
                Some(r) => format!(" — last: {} ({})", if r.passed { "passed" } else { "failed" }, r.detail),
                None => String::new(),
            };
            format!("- {} {}: {what}{last}", c.id, c.name)
        })
        .collect()
}

/// The reviewer's verdict.
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Pass,
    Issues(Vec<String>),
    /// No verdict could be read from the report.
    Unclear,
}

/// Read `VERDICT: PASS` / `VERDICT: ISSUES` and the numbered issues after it.
pub fn parse_verdict(report: &str) -> Verdict {
    let lines: Vec<&str> = report.lines().map(str::trim).collect();
    let issues_after = |from: usize| -> Vec<String> {
        lines[from..]
            .iter()
            .filter_map(|l| {
                let rest = l.trim_start_matches(|c: char| c.is_ascii_digit()).trim_start_matches(['.', ')', ':']);
                let item = if rest.len() < l.len() && l.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                    rest
                } else {
                    l.strip_prefix("- ").or_else(|| l.strip_prefix("* ")).unwrap_or("")
                };
                let item = item.trim();
                (!item.is_empty()).then(|| item.chars().take(300).collect::<String>())
            })
            .take(10)
            .collect()
    };
    for (i, l) in lines.iter().enumerate() {
        let up = l.to_ascii_uppercase();
        let up = up.trim_start_matches(['*', '#', ' ']);
        if let Some(v) = up.strip_prefix("VERDICT:") {
            let v = v.trim().trim_matches('*').trim();
            if v.starts_with("PASS") {
                return Verdict::Pass;
            }
            if v.starts_with("ISSUES") || v.starts_with("FAIL") {
                let issues = issues_after(i + 1);
                return if issues.is_empty() { Verdict::Unclear } else { Verdict::Issues(issues) };
            }
        }
    }
    Verdict::Unclear
}

/// The deadline is close enough that another review round would overrun.
pub fn deadline_near(run: &PersistentRun, now: DateTime<Utc>) -> bool {
    super::parse(&run.deadline_at).is_some_and(|d| d - now < chrono::Duration::minutes(REVIEW_DEADLINE_MARGIN_MINUTES))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-20T02:00:00Z").unwrap().with_timezone(&Utc)
    }

    fn run() -> PersistentRun {
        super::super::new_run("r".into(), "Make the tests pass", None, Default::default(), now())
    }

    #[test]
    fn checks_parse_and_number() {
        let c = parse_checks(&json!([
            { "name": "tests pass", "kind": "command", "command": "cargo test", "timeout_secs": 9999 },
            { "kind": "http", "url": "https://example.com/health", "status": 204, "expect": "ok" },
            { "kind": "file", "path": "README.md", "expect": "## Install" },
            { "kind": "judgement", "name": "the header reads well on a phone" }
        ]))
        .unwrap();
        assert_eq!(c.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["c1", "c2", "c3", "c4"]);
        assert_eq!(c[0].kind, CheckKind::Command { command: "cargo test".into(), expect: None, timeout_secs: Some(MAX_TIMEOUT_SECS) });
        assert_eq!(c[1].name, "GET https://example.com/health");
        assert!(!c[3].kind.mechanical());
        for (bad, why) in [
            (json!([]), "at least one"),
            (json!([{ "kind": "command" }]), "needs `command`"),
            (json!([{ "kind": "http", "url": "ftp://x" }]), "http(s)"),
            (json!([{ "kind": "file", "path": "a", "expect": "(" }]), "regular expression"),
            (json!([{ "kind": "judgement" }]), "what the review should judge"),
            (json!([{ "kind": "vibes", "name": "x" }]), "kind must be"),
        ] {
            let e = parse_checks(&bad).unwrap_err();
            assert!(e.contains(why), "{e}");
        }
    }

    #[test]
    fn changes_need_a_reason_and_mechanical_checks_need_a_replacement() {
        let mut r = run();
        let tests = parse_checks(&json!([{ "name": "tests", "kind": "command", "command": "cargo test" }])).unwrap();
        assert_eq!(set_checks(&mut r, tests.clone(), "", now()).unwrap(), 1, "the first set needs no reason");
        assert_eq!(set_checks(&mut r, tests, "", now()).unwrap(), 1, "the same checks again: no new revision");
        let lighter = parse_checks(&json!([{ "name": "builds", "kind": "command", "command": "cargo build" }])).unwrap();
        assert!(set_checks(&mut r, lighter.clone(), " ", now()).unwrap_err().contains("needs a reason"));
        assert_eq!(set_checks(&mut r, lighter, "the test suite needs a database we don't have", now()).unwrap(), 2);
        let none = parse_checks(&json!([{ "name": "x", "kind": "judgement" }])).unwrap();
        // A judgement in place of every mechanical check is allowed (with a reason).
        assert_eq!(set_checks(&mut r, none, "can't run anything here", now()).unwrap(), 3);
        assert_eq!(r.check_revisions.iter().map(|v| v.reason.as_str()).collect::<Vec<_>>(), ["", "the test suite needs a database we don't have", "can't run anything here"]);
        // Without any check of either kind: parse refuses an empty list before set_checks.
        assert!(parse_checks(&json!([])).is_err());
    }

    #[test]
    fn signatures_repeat_and_blockers_summarize() {
        let mut r = run();
        let c = parse_checks(&json!([{ "name": "tests", "kind": "command", "command": "cargo test" }])).unwrap().remove(0);
        let res = |secs: u32| CheckResult { passed: false, at: fmt(now()), detail: "exit 101".into(), output: format!("Compiling x v0.1.0\nerror[E0308]: mismatched types at src/lib.rs:{secs}:5\n[exit code: 101; {secs}.2s]"), pending: false };
        let (a, b) = (signature(&c, &res(12)), signature(&c, &res(98)));
        assert_eq!(a, b, "line numbers and times don't make a new failure");
        assert!(a.contains("mismatched types"), "{a}");
        assert_eq!(exit_code(&res(1).output), Some(101));
        for i in 0..3 {
            record_attempt(&mut r, AttemptStage::Checks, &failure_line(&c, &res(i)), &signature(&c, &res(i)), &format!("try {i}"), now());
        }
        assert_eq!(same_failures(&r), 3);
        assert_eq!(repairs(&r), 3);
        let bl = blocker(&r, now());
        assert!(bl.text.contains("Trying to: Make the tests pass") && bl.text.contains("try 2") && bl.text.contains("mismatched types"), "{}", bl.text);
        assert_eq!(tried_lines(&r).len(), TRIED_IN_PACKET);
        // A review in between breaks the run of the same failure.
        record_attempt(&mut r, AttemptStage::Review, "1 issue", "review", "", now());
        assert_eq!(same_failures(&r), 0);
        // rest's approach is used when finish gives none.
        r.approach = "pinned the old serde".into();
        record_attempt(&mut r, AttemptStage::Checks, "c1", "sig", "", now());
        assert_eq!(r.attempts.last().unwrap().approach, "pinned the old serde");
        assert!(r.approach.is_empty());
    }

    #[test]
    fn tails_keep_the_end() {
        let long: String = (0..100).map(|i| format!("line {i}\n")).collect();
        let t = tail(&long);
        assert!(t.ends_with("line 99") && t.starts_with("line 70"), "{t}");
        let wide = "x".repeat(5000);
        assert_eq!(tail(&wide).chars().count(), TAIL_CHARS + 1);
    }

    #[test]
    fn verdicts() {
        assert_eq!(parse_verdict("Looked at the diff.\nVERDICT: PASS"), Verdict::Pass);
        assert_eq!(parse_verdict("**Verdict:** pass"), Verdict::Pass);
        assert_eq!(
            parse_verdict("VERDICT: ISSUES\n1. src/a.rs still panics on empty input\n2) the README wasn't updated\n- c1 was loosened without a reason"),
            Verdict::Issues(vec!["src/a.rs still panics on empty input".into(), "the README wasn't updated".into(), "c1 was loosened without a reason".into()])
        );
        assert_eq!(parse_verdict("It looks fine to me."), Verdict::Unclear);
        assert_eq!(parse_verdict("VERDICT: ISSUES"), Verdict::Unclear);
    }
}

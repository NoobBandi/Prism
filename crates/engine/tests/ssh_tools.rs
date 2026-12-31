//! The `ssh_*` tools in real agent turns, over the fake transport: approval
//! cards keyed by host, read commands that run, read-only hosts, writes with
//! diff approval, stale-write refusal, backups and restore, patches across
//! files, background jobs and their remote kill, attaching hosts mid-
//! conversation, Plan mode, and the audit log.

mod agent_support;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use agent_support::*;
use prism_engine::config::{Config, HostAccess, SshHost};
use prism_engine::protocol::*;
use prism_engine::ssh::fake::{FakeCommand, FakeHost, FakeTransport};
use prism_engine::ssh::SshManager;

struct Setup {
    fake: Arc<FakeTransport>,
    mgr: Arc<SshManager>,
    config: Config,
    home: tempfile::TempDir,
}

fn setup(hosts: &[(&str, HostAccess)], fake_host: FakeHost) -> Setup {
    let home = tempfile::tempdir().unwrap();
    let fake = FakeTransport::new();
    let mut map = BTreeMap::new();
    for (id, access) in hosts {
        map.insert(id.to_string(), SshHost { label: Some(format!("{id} box")), alias: Some(id.to_string()), access: *access, default_dir: "/srv/app".into(), ..Default::default() });
        fake.add(id, fake_host.clone());
    }
    let config = Config { ssh_hosts: map.clone(), ..Default::default() };
    let mgr = SshManager::new(home.path(), fake.clone(), &config.ssh, &map);
    Setup { fake, mgr, config, home }
}

fn opts(s: &Setup, attached: &[&str], policy: ApprovalPolicy) -> Opts {
    Opts { policy, config: s.config.clone(), ssh: Some(s.mgr.clone()), ssh_hosts: attached.iter().map(|x| x.to_string()).collect(), ..Default::default() }
}

fn tool_names(req: &ModelRequest) -> Vec<String> {
    let mut v: Vec<String> = req.tools.iter().map(|t| t.name.clone()).collect();
    v.sort();
    v
}

fn end_of(evs: &[Event], call: &str) -> (String, bool) {
    evs.iter()
        .find_map(|e| match e {
            Event::ToolCallEnd { call_id, output, is_error, .. } if call_id == call => Some((output.clone(), *is_error)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no end for {call}: {evs:#?}"))
}

fn audit(s: &Setup) -> Vec<serde_json::Value> {
    std::fs::read_to_string(s.home.path().join("ssh/audit.jsonl")).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

async fn approve_next(h: &mut Harness, decision: ApprovalDecision) -> ApprovalKind {
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, approval, .. }) = evs.last().cloned() else { unreachable!() };
    h.send(Op::Approval { request_id, decision });
    approval
}

#[tokio::test]
async fn remote_command_asks_with_the_host_and_runs_after_approval() {
    let s = setup(&[("staging", HostAccess::Ask)], FakeHost::default().command("systemctl restart nginx", "", 0).command("systemctl status nginx", "active (running)\n", 0));
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"systemctl status nginx"}"#)])),
            Step::Events(calls(&[("c2", "ssh_exec", r#"{"host":"staging","command":"systemctl restart nginx"}"#)])),
            Step::Events(text("done")),
        ],
        opts(&s, &["staging"], ApprovalPolicy::AlwaysAsk),
    );
    h.say("restart nginx on staging");
    // The read command runs without asking; the restart asks, naming the host.
    let kind = approve_next(&mut h, ApprovalDecision::Approve).await;
    match &kind {
        ApprovalKind::RemoteCommand { host, host_label, command, cwd, session_ok, .. } => {
            assert_eq!((host.as_str(), host_label.as_str(), command.as_str(), cwd.as_str()), ("staging", "staging box", "systemctl restart nginx", "/srv/app"));
            assert!(session_ok);
        }
        k => panic!("{k:?}"),
    }
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let (out, err) = end_of(&evs, "c2");
    assert!(!err && out.starts_with("[staging] exit 0"), "{out}");
    let req = &h.provider.requests()[0];
    assert_eq!(tool_names(req).iter().filter(|n| n.starts_with("ssh_")).count(), 4);
    let exec = req.tools.iter().find(|t| t.name == "ssh_exec").unwrap();
    assert_eq!(exec.parameters["properties"]["host"]["enum"], serde_json::json!(["staging"]));
    assert!(exec.description.contains("- staging: staging box (staging)"), "{}", exec.description);
    // No checkpoint before a remote command.
    assert!(h.checkpoints.labels.lock().unwrap().is_empty());
    // Both calls are in the audit log, with the decision and exit code.
    let log = audit(&s);
    assert_eq!(log.len(), 2, "{log:?}");
    assert_eq!((log[0]["decision"].as_str(), log[0]["command"].as_str()), (Some("auto"), Some("systemctl status nginx")));
    assert_eq!((log[1]["decision"].as_str(), log[1]["exit"].as_i64()), (Some("approved"), Some(0)));
    assert_eq!(log[1]["cwd"], "/srv/app");
    assert!(!log[0].to_string().contains("active (running)"), "no output in the log");
}

/// Answer the prompts that come, in order (`None`: the user closes it);
/// what each asked: (kind, text, retry).
fn answer_with(s: &Setup, answers: &[Option<&str>]) -> tokio::task::JoinHandle<Vec<(SshPromptKind, String, bool)>> {
    let (mut ev, mgr) = (s.mgr.subscribe(), s.mgr.clone());
    let answers: Vec<Option<String>> = answers.iter().map(|a| a.map(str::to_string)).collect();
    tokio::spawn(async move {
        let mut asked = Vec::new();
        while asked.len() < answers.len() {
            if let Ok(SshEvent::SshPrompt { prompt }) = ev.recv().await {
                mgr.answer_prompt(&prompt.request_id, answers[asked.len()].clone());
                asked.push((prompt.kind, prompt.text, prompt.retry));
            }
        }
        asked
    })
}

fn sudo_host() -> FakeHost {
    FakeHost { sudo: Some("open sesame".into()), ..Default::default() }.command("sudo id", "uid=0(root)\n", 0).command("sudo apt-get update", "updated\n", 0)
}

#[tokio::test]
async fn sudo_asks_the_user_for_the_password_and_keeps_it_out_of_everything() {
    let s = setup(&[("staging", HostAccess::Trusted)], sudo_host());
    let asked = answer_with(&s, &[Some("opensesame"), Some("open sesame")]);
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"sudo id"}"#)])),
            Step::Events(calls(&[("c2", "ssh_exec", r#"{"host":"staging","command":"sudo apt-get update && ls"}"#)])),
            Step::Events(text("done")),
        ],
        opts(&s, &["staging"], ApprovalPolicy::FullAuto),
    );
    h.say("work as root");
    // Each command asks for approval, Full auto included, never for the chat.
    for _ in 0..2 {
        let kind = approve_next(&mut h, ApprovalDecision::Approve).await;
        // Nothing is known of sudo there yet; then the password is kept.
        assert!(matches!(&kind, ApprovalKind::RemoteCommand { session_ok: false, asks_password: false, .. }), "{kind:?}");
    }
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = end_of(&evs, "c2");
    assert!(!err && out.contains("updated"), "{out}");
    // Typed wrong once; the second command used the same answer.
    let asked = tokio::time::timeout(Duration::from_secs(2), asked).await.unwrap().unwrap();
    assert_eq!(asked, [(SshPromptKind::Sudo, "sudo id".to_string(), false), (SshPromptKind::Sudo, "sudo id".to_string(), true)]);
    assert!(s.mgr.facts("staging").unwrap().sudo_password);
    // The password is in nothing the model, the log or the disk sees.
    let mut files = String::new();
    for f in ["audit.jsonl", "facts.json"] {
        files += &std::fs::read_to_string(s.home.path().join("ssh").join(f)).unwrap();
    }
    let seen = format!("{evs:?}{:?}{files}", h.provider.requests());
    assert!(!seen.contains("sesame"), "{seen}");
    let exec = h.provider.requests()[0].tools.iter().find(|t| t.name == "ssh_exec").unwrap().description.clone();
    assert!(exec.contains("you CAN use sudo") && !exec.contains("nobody can type"), "{exec}");
    // Disconnecting forgets it, and an approval says that it will be asked for.
    assert!(s.mgr.kept_sudo("staging").is_some() && !s.mgr.will_ask_sudo("staging"));
    s.mgr.disconnect("staging").await;
    assert!(s.mgr.kept_sudo("staging").is_none() && s.mgr.will_ask_sudo("staging"));
}

#[tokio::test]
async fn a_wrong_password_is_asked_again_by_the_same_prompt_in_its_conversation() {
    let s = setup(&[("staging", HostAccess::Ask)], sudo_host());
    let mut ev = s.mgr.subscribe();
    let mut h = start(vec![Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"sudo id"}"#)])), Step::Events(text("ok"))], opts(&s, &["staging"], ApprovalPolicy::AlwaysAsk));
    h.say("go");
    approve_next(&mut h, ApprovalDecision::Approve).await;
    let mut seen = Vec::new();
    let wait = async {
        loop {
            match ev.recv().await.unwrap() {
                SshEvent::SshPrompt { prompt } => {
                    let typed = if prompt.retry { "open sesame" } else { "no" };
                    assert!(s.mgr.answer_prompt(&prompt.request_id, Some(typed.into())));
                    seen.push((prompt.request_id, prompt.thread_id, prompt.retry));
                }
                SshEvent::SshPromptClosed { request_id } => return request_id,
                _ => {}
            }
        }
    };
    let closed = tokio::time::timeout(Duration::from_secs(5), wait).await.unwrap();
    let (evs, _) = h.until_turn_complete().await;
    assert!(!end_of(&evs, "c1").1);
    let ids: Vec<_> = seen.iter().map(|(id, thread, retry)| (id == &closed, thread.is_some() && thread == &seen[0].1, *retry)).collect();
    assert_eq!(ids, [(true, true, false), (true, true, true)]);
}

#[tokio::test]
async fn without_the_password_nothing_runs() {
    let s = setup(&[("staging", HostAccess::Ask)], sudo_host());
    let asked = answer_with(&s, &[None, Some("a"), Some("b"), Some("c")]);
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"touch /tmp/a && sudo id"}"#)])),
            Step::Events(calls(&[("c2", "ssh_exec", r#"{"host":"staging","command":"sudo id"}"#)])),
            Step::Events(text("ok")),
        ],
        opts(&s, &["staging"], ApprovalPolicy::AlwaysAsk),
    );
    h.say("go");
    approve_next(&mut h, ApprovalDecision::Approve).await;
    approve_next(&mut h, ApprovalDecision::Approve).await;
    let (evs, _) = h.until_turn_complete().await;
    let all = [&h.provider.requests()[1], &h.provider.requests()[2]].map(|r| format!("{r:?}"));
    assert!(all[0].contains("nothing ran: the user didn't give the sudo password"), "{}", all[0]);
    let (out, err) = end_of(&evs, "c2");
    assert!(err && out.contains("wrong each time"), "{out}");
    assert_eq!(asked.await.unwrap().len(), 4);
    assert!(!s.fake.ran().iter().any(|c| c.starts_with("touch")), "{:?}", s.fake.ran());
    assert_eq!(s.mgr.pending_prompts(), 0);
}

#[tokio::test]
async fn sudo_without_a_password_or_without_the_right_never_asks_twice() {
    // No password wanted: no prompt.
    let s = setup(&[("staging", HostAccess::Ask)], FakeHost::default().command("sudo true", "", 0));
    let mut h = start(vec![Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"sudo true; ls"}"#)])), Step::Events(text("ok"))], opts(&s, &["staging"], ApprovalPolicy::AlwaysAsk));
    h.say("go");
    approve_next(&mut h, ApprovalDecision::Approve).await;
    let (evs, _) = h.until_turn_complete().await;
    assert!(!end_of(&evs, "c1").1 && !s.mgr.facts("staging").unwrap().sudo_password);
    // Not a sudoer: said once, with sudo's own words.
    let s = setup(&[("staging", HostAccess::Ask)], FakeHost { sudo_refuses: Some("Sorry, user deploy may not run sudo on web.\n".into()), ..sudo_host() });
    let asked = answer_with(&s, &[Some("open sesame")]);
    let mut h = start(vec![Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"sudo id"}"#)])), Step::Events(text("ok"))], opts(&s, &["staging"], ApprovalPolicy::AlwaysAsk));
    h.say("go");
    approve_next(&mut h, ApprovalDecision::Approve).await;
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = end_of(&evs, "c1");
    assert!(err && out.contains("may not run sudo"), "{out}");
    assert_eq!(asked.await.unwrap().len(), 1);
}

#[tokio::test]
async fn stopping_the_turn_takes_the_sudo_prompt_back() {
    let s = setup(&[("staging", HostAccess::Ask)], sudo_host());
    let mut ev = s.mgr.subscribe();
    let mut h = start(vec![Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"staging","command":"sudo id"}"#)]))], opts(&s, &["staging"], ApprovalPolicy::AlwaysAsk));
    h.say("go");
    approve_next(&mut h, ApprovalDecision::Approve).await;
    let mut id = String::new();
    let wait = async {
        loop {
            match ev.recv().await.unwrap() {
                SshEvent::SshPrompt { prompt } => {
                    id = prompt.request_id;
                    h.send(Op::Interrupt);
                }
                SshEvent::SshPromptClosed { request_id } if request_id == id => return,
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), wait).await.expect("the prompt closes");
    assert_eq!(s.mgr.pending_prompts(), 0);
}

#[tokio::test]
async fn read_only_hosts_refuse_changes_and_unattached_hosts_are_unknown() {
    let s = setup(&[("db", HostAccess::ReadOnly), ("web", HostAccess::Ask)], FakeHost::default().file("/srv/app/a.txt", "x\n"));
    let mut h = start(
        vec![
            Step::Events(calls(&[
                ("c1", "ssh_exec", r#"{"host":"db","command":"systemctl restart postgresql"}"#),
                ("c2", "ssh_exec", r#"{"host":"web","command":"ls"}"#),
                ("c3", "ssh_write_file", r#"{"host":"db","path":"a.txt","content":"y\n"}"#),
                ("c4", "ssh_read_file", r#"{"host":"db","path":"a.txt"}"#),
            ])),
            Step::Events(text("ok")),
        ],
        opts(&s, &["db"], ApprovalPolicy::FullAuto),
    );
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })));
    let (o1, e1) = end_of(&evs, "c1");
    assert!(e1 && o1.contains("read only"), "{o1}");
    let (o2, e2) = end_of(&evs, "c2");
    assert!(e2 && o2.contains("not attached"), "{o2}");
    let (o3, e3) = end_of(&evs, "c3");
    assert!(e3 && o3.contains("read only"), "{o3}");
    assert_eq!(s.fake.file("db", "/srv/app/a.txt").as_deref(), Some("x\n"));
    let (o4, e4) = end_of(&evs, "c4");
    assert!(!e4 && o4.contains("[db] /srv/app/a.txt") && o4.contains("1\tx"), "{o4}");
    let log = audit(&s);
    assert!(log.iter().any(|l| l["decision"] == "refused" && l["tool"] == "ssh_exec"));
}

#[tokio::test]
async fn writes_show_a_diff_keep_a_backup_and_can_be_restored() {
    let s = setup(&[("web", HostAccess::Ask)], FakeHost::default().file("/srv/app/index.html", "<h1>old</h1>\n"));
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "ssh_write_file", r#"{"host":"web","path":"index.html","content":"<h1>new</h1>\n"}"#)])),
            Step::Events(text("written")),
        ],
        opts(&s, &["web"], ApprovalPolicy::AlwaysAsk),
    );
    h.say("change the title");
    let kind = approve_next(&mut h, ApprovalDecision::ApproveForSession).await;
    let ApprovalKind::RemoteFileChange { path, diff, session_ok, .. } = kind else { panic!() };
    assert_eq!(path, "/srv/app/index.html");
    assert!(diff.contains("-<h1>old</h1>") && diff.contains("+<h1>new</h1>"), "{diff}");
    assert!(session_ok);
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = end_of(&evs, "c1");
    assert!(!err && out.contains("Overwrote /srv/app/index.html"), "{out}");
    assert_eq!(s.fake.file("web", "/srv/app/index.html").as_deref(), Some("<h1>new</h1>\n"));
    let change = evs
        .iter()
        .find_map(|e| match e {
            Event::FileChanges { changes, .. } => changes.first().cloned(),
            _ => None,
        })
        .unwrap();
    assert_eq!((change.host.as_deref(), change.added, change.removed), (Some("web"), 1, 1));
    let backup = change.backup.clone().unwrap();
    let rec = h.record();
    assert_eq!(rec.file_changes["c1"][0].backup.as_deref(), Some(backup.as_str()));
    // The audit line has the hashes, not the content.
    let log = audit(&s);
    let w = log.iter().find(|l| l["tool"] == "ssh_write_file").unwrap();
    assert!(w["old_hash"].as_str().unwrap().starts_with("sha256:") && w["new_hash"].as_str().unwrap().starts_with("sha256:"));
    assert_eq!(w["decision"], "approved_session");
    assert!(!w.to_string().contains("<h1>"));

    // Restore: the preview diff goes back to the old content.
    let p = prism_engine::tools::ssh::restore_preview(&s.mgr, "t1", &backup).await.unwrap();
    assert!(p.diff.contains("-<h1>new</h1>") && p.diff.contains("+<h1>old</h1>"), "{}", p.diff);
    let fc = prism_engine::tools::ssh::restore(&s.mgr, "t1", &backup, &p.expect).await.unwrap();
    assert_eq!(s.fake.file("web", "/srv/app/index.html").as_deref(), Some("<h1>old</h1>\n"));
    assert!(fc.backup.is_some(), "a restore can be undone too");
    // A restore whose preview is out of date is refused.
    let p2 = prism_engine::tools::ssh::restore_preview(&s.mgr, "t1", fc.backup.as_deref().unwrap()).await.unwrap();
    s.fake.set_file("web", "/srv/app/index.html", "<h1>someone else</h1>\n");
    let e = prism_engine::tools::ssh::restore(&s.mgr, "t1", fc.backup.as_deref().unwrap(), &p2.expect).await.unwrap_err();
    assert!(e.contains("changed"), "{e}");
    assert_eq!(s.fake.file("web", "/srv/app/index.html").as_deref(), Some("<h1>someone else</h1>\n"));
}

#[tokio::test]
async fn stale_writes_are_refused() {
    let s = setup(&[("web", HostAccess::Ask)], FakeHost::default().file("/srv/app/app.conf", "port=80\n"));
    let mut h = start(
        vec![
            // Read, someone edits the file, write from the stale read.
            Step::Events(calls(&[("r1", "ssh_read_file", r#"{"host":"web","path":"app.conf"}"#)])),
            Step::Delayed(calls(&[("w1", "ssh_write_file", r#"{"host":"web","path":"app.conf","content":"port=8080\n"}"#)]), 400),
            // Read again, the write is described, the file changes before approval.
            Step::Events(calls(&[("r2", "ssh_read_file", r#"{"host":"web","path":"app.conf"}"#)])),
            Step::Events(calls(&[("w2", "ssh_write_file", r#"{"host":"web","path":"app.conf","content":"port=9090\n"}"#)])),
            Step::Events(text("ok")),
        ],
        opts(&s, &["web"], ApprovalPolicy::AlwaysAsk),
    );
    h.say("change the port");
    h.until(|e| matches!(e, Event::ToolCallEnd { call_id, .. } if call_id == "r1")).await;
    s.fake.set_file("web", "/srv/app/app.conf", "port=81\n");
    let evs = h.until(|e| matches!(e, Event::ToolCallEnd { call_id, .. } if call_id == "w1")).await;
    let (o1, e1) = end_of(&evs, "w1");
    assert!(e1 && o1.contains("changed on the host since you last read it"), "{o1}");
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "refused before asking");
    // Second round: the change happens while the user looks at the diff.
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, .. }) = evs.last().cloned() else { unreachable!() };
    s.fake.set_file("web", "/srv/app/app.conf", "port=82\n");
    h.send(Op::Approval { request_id, decision: ApprovalDecision::Approve });
    let (evs, _) = h.until_turn_complete().await;
    let (o2, e2) = end_of(&evs, "w2");
    assert!(e2 && o2.contains("Not written") && o2.contains("changed on the host after it was read"), "{o2}");
    assert_eq!(s.fake.file("web", "/srv/app/app.conf").as_deref(), Some("port=82\n"));
    // No backup is left for a write that didn't happen.
    let dir = s.home.path().join("ssh/backups/t1");
    let left = std::fs::read_dir(&dir).map(|d| d.count()).unwrap_or(0);
    assert_eq!(left, 0);
}

#[tokio::test]
async fn patches_change_several_files_with_one_approval() {
    let s = setup(&[("web", HostAccess::Trusted)], FakeHost::default().file("/srv/app/a.py", "def a():\n    return 1\n").file("/srv/app/old.txt", "bye\n"));
    let patch = "*** Begin Patch\n*** Update File: a.py\n@@ def a():\n-    return 1\n+    return 2\n*** Add File: ~/notes/new.md\n+# hi\n*** Delete File: old.txt\n*** End Patch";
    let args = serde_json::json!({"host": "web", "patch": patch}).to_string();
    let mut h = start(vec![Step::Events(calls(&[("p1", "ssh_apply_patch", &args)])), Step::Events(text("ok"))], opts(&s, &["web"], ApprovalPolicy::AlwaysAsk));
    h.say("patch");
    let kind = approve_next(&mut h, ApprovalDecision::Approve).await;
    let ApprovalKind::RemoteFileChange { path, diff, .. } = kind else { panic!() };
    assert_eq!(path, "/srv/app/a.py, ~/notes/new.md, /srv/app/old.txt");
    assert!(diff.contains("+    return 2") && diff.contains("+# hi") && diff.contains("-bye"), "{diff}");
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = end_of(&evs, "p1");
    assert!(!err, "{out}");
    assert_eq!(s.fake.file("web", "/srv/app/a.py").as_deref(), Some("def a():\n    return 2\n"));
    assert_eq!(s.fake.file("web", "/home/deploy/notes/new.md").as_deref(), Some("# hi\n"));
    assert!(s.fake.file("web", "/srv/app/old.txt").is_none());
    // A hunk that doesn't match changes nothing.
    let bad = serde_json::json!({"host": "web", "patch": "*** Begin Patch\n*** Update File: a.py\n-nope\n+x\n*** End Patch"}).to_string();
    let mut h2 = start(vec![Step::Events(calls(&[("p2", "ssh_apply_patch", &bad)])), Step::Events(text("ok"))], opts(&s, &["web"], ApprovalPolicy::FullAuto));
    h2.say("patch");
    let (evs, _) = h2.until_turn_complete().await;
    let (out, err) = end_of(&evs, "p2");
    assert!(err && out.contains("NOT applied"), "{out}");
}

#[tokio::test]
async fn tools_follow_attached_hosts_and_plan_mode() {
    let s = setup(&[("web", HostAccess::Ask)], FakeHost::default());
    let mut h = start(vec![Step::Events(text("a")), Step::Events(text("b")), Step::Events(text("c"))], opts(&s, &[], ApprovalPolicy::AlwaysAsk));
    h.say("one");
    h.until_turn_complete().await;
    h.send(Op::SetHosts { hosts: vec!["web".into(), "web".into()] });
    let ev = h.until(|e| matches!(e, Event::SessionConfigured { .. })).await;
    assert!(matches!(ev.last(), Some(Event::SessionConfigured { ssh_hosts, .. }) if ssh_hosts == &["web".to_string()]));
    h.say("two");
    h.until_turn_complete().await;
    h.send(Op::SetMode { mode: AgentMode::Plan });
    h.say("three");
    h.until_turn_complete().await;
    let reqs = h.provider.requests();
    assert!(!tool_names(&reqs[0]).iter().any(|n| n.starts_with("ssh_")), "no hosts, no ssh tools");
    assert_eq!(tool_names(&reqs[1]).iter().filter(|n| n.starts_with("ssh_")).count(), 4);
    let plan: Vec<String> = tool_names(&reqs[2]).into_iter().filter(|n| n.starts_with("ssh_")).collect();
    assert_eq!(plan, ["ssh_read_file"], "Plan mode reads only");
    assert_eq!(h.record().ssh_hosts, ["web"]);
    // A host removed from Settings is left out of the tools.
    let mut h3 = start(vec![Step::Events(text("x"))], opts(&s, &["gone"], ApprovalPolicy::AlwaysAsk));
    h3.say("x");
    h3.until_turn_complete().await;
    assert!(!tool_names(&h3.provider.requests()[0]).iter().any(|n| n.starts_with("ssh_")));
}

#[tokio::test]
async fn background_jobs_and_cancel_kill_the_remote_process_group() {
    let fh = FakeHost::default()
        .with(FakeCommand { pattern: "npm run dev".into(), output: "ready on http://localhost:3000\n".into(), forever: true, ..Default::default() })
        .with(FakeCommand { pattern: "sleep 100".into(), forever: true, ..Default::default() })
        .with(FakeCommand { pattern: "make build".into(), output: "building…\n".into(), forever: true, ..Default::default() });
    let s = setup(&[("web", HostAccess::Trusted)], fh);
    let bg = prism_engine::tools::Background::new();
    let mut o = opts(&s, &["web"], ApprovalPolicy::FullAuto);
    o.background = Some(bg.clone());
    let mut h = start(
        vec![
            Step::Events(calls(&[("b1", "ssh_exec", r#"{"host":"web","command":"npm run dev","background":true}"#)])),
            Step::Events(calls(&[("t1", "ssh_exec", r#"{"host":"web","command":"make build","timeout_secs":1}"#)])),
            Step::Events(calls(&[("s1", "shell_stop", r#"{"id":"bg1"}"#)])),
            Step::Events(text("ok")),
        ],
        o,
    );
    h.say("start the server");
    let (evs, _) = h.until_turn_complete().await;
    let (o1, e1) = end_of(&evs, "b1");
    assert!(!e1 && o1.contains("Started in the background") && o1.contains("remote pid"), "{o1}");
    let (o2, _) = end_of(&evs, "t1");
    assert!(o2.contains("moved to the background"), "{o2}");
    let (o3, e3) = end_of(&evs, "s1");
    assert!(!e3 && o3.contains("Stopped bg1"), "{o3}");
    let jobs = bg.list(Some("t1"));
    assert_eq!(jobs[0].host.as_deref(), Some("web"));
    assert!(jobs[0].pid.is_some());
    assert!(s.fake.kills.lock().unwrap().iter().any(|(p, sig)| Some(*p) == jobs[0].pid && sig == "TERM"), "{:?}", s.fake.kills.lock().unwrap());
    assert_eq!(jobs[1].status, BackgroundStatus::Running);

    // Interrupting a foreground command kills it on the host.
    let mut h2 = start(vec![Step::Events(calls(&[("c1", "ssh_exec", r#"{"host":"web","command":"sleep 100"}"#)]))], opts(&s, &["web"], ApprovalPolicy::FullAuto));
    h2.say("wait");
    h2.until(|e| matches!(e, Event::ToolCallBegin { .. })).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let before = s.fake.kills.lock().unwrap().len();
    h2.send(Op::Interrupt);
    let (_, reason) = h2.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(s.fake.kills.lock().unwrap().len() > before, "the remote group was killed");
    bg.stop_all(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn connection_failures_are_reported_plainly() {
    let fh = FakeHost { fail: Some(SshErrorInfo::new(SshErrorCode::HostKeyChanged, "The host's key changed.")), ..Default::default() };
    let s = setup(&[("old", HostAccess::Trusted)], fh);
    let mut h = start(vec![Step::Events(calls(&[("c1", "ssh_exec", r#"{"command":"ls"}"#)])), Step::Events(text("ok"))], opts(&s, &["old"], ApprovalPolicy::FullAuto));
    h.say("ls");
    let (evs, _) = h.until_turn_complete().await;
    let (out, err) = end_of(&evs, "c1");
    assert!(err && out.contains("[old] could not connect") && out.contains("don't retry"), "{out}");
}

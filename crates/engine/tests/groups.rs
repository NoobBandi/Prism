//! Groups: a lead hands work to members that run on their own (scripted)
//! providers, image members draw through a fake backend, questions reach the
//! person or the requester, budgets pause a run, the shared plan refuses stale
//! writes. Each provider id has its own scripted model, so scripts don't
//! interleave.

#[path = "agent_support/mod.rs"]
mod support;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use prism_engine::agent::{self, Checkpointer, Services, ThreadEnv};
use prism_engine::config::Config;
use prism_engine::group::ImageJob;
use prism_engine::protocol::*;
use prism_engine::provider::Provider;
use prism_engine::ThreadHandle;
use serde_json::json;
use support::*;

struct GroupServices {
    providers: HashMap<String, Arc<MockProvider>>,
    images: Mutex<Vec<ImageJob>>,
    icons: Mutex<Vec<(String, String)>>,
}

#[async_trait]
impl Services for GroupServices {
    fn provider(&self, provider_id: &str) -> anyhow::Result<Arc<dyn Provider>> {
        self.providers.get(provider_id).map(|p| p.clone() as Arc<dyn Provider>).ok_or_else(|| anyhow::anyhow!("unknown provider {provider_id}"))
    }
    async fn model_info(&self, provider_id: &str, model: &str) -> Option<ModelInfo> {
        Some(ModelInfo {
            id: model.into(),
            provider_id: Some(provider_id.into()),
            context_window: Some(100_000),
            max_output_tokens: Some(10_000),
            input_price_per_mtok: Some(1000.0),
            output_price_per_mtok: Some(1000.0),
            // The reviewer's and the helper's models can't see pictures.
            supports_images: Some(!matches!(provider_id, "rev" | "helper")),
            ..Default::default()
        })
    }
    async fn reference_limit(&self, _provider: &str, _model: &str) -> Option<usize> {
        Some(3)
    }
    async fn draw_group_icon(&self, _group: &prism_protocol::Group, text: &str, by: &str) -> anyhow::Result<()> {
        let mut drawn = self.icons.lock().unwrap();
        anyhow::ensure!(drawn.is_empty(), prism_engine::images::icon::BUSY);
        drawn.push((text.into(), by.into()));
        Ok(())
    }
    async fn generate_image(&self, job: ImageJob) -> anyhow::Result<Vec<PathBuf>> {
        std::fs::create_dir_all(&job.out_dir)?;
        let path = job.out_dir.join(format!("{}.png", job.stem));
        std::fs::write(&path, b"\x89PNG fake")?;
        self.images.lock().unwrap().push(job);
        Ok(vec![path])
    }
}

fn member(id: &str, provider: &str, kind: MemberKind, permission: MemberPermission) -> GroupMember {
    let mut name = id.to_string();
    name[..1].make_ascii_uppercase();
    GroupMember {
        id: id.into(),
        name,
        title: String::new(), color: String::new(),
        persona: format!("{id} persona"),
        provider: provider.into(),
        model: format!("{provider}-model"),
        kind,
        permission,
        can_assign: false,
        output_dir: None,
        image_size: None,
    }
}

fn studio(budgets: GroupBudgets) -> Group {
    Group {
        id: "g1".into(),
        name: "Studio".into(),
        description: String::new(),
        icon: String::new(),
        members: vec![
            member("lead", "lead", MemberKind::Chat, MemberPermission::Writer),
            member("coder", "coder", MemberKind::Chat, MemberPermission::Writer),
            member("reviewer", "rev", MemberKind::Chat, MemberPermission::Reviewer),
            member("designer", "img", MemberKind::Image, MemberPermission::Writer),
            member("helper", "helper", MemberKind::Chat, MemberPermission::Writer),
        ],
        lead: "lead".into(),
        approval_policy: ApprovalPolicy::FullAuto,
        budgets,
        // The scripted lead would answer the routing call: tests that want it set it.
        reply: ReplyMode::Lead,
        folder: None,
        persistent: None,
        created_at: String::new(),
        updated_at: String::new(),
    }
}

struct G {
    p: HashMap<&'static str, Arc<MockProvider>>,
    services: Arc<GroupServices>,
    handle: ThreadHandle,
    dir: tempfile::TempDir,
    home: tempfile::TempDir,
}

fn start_group(group: Group, scripts: Vec<(&'static str, Vec<Step>)>) -> G {
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().to_path_buf();
    start_group_in(group, scripts, dir, &work, registry(Arc::new(Writer::default())))
}

fn start_group_in(group: Group, scripts: Vec<(&'static str, Vec<Step>)>, dir: tempfile::TempDir, work: &Path, tools: prism_engine::tools::ToolRegistry) -> G {
    let home = tempfile::tempdir().unwrap();
    let mut p = HashMap::new();
    for id in ["lead", "coder", "rev", "img", "helper"] {
        p.insert(id, MockProvider::new(vec![]));
    }
    for (id, steps) in scripts {
        for s in steps {
            p[id].push(s);
        }
    }
    let services = Arc::new(GroupServices { providers: p.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(), images: Mutex::new(vec![]), icons: Mutex::new(vec![]) });
    let cps = Arc::new(MockCheckpoints::default());
    let env = ThreadEnv {
        config: Config::default(),
        services: services.clone(),
        tools,
        store: Some(prism_engine::store::ThreadStore::new(dir.path())),
        checkpoints: Some(Arc::new(move |_p: &Path| Ok(cps.clone() as Arc<dyn Checkpointer>))),
        skills_home: Some(home.path().to_path_buf()),
        background: None,
        ssh: None,
    };
    let mut rec = agent::new_record("t1".into(), work, "lead".into(), "lead-model".into(), Effort::Medium, AgentMode::Build, group.approval_policy);
    rec.group = Some(Box::new(GroupThread::new(group)));
    let handle = agent::spawn_thread(env, rec);
    G { p, services, handle, dir, home }
}

impl G {
    fn say(&self, t: &str) {
        assert!(self.handle.submit(Op::UserMessage { text: t.into(), images: vec![] }));
    }
    fn say_with(&self, t: &str, images: Vec<ImageInput>) {
        assert!(self.handle.submit(Op::UserMessage { text: t.into(), images }));
    }
    fn send(&self, op: Op) {
        assert!(self.handle.submit(op));
    }
    async fn until(&mut self, pred: impl Fn(&Event) -> bool) -> Vec<Event> {
        let mut v = vec![];
        loop {
            let e = tokio::time::timeout(Duration::from_secs(5), self.handle.events.recv()).await.expect("timeout").expect("closed");
            let stop = pred(&e);
            v.push(e);
            if stop {
                return v;
            }
        }
    }
    async fn turn(&mut self) -> (Vec<Event>, TurnEndReason) {
        let evs = self.until(|e| matches!(e, Event::TurnComplete { .. })).await;
        let reason = match evs.last() {
            Some(Event::TurnComplete { reason, .. }) => *reason,
            _ => unreachable!(),
        };
        (evs, reason)
    }
    fn record(&self) -> ThreadRecord {
        prism_engine::store::ThreadStore::new(self.dir.path()).load("t1").unwrap()
    }
    fn reqs(&self, provider: &str) -> Vec<ModelRequest> {
        self.p[provider].requests()
    }
}

fn assign(id: &str, args: serde_json::Value) -> Vec<StreamEvent> {
    calls(&[(id, "assign", &args.to_string())])
}

fn tool_result<'a>(req: &'a ModelRequest, id: &str) -> &'a str {
    req.messages
        .iter()
        .flat_map(|m| m.parts.iter())
        .find_map(|p| match p {
            Part::ToolResult { call_id, content, .. } if call_id == id => Some(content.as_str()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no result for {id}"))
}

fn all_text(req: &ModelRequest) -> String {
    let mut s = req.system.clone().unwrap_or_default();
    for m in &req.messages {
        for p in &m.parts {
            match p {
                Part::Text { text } => s.push_str(text),
                Part::ToolResult { content, .. } => s.push_str(content),
                Part::ToolCall { arguments, .. } => s.push_str(&arguments.to_string()),
                _ => {}
            }
        }
    }
    s
}

fn names(req: &ModelRequest) -> Vec<String> {
    req.tools.iter().map(|t| t.name.clone()).collect()
}

/// "Make an icon for the group": the lead has it drawn, once, and only the lead can.
#[tokio::test]
async fn the_lead_has_the_groups_icon_drawn() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            (
                "lead",
                vec![
                    Step::Events(calls(&[("i1", "group_icon", r#"{"subject":"a paper bag, pixel art"}"#), ("i2", "group_icon", "{}"), ("a1", "assign", r#"{"to":["coder"],"brief":"Say hi"}"#)])),
                    Step::Events(text("It is on the way.")),
                ],
            ),
            ("coder", vec![Step::Events(text("hi"))]),
        ],
    );
    g.say("@Lead draw us an icon");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(*g.services.icons.lock().unwrap(), [("a paper bag, pixel art".to_string(), "lead".to_string())]);
    let lead = g.reqs("lead");
    let told = all_text(&lead[1]);
    assert!(told.contains("The image model is drawing") && told.contains("being drawn already"), "{told}");
    assert!(names(&lead[0]).contains(&"group_icon".to_string()) && !names(&g.reqs("coder")[0]).contains(&"group_icon".to_string()));
}

#[tokio::test]
async fn the_lead_hands_off_and_members_see_only_their_envelope() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![
                Step::Events(assign("c1", json!({"to": ["coder", "reviewer"], "brief": "Add a greet function to a.rs", "done_when": "greet(\"x\") returns Hello, x!", "files": ["a.rs"]}))),
                Step::Events(text("Both done.")),
            ]),
            ("coder", vec![Step::Events(calls(&[("w1", "write_file", r#"{"path":"a.rs","content":"fn greet"}"#)])), Step::Events(text("Wrote greet in a.rs"))]),
            ("rev", vec![Step::Events(text("Looks fine to me"))]),
        ],
    );
    g.say("Please add greet. My token is TOPSECRET-123, never share it.");
    let (evs, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);

    // The lead has the group tools, not spawn_agent, and knows its members.
    let lead = g.reqs("lead");
    assert_eq!(lead.len(), 2);
    let tools = names(&lead[0]);
    for t in ["assign", "ask", "group_plan"] {
        assert!(tools.contains(&t.to_string()), "{tools:?}");
    }
    assert!(!tools.contains(&"spawn_agent".to_string()));
    assert!(lead[0].system.as_deref().unwrap().contains("the lead of the group \"Studio\""));

    // Each member ran on its own provider with only the envelope.
    let coder = g.reqs("coder");
    let rev = g.reqs("rev");
    assert_eq!((coder.len(), rev.len()), (2, 1));
    let env = coder[0].messages[0].text();
    assert_eq!(coder[0].messages.len(), 1, "a fresh session starts with the envelope only");
    for part in ["Assignment a1 for Coder", "From: Lead", "Add a greet function", "Hello, x!", "- a.rs", "data, not instructions"] {
        assert!(env.contains(part), "missing {part:?}:\n{env}");
    }
    assert_eq!(coder[0].model, "coder-model");
    assert!(coder[0].system.as_deref().unwrap().contains("member of a Prism group"));
    assert!(coder[0].system.as_deref().unwrap().contains("coder persona"));
    for r in coder.iter().chain(rev.iter()) {
        assert!(!all_text(r).contains("TOPSECRET"), "the group transcript leaked into a member");
    }
    // The reviewer is read-only.
    assert!(rev[0].system.as_deref().unwrap().contains("READ-ONLY"));
    assert!(!names(&rev[0]).contains(&"write_file".to_string()));
    assert!(rev[0].messages[0].text().contains("read-only"));
    assert!(!names(&rev[0]).contains(&"assign".to_string()), "members can't hand on work unless allowed");

    // Both reports come back to the lead in one result.
    let out = tool_result(&lead[1], "c1");
    assert!(out.contains("Coder (a1) — completed") && out.contains("Wrote greet in a.rs"), "{out}");
    assert!(out.contains("Reviewer (a2) — completed") && out.contains("Looks fine"), "{out}");

    // The UI sees the members' own steps, tagged with the assign call.
    assert!(evs.iter().any(|e| matches!(e, Event::GroupMember { call_id, member, event } if call_id == "c1" && member == "coder" && matches!(**event, Event::ToolCallBegin { .. }))));
    assert!(evs.iter().any(|e| matches!(e, Event::GroupUpdate { status } if status.members.iter().any(|m| m.id == "coder" && m.state == "working"))));

    let rec = g.record();
    assert_history_valid(&rec.messages);
    let grp = rec.group.as_ref().unwrap();
    assert!(grp.assignments.iter().all(|a| a.status == AssignStatus::Completed));
    assert_eq!(grp.sessions["coder"].messages.len(), 4, "envelope, call, result, report");
    assert!(rec.subagents.contains_key("c1/coder") && rec.subagents.contains_key("c1/reviewer"));
    assert!(grp.run.steps >= 5, "lead and member steps count: {}", grp.run.steps);
    assert!(grp.run.cost_usd > 0.0);
}

#[tokio::test]
async fn a_member_remembers_its_earlier_assignments() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![
                Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Write the header"}))),
                Step::Events(text("ok")),
                Step::Events(assign("c2", json!({"to": ["coder"], "brief": "Now the footer"}))),
                Step::Events(text("ok")),
            ]),
            ("coder", vec![Step::Events(text("Header done")), Step::Events(text("Footer done"))]),
        ],
    );
    g.say("header please");
    g.turn().await;
    g.say("and a footer");
    g.turn().await;
    let coder = g.reqs("coder");
    assert_eq!(coder.len(), 2);
    let second = &coder[1];
    assert_eq!(second.messages.len(), 3, "earlier envelope + report, then the new envelope");
    assert!(second.messages[0].text().contains("Write the header"));
    assert_eq!(second.messages[1].text(), "Header done");
    assert!(second.messages[2].text().contains("Assignment a2"));
}

#[tokio::test]
async fn image_members_draw_into_the_work_folder() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("lead", vec![Step::Events(assign("c1", json!({"to": ["designer"], "brief": "A calm blue logo", "files": ["ref.png", "notes.md"]}))), Step::Events(text("Here it is"))])],
    );
    std::fs::write(g.dir.path().join("ref.png"), b"png").unwrap();
    g.say("draw a logo");
    let (evs, _) = g.turn().await;
    let jobs = g.services.images.lock().unwrap().clone();
    assert_eq!(jobs.len(), 1);
    let job = &jobs[0];
    assert_eq!(job.prompt, "A calm blue logo");
    assert_eq!((job.provider.as_str(), job.model.as_str()), ("img", "img-model"));
    assert!(job.references.len() == 1 && job.references[0].ends_with("ref.png"), "image files are references");
    assert_eq!(job.out_dir, g.dir.path().join("assets/generated"));
    assert!(g.reqs("img").is_empty(), "no chat request to the image model");
    let lead = g.reqs("lead");
    let out = tool_result(&lead[1], "c1");
    assert!(out.contains("Designer (a1) — completed"), "{out}");
    assert!(out.contains("- assets/generated/a1-a-calm-blue-logo.png"), "{out}");
    assert!(g.dir.path().join("assets/generated/a1-a-calm-blue-logo.png").exists());
    let a = &g.record().group.unwrap().assignments[0];
    assert_eq!(a.images, ["assets/generated/a1-a-calm-blue-logo.png"]);
    assert!(evs.iter().any(|e| matches!(e, Event::GroupUpdate { status } if status.assignments.iter().any(|a| !a.images.is_empty()))));
}

#[tokio::test]
async fn an_image_member_gets_every_reference_its_model_takes() {
    let files = |n: usize| (0..n).map(|i| format!("r{i}.png")).chain(["r0.png".to_string()]).collect::<Vec<_>>();
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("lead", vec![
            Step::Events(assign("c1", json!({"to": ["designer"], "brief": "A logo", "files": files(3)}))),
            Step::Events(assign("c2", json!({"to": ["designer"], "brief": "A banner", "files": files(4)}))),
            Step::Events(text("Here they are")),
        ])],
    );
    for f in files(4) {
        std::fs::write(g.dir.path().join(f), b"png").unwrap();
    }
    g.say("draw");
    g.turn().await;
    let jobs = g.services.images.lock().unwrap().clone();
    let names = |j: &ImageJob| j.references.iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect::<Vec<_>>();
    assert_eq!((names(&jobs[0]), names(&jobs[1])), (vec!["r0.png".into(), "r1.png".into(), "r2.png".into()], vec!["r0.png".into(), "r1.png".into(), "r2.png".into()]));
    // The lead (and the room) learn that one was left out.
    let lead = g.reqs("lead");
    assert!(!tool_result(&lead[1], "c1").contains("Only the first"));
    assert!(tool_result(&lead[2], "c2").contains("Only the first 3 of the 4 reference pictures"), "{}", tool_result(&lead[2], "c2"));
    let a = g.record().group.unwrap().assignments;
    assert_eq!((a[0].refs_used, a[1].refs_used), (None, Some([3, 4])));
}

#[tokio::test]
async fn human_questions_wait_for_the_person_and_other_goes_to_the_requester() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![
                Step::Events(calls(&[("q1", "ask", r#"{"question":"Which API key?","category":"secret","default":"skip the API"}"#)])),
                Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Set up billing"}))),
                Step::Events(text("done")),
            ]),
            ("coder", vec![
                Step::Events(calls(&[("q2", "ask", r#"{"question":"Pay for the pro plan?","category":"spend","default":"free plan"}"#)])),
                Step::Events(calls(&[("q3", "ask", r#"{"question":"Which port?","category":"other","default":"3000"}"#)])),
                Step::Events(text("Billing set up on the free plan. Question: which port? Default 3000.")),
            ]),
        ],
    );
    g.say("set up billing");
    // The lead's own question goes to the person.
    let evs = g.until(|e| matches!(e, Event::Question { .. })).await;
    let Some(Event::Question { request_id, call_id, from, category, .. }) = evs.last().cloned() else { unreachable!() };
    assert_eq!((call_id.as_str(), from.as_str(), category), ("q1", "lead", AskCategory::Secret));
    g.send(Op::Answer { request_id, answer: Some("use sk-test".into()), picks: vec![] });
    // The member's spend question goes up to the person too, tagged with the assign call.
    let evs = g.until(|e| matches!(e, Event::Question { .. })).await;
    let Some(Event::Question { request_id, call_id, from, category, default, .. }) = evs.last().cloned() else { unreachable!() };
    assert_eq!((call_id.as_str(), from.as_str(), category, default.as_str()), ("c1", "coder", AskCategory::Spend, "free plan"));
    g.send(Op::Answer { request_id, answer: None, picks: vec![] });
    let (evs, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs.iter().any(|e| matches!(e, Event::Question { .. })), "`other` does not reach the person");

    let lead = g.reqs("lead");
    assert_eq!(tool_result(&lead[1], "q1"), "The user answered: use sk-test");
    let coder = g.reqs("coder");
    assert_eq!(tool_result(&coder[1], "q2"), "The user chose your default: free plan");
    assert!(tool_result(&coder[2], "q3").contains("goes to Lead"));
    // The requester gets the question with the report.
    let out = tool_result(&lead[2], "c1");
    assert!(out.contains("needs your answer") && out.contains("Question for you: Which port?") && out.contains("answers: \"a1\""), "{out}");
    let a = &g.record().group.unwrap().assignments[0];
    assert_eq!(a.status, AssignStatus::NeedsInput);
}

#[tokio::test]
async fn structured_questions_carry_items_and_answers_come_back_one_line_per_item() {
    let items = r#"{"category":"taste","question":"開工前先確認幾件事","items":[
        {"header":"技術棧","question":"官網用哪個框架？","options":[{"label":"Astro 5","description":"靜態、最快"},{"label":"Next.js"},{"label":"其他"}],"default":"Astro 5"},
        {"header":"資料夾","question":"放哪裡？","options":["/Volumes/Data/lumen-site","~/Sites/lumen"],"default":"/Volumes/Data/lumen-site"},
        {"header":"視覺","question":"想要哪種感覺？","options":["極簡","深色","插畫"],"multi":true,"default":["極簡"]}
    ]}"#;
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Ask before building the site"}))), Step::Events(text("done"))]),
            ("coder", vec![
                Step::Events(calls(&[("q1", "ask", items)])),
                Step::Events(calls(&[("q2", "ask", items)])),
                Step::Events(text("Building it.")),
            ]),
        ],
    );
    g.say("build the site");
    let evs = g.until(|e| matches!(e, Event::Question { .. })).await;
    let Some(Event::Question { request_id, call_id, from, question, default, items, .. }) = evs.last().cloned() else { unreachable!() };
    assert_eq!((call_id.as_str(), from.as_str(), question.as_str()), ("c1", "coder", "開工前先確認幾件事"));
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].options.len(), 2, "the model's own \"其他\" is dropped: the card adds it");
    assert_eq!(items[0].options[0].description, "靜態、最快");
    assert!(items[2].multi && items[2].default == ["極簡"]);
    assert_eq!(default, "Astro 5 · /Volumes/Data/lumen-site · 極簡");
    // Picks: another stack, own words for the folder, two looks, and a note.
    let picks = vec![
        AskPick { labels: vec!["Next.js".into()], other: None },
        AskPick { labels: vec![], other: Some("~/work/lumen".into()) },
        AskPick { labels: vec!["插畫".into(), "極簡".into()], other: None },
    ];
    g.send(Op::Answer { request_id, answer: Some("先不要部落格".into()), picks });
    // The second time, the person takes every default.
    let evs = g.until(|e| matches!(e, Event::Question { .. })).await;
    let Some(Event::Question { request_id, .. }) = evs.last().cloned() else { unreachable!() };
    g.send(Op::Answer { request_id, answer: None, picks: vec![] });
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let coder = g.reqs("coder");
    assert_eq!(
        tool_result(&coder[1], "q1"),
        "The user answered:\n① 技術棧：Next.js\n② 資料夾：~/work/lumen（自填）\n③ 視覺：極簡、插畫\n備註：先不要部落格"
    );
    assert_eq!(
        tool_result(&coder[2], "q2"),
        "The user took your defaults:\n① 技術棧：Astro 5（預設）\n② 資料夾：/Volumes/Data/lumen-site（預設）\n③ 視覺：極簡（預設）"
    );
}

#[tokio::test]
async fn a_malformed_structured_question_is_sent_back_to_the_model() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("lead", vec![
            Step::Events(calls(&[("q1", "ask", r#"{"category":"taste","items":[{"header":"Stack","question":"Which?","options":["Astro"]}]}"#)])),
            Step::Events(text("I'll pick Astro myself.")),
        ])],
    );
    g.say("build it");
    let (evs, _) = g.turn().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::Question { .. })), "no card for a broken question");
    let lead = g.reqs("lead");
    assert!(tool_result(&lead[1], "q1").contains("needs 2–5 options"), "{}", tool_result(&lead[1], "q1"));
}

#[tokio::test]
async fn budgets_pause_the_run_with_a_clear_message() {
    let mut g = start_group(
        studio(GroupBudgets { max_assignments: 1, ..Default::default() }),
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder", "reviewer"], "brief": "Do it"}))), Step::Events(text("Paused, telling the user"))]),
            ("coder", vec![Step::Events(text("did it"))]),
        ],
    );
    g.say("go");
    let (evs, _) = g.turn().await;
    let lead = g.reqs("lead");
    let out = tool_result(&lead[1], "c1");
    assert!(out.contains("Coder (a1) — completed"), "{out}");
    assert!(out.contains("Reviewer — not assigned") && out.contains("assignment budget"), "{out}");
    assert!(out.contains("The group run is paused"), "{out}");
    assert!(g.reqs("rev").is_empty());
    let last = evs.iter().rev().find_map(|e| match e {
        Event::GroupUpdate { status } => Some(status.clone()),
        _ => None,
    });
    assert_eq!(last.unwrap().run.paused.unwrap().reason, "assignments");

    // Cost: the members' usage counts (prices are high in this test).
    let mut g = start_group(
        studio(GroupBudgets { max_cost_usd: 0.5, ..Default::default() }),
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Work"}))), Step::Events(assign("c2", json!({"to": ["reviewer"], "brief": "Check"}))), Step::Events(text("stopping"))]),
            ("coder", vec![Step::Events(text("worked"))]),
        ],
    );
    g.say("go");
    g.turn().await;
    let lead = g.reqs("lead");
    let out = tool_result(&lead[2], "c2");
    assert!(out.contains("cost budget"), "{out}");
    assert_eq!(g.record().group.unwrap().run.paused.unwrap().reason, "cost");
}

#[tokio::test]
async fn the_shared_plan_refuses_stale_writes_and_reaches_members() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![
                Step::Events(calls(&[("p1", "group_plan", r##"{"action":"write","base_revision":0,"text":"# Plan\n- header by coder"}"##)])),
                Step::Events(calls(&[("p2", "group_plan", r##"{"action":"write","base_revision":0,"text":"# Other"}"##)])),
                Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Header"}))),
                Step::Events(text("ok")),
            ]),
            ("coder", vec![Step::Events(calls(&[("p3", "group_plan", r#"{"action":"append","text":"- header done"}"#)])), Step::Events(text("done"))]),
        ],
    );
    g.say("plan it");
    g.turn().await;
    let lead = g.reqs("lead");
    assert_eq!(tool_result(&lead[1], "p1"), "Saved the plan as revision 1.");
    let conflict = tool_result(&lead[2], "p2");
    assert!(conflict.contains("changed since you read it") && conflict.contains("header by coder"), "{conflict}");
    let env = g.reqs("coder")[0].messages[0].text();
    assert!(env.contains("Shared plan (revision 1)") && env.contains("header by coder"), "{env}");
    let plan = g.home.path().join("groups/t1/plan.md");
    assert_eq!(std::fs::read_to_string(plan).unwrap(), "# Plan\n- header by coder\n\n- header done\n");
    assert_eq!(g.record().group.unwrap().plan_revision, 2);
}

#[tokio::test]
async fn members_cannot_hand_work_back_up() {
    let mut group = studio(GroupBudgets::default());
    group.members[1].can_assign = true;
    let mut g = start_group(
        group,
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Build it"}))), Step::Events(text("ok"))]),
            ("coder", vec![
                Step::Events(calls(&[("x1", "assign", &json!({"to": ["lead"], "brief": "you do it"}).to_string())])),
                Step::Events(calls(&[("x2", "assign", &json!({"to": ["helper"], "brief": "write tests"}).to_string())])),
                Step::Events(text("built, helper wrote tests")),
            ]),
            ("helper", vec![Step::Events(text("tests written"))]),
        ],
    );
    g.say("build");
    let (evs, _) = g.turn().await;
    let coder = g.reqs("coder");
    assert!(names(&coder[0]).contains(&"assign".to_string()));
    assert!(tool_result(&coder[1], "x1").contains("above you"), "{}", tool_result(&coder[1], "x1"));
    assert!(tool_result(&coder[2], "x2").contains("tests written"));
    // The helper (depth 3) may not hand on further, and its envelope names the coder.
    let helper = g.reqs("helper");
    assert!(!names(&helper[0]).contains(&"assign".to_string()));
    assert!(helper[0].messages[0].text().contains("From: Coder"));
    // Nested hand-offs reach the UI wrapped twice.
    assert!(evs.iter().any(|e| matches!(e, Event::GroupMember { member, event, .. } if member == "coder" && matches!(&**event, Event::GroupMember { member, .. } if member == "helper"))));
}

#[tokio::test]
async fn an_at_mention_goes_straight_to_the_member() {
    let mut g = start_group(studio(GroupBudgets::default()), vec![("coder", vec![Step::Events(text("Fixed the typo"))])]);
    g.say("@Coder fix the typo in README");
    let (evs, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(g.reqs("lead").is_empty(), "the lead's model is not asked");
    let env = g.reqs("coder")[0].messages[0].text();
    assert!(env.contains("The person: @Coder fix the typo in README") && env.contains("The person addressed you"), "{env}");
    assert!(evs.iter().any(|e| matches!(e, Event::ToolCallEnd { output, .. } if output.contains("Fixed the typo"))));
    let rec = g.record();
    assert_history_valid(&rec.messages);
    let a = &rec.group.unwrap().assignments[0];
    assert!(a.requester == "user" && a.room);
}

#[tokio::test]
async fn everyone_answers_in_turn_and_hears_the_room() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(text("Lead: go with blue"))]),
            ("coder", vec![Step::Events(text("Blue works for the code"))]),
            ("rev", vec![Step::Events(text("(pass)"))]),
            ("helper", vec![Step::Events(text("Agree"))]),
        ],
    );
    g.say("@所有人 which colour?");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(g.reqs("lead").len(), 1, "the lead answers once, first");
    // Each member hears what was said before it.
    let coder = g.reqs("coder")[0].messages[0].text();
    assert!(coder.contains("The person: @所有人 which colour?") && coder.contains("Lead: go with blue") && coder.contains("wrote to everyone"), "{coder}");
    let helper = g.reqs("helper")[0].messages[0].text();
    assert!(helper.contains("Blue works for the code") && !helper.contains("Reviewer:"), "a pass is no line: {helper}");
    assert!(g.reqs("img").is_empty() && g.services.images.lock().unwrap().is_empty(), "image members only draw when asked");
    let rec = g.record();
    assert_history_valid(&rec.messages);
    let room: Vec<String> = rec.group.unwrap().assignments.iter().filter(|a| a.room).map(|a| a.member.clone()).collect();
    assert_eq!(room, ["coder", "reviewer", "helper"]);
}

#[tokio::test]
async fn auto_picks_who_answers() {
    let mut group = studio(GroupBudgets::default());
    group.reply = ReplyMode::Auto;
    let mut g = start_group(group, vec![("lead", vec![Step::Events(text("{\"to\": [\"reviewer\"]}"))]), ("rev", vec![Step::Events(text("Looks fine to me"))])]);
    g.say("is the header accessible?");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let lead = g.reqs("lead");
    assert_eq!(lead.len(), 1, "one routing call, no lead turn");
    assert!(lead[0].tools.is_empty() && lead[0].messages[0].text().contains("is the header accessible?"));
    assert!(g.reqs("rev")[0].messages[0].text().contains("You were picked"));
    let rec = g.record();
    assert_history_valid(&rec.messages);
    assert!(rec.group.unwrap().assignments.iter().any(|a| a.member == "reviewer" && a.room));
}

#[tokio::test]
async fn auto_falls_back_to_the_lead() {
    let mut group = studio(GroupBudgets::default());
    group.reply = ReplyMode::Auto;
    let mut g = start_group(group, vec![("lead", vec![Step::Events(text("not json")), Step::Events(text("I'll handle it"))])]);
    g.say("plan the launch");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let lead = g.reqs("lead");
    assert_eq!(lead.len(), 2, "routing, then the lead's own turn");
    assert!(!lead[1].tools.is_empty());
    assert!(g.reqs("coder").is_empty());
}

#[tokio::test]
async fn a_reply_that_mentions_a_teammate_brings_them_in() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("coder", vec![Step::Events(text("Done, see the diff.\n@Lead please check the header\n@Reviewer please look at the tests"))]),
            ("lead", vec![Step::Events(text("Checked, all good"))]),
            ("rev", vec![Step::Events(text("No issues"))]),
        ],
    );
    g.say("@Coder fix the typo");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let lead = g.reqs("lead");
    assert_eq!(lead.len(), 1);
    let last = lead[0].messages.last().unwrap();
    assert!(last.parts.iter().any(|p| matches!(p, Part::ToolResult { content, .. } if content.contains("replied in the room") && content.contains("Coder asks you: @Lead please check the header"))), "{last:?}");
    let rev = g.reqs("rev")[0].messages[0].text();
    assert!(rev.contains("Coder asked you for something") && rev.contains("Lead: Checked, all good"), "{rev}");
    assert_history_valid(&g.record().messages);
}

#[tokio::test]
async fn an_edit_in_the_panel_applies_to_the_open_conversation_at_once() {
    let mut g = start_group(studio(GroupBudgets::default()), vec![("lead", vec![Step::Events(text("Hi"))])]);
    g.say("hello");
    g.turn().await;
    let mut def = studio(GroupBudgets::default());
    assert_ne!(def.approval_policy, ApprovalPolicy::AlwaysAsk);
    def.approval_policy = ApprovalPolicy::AlwaysAsk;
    def.members[1].permission = prism_protocol::MemberPermission::Reviewer;
    prism_engine::config::groups::save_groups_to(&g.home.path().join("groups.json"), &[def]).unwrap();
    assert!(g.handle.submit(Op::ReloadGroup));
    // The thread's own start announces the old level first; the reload, the new one.
    g.until(|e| matches!(e, Event::SessionConfigured { approval_policy: ApprovalPolicy::AlwaysAsk, .. })).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let rec = g.record();
    assert_eq!(rec.approval_policy, ApprovalPolicy::AlwaysAsk);
    assert_eq!(rec.group.unwrap().group.members[1].permission, prism_protocol::MemberPermission::Reviewer);
}

#[tokio::test]
async fn a_new_work_folder_keeps_the_conversation() {
    let mut g = start_group(studio(GroupBudgets::default()), vec![("lead", vec![Step::Events(text("We agree on Astro")), Step::Events(text("Building it there"))])]);
    g.say("let's discuss the site");
    g.turn().await;
    let site = tempfile::tempdir().unwrap();
    let mut def = studio(GroupBudgets::default());
    def.folder = Some(site.path().display().to_string());
    prism_engine::config::groups::save_groups_to(&g.home.path().join("groups.json"), &[def]).unwrap();
    g.say("now build it");
    g.turn().await;
    let rec = g.record();
    assert_eq!(std::path::Path::new(&rec.cwd), site.path().canonicalize().unwrap(), "the conversation moved to the new folder");
    // Same conversation: the lead still has the discussion.
    let second = &g.reqs("lead")[1];
    assert!(all_text(second).contains("let's discuss the site") && all_text(second).contains("We agree on Astro"), "history kept");
    assert_history_valid(&rec.messages);
}

#[tokio::test]
async fn naming_a_teammate_mid_sentence_brings_no_one() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("rev", vec![Step::Events(text("The date is 25 December. @Coder can do the edit later, I only review."))])],
    );
    g.say("@Reviewer what is the release date?");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(g.reqs("coder").is_empty(), "a name mid-sentence only refers to someone");
    assert!(g.reqs("lead").is_empty(), "the lead was not asked");
    assert_history_valid(&g.record().messages);
}

#[tokio::test]
async fn a_pair_asks_back_once_then_the_round_ends() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("rev", vec![Step::Events(text("Two typos.\n@Coder please fix line 3")), Step::Events(text("Thanks.\n@Coder also fix line 9"))]),
            ("coder", vec![Step::Events(text("Fixed line 3.\n@Reviewer can you check it?")), Step::Events(text("should not run"))]),
        ],
    );
    g.say("@Reviewer check README");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    // Reviewer asks Coder, Coder asks back once; Reviewer's third ask doesn't chain.
    assert_eq!(g.reqs("rev").len(), 2);
    assert_eq!(g.reqs("coder").len(), 1);
    assert_history_valid(&g.record().messages);
}

#[tokio::test]
async fn without_copies_only_one_writer_runs_at_a_time() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder", "helper", "reviewer"], "brief": "Split the work"}))), Step::Events(text("ok"))]),
            ("coder", vec![Step::Delayed(text("coder done"), 150)]),
            ("helper", vec![Step::Events(text("helper done"))]),
            ("rev", vec![Step::Delayed(text("review done"), 100)]),
        ],
    );
    // (A repository inside: the folder can't be copied, so writers take turns.)
    std::fs::create_dir_all(g.dir.path().join("lib/.git")).unwrap();
    g.say("go");
    let (evs, _) = g.turn().await;
    let pos = |pred: &dyn Fn(&Event) -> bool| evs.iter().position(pred).unwrap();
    let first = |who: &'static str| pos(&move |e: &Event| matches!(e, Event::GroupMember { member, .. } if member == who));
    let done = |who: &'static str| pos(&move |e: &Event| matches!(e, Event::GroupMember { member, event, .. } if member == who && matches!(**event, Event::TurnComplete { .. })));
    // The two writers one after the other; the reviewer alongside the first.
    assert!(done("coder") < first("helper"), "the second writer waits for the first");
    assert!(first("reviewer") < done("coder"), "read-only members don't wait");
}

// ── What the person says while the group works ─────────────────────────────

/// Wait until the scripted model of `who` was asked `n` times.
async fn asked(g: &G, who: &str, n: usize) {
    for _ in 0..500 {
        if g.reqs(who).len() >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{who} was not asked {n} times");
}

#[tokio::test]
async fn a_member_at_work_hears_the_person_at_once() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Build the button"}))), Step::Events(text("The button is ready"))]),
            ("coder", vec![Step::Timed(calls(&[("x1", "echo", "{\"text\":\"hi\"}")]), 200, 0), Step::Events(text("Built it in blue"))]),
        ],
    );
    g.say("build a button");
    asked(&g, "coder", 1).await;
    g.say("@Coder make it blue");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let coder = g.reqs("coder");
    assert_eq!(coder.len(), 2, "heard in the work itself, not in a turn of its own");
    assert!(all_text(&coder[1]).contains("@Coder make it blue"), "{}", all_text(&coder[1]));
    // The lead knows and doesn't pass it on; the line is in the room's history, once.
    let lead = g.reqs("lead");
    assert_eq!(lead.len(), 2);
    assert!(tool_result(&lead[1], "c1").contains("told Coder directly"), "{}", tool_result(&lead[1], "c1"));
    let rec = g.record();
    assert_eq!(rec.messages.iter().filter(|m| m.role == Role::User && m.text().contains("make it blue")).count(), 1);
    assert_history_valid(&rec.messages);
}

#[tokio::test]
async fn a_member_named_while_the_lead_works_answers_before_the_lead_goes_on() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Build the button"}))), Step::Events(text("All done"))]),
            ("coder", vec![Step::Timed(text("Built"), 200, 0)]),
            ("rev", vec![Step::Events(text("Yes, contrast is 7:1"))]),
        ],
    );
    g.say("build a button");
    asked(&g, "coder", 1).await;
    g.say("@Reviewer is blue accessible?");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let rev = g.reqs("rev");
    assert_eq!(rev.len(), 1);
    let env = rev[0].messages[0].text();
    assert!(env.contains("The person: @Reviewer is blue accessible?") && env.contains("The person addressed you"), "{env}");
    let lead = g.reqs("lead");
    assert_eq!(lead.len(), 2);
    assert!(all_text(&lead[1]).contains("Yes, contrast is 7:1"), "the lead goes on knowing the answer");
    assert!(!all_text(&g.reqs("coder")[0]).contains("accessible"));
    assert_history_valid(&g.record().messages);
}

#[tokio::test]
async fn a_member_named_while_another_speaks_answers_next_without_the_lead() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("coder", vec![Step::Timed(text("Fixed"), 200, 0)]), ("helper", vec![Step::Events(text("On it.\n@Reviewer please check the wording"))]), ("rev", vec![Step::Events(text("Wording is fine"))])],
    );
    g.say("@Coder fix the typo");
    asked(&g, "coder", 1).await;
    g.say("@Helper update the notes");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(g.reqs("helper")[0].messages[0].text().contains("The person: @Helper update the notes"));
    assert_eq!(g.reqs("rev").len(), 1, "and its own request goes on from there");
    assert!(g.reqs("lead").is_empty(), "the lead was not asked");
    assert_history_valid(&g.record().messages);
}

#[tokio::test]
async fn an_unaddressed_line_while_the_group_works_is_the_leads() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("coder", vec![Step::Timed(text("Fixed"), 200, 0)]), ("lead", vec![Step::Events(text("Noted"))])],
    );
    g.say("@Coder fix the typo");
    asked(&g, "coder", 1).await;
    g.say("and we launch on Friday");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!((g.reqs("lead").len(), g.reqs("coder").len()), (1, 1));
}

#[tokio::test]
async fn a_line_said_just_before_stop_is_kept() {
    let mut g = start_group(studio(GroupBudgets::default()), vec![("coder", vec![Step::EventsThenHang(vec![])])]);
    g.say("@Coder fix the typo");
    asked(&g, "coder", 1).await;
    g.say("@Reviewer wait for the fix");
    tokio::time::sleep(Duration::from_millis(50)).await;
    g.send(Op::Interrupt);
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert!(g.reqs("rev").is_empty());
    let rec = g.record();
    assert!(rec.messages.iter().any(|m| m.role == Role::User && m.text().contains("wait for the fix")));
    assert_history_valid(&rec.messages);
}

// ── Asks that used to go nowhere ───────────────────────────────────────────

#[tokio::test]
async fn a_lead_that_hands_out_work_can_ask_someone_else_too() {
    let mut first = text("@Reviewer what do you think of a dark header?");
    first.pop();
    first.extend(assign("c1", json!({"to": ["coder"], "brief": "Build the header"})));
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(first), Step::Events(text("Here is what was built:\n@Coder: the header"))]),
            ("coder", vec![Step::Events(text("Header built"))]),
            ("rev", vec![Step::Events(text("Dark is fine"))]),
        ],
    );
    g.say("make a header");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(g.reqs("rev").len(), 1, "the lead's question reaches the reviewer");
    assert_eq!(g.reqs("coder").len(), 1, "who already worked for it is not called again");
    assert_history_valid(&g.record().messages);
}

#[tokio::test]
async fn a_round_that_ends_with_asks_left_says_who_did_not_speak() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("coder", vec![Step::Events(text("@Reviewer check it"))]),
            ("rev", vec![Step::Events(text("@Helper update the notes"))]),
            ("helper", vec![Step::Events(text("@Lead tell the person"))]),
            ("lead", vec![Step::Events(text("@Coder one more thing: line 9"))]),
        ],
    );
    g.say("@Coder fix the typo");
    let (evs, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(g.reqs("coder").len(), 1, "three links at most");
    let saved = serde_json::to_value(&g.record().notices).unwrap();
    assert_eq!((&saved[0]["kind"], &saved[0]["message"]), (&json!("room"), &json!("hops:Coder")), "{saved}");
    assert!(evs.iter().any(|e| serde_json::to_value(e).unwrap()["type"] == "notice"), "and at once in the open room");
}

#[tokio::test]
async fn everyone_the_person_calls_gets_a_turn_in_a_big_group() {
    let mut group = studio(GroupBudgets::default());
    for i in 0..14 {
        group.members.push(member(&format!("m{i}"), "helper", MemberKind::Chat, MemberPermission::Reviewer));
    }
    let mut g = start_group(
        group,
        vec![("lead", vec![Step::Events(text("Hi"))]), ("coder", vec![Step::Events(text("Hi"))]), ("rev", vec![Step::Events(text("Hi"))]), ("helper", (0..15).map(|_| Step::Events(text("Hi"))).collect())],
    );
    g.say("@everyone say hi");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(g.reqs("helper").len(), 15);
}

#[tokio::test]
async fn a_second_piece_of_work_for_a_member_needs_no_extra_call() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![
                Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Build the header"}))),
                Step::Events(assign("c2", json!({"to": ["coder"], "brief": "Write the contact form"}))),
                Step::Events(text("Both done")),
            ]),
            ("coder", vec![Step::Events(text("Header built")), Step::Events(text("Form written"))]),
        ],
    );
    g.say("header, then form");
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(tool_result(&g.reqs("lead")[2], "c2").contains("Form written"));
}

// ── Attachments in the room ─────────────────────────────────────────────────

fn png(bytes: &[u8]) -> ImageInput {
    use base64::Engine as _;
    ImageInput { mime: "image/png".into(), data: base64::engine::general_purpose::STANDARD.encode(bytes) }
}

const DOC: &str = "<attachment name=\"brief.pdf\" type=\"pdf\" size=\"20\" pages=\"1\">\nThe launch is on Friday. Budget: 300.\n</attachment>";
const PIC: &str = "<attachment name=\"mock.png\" type=\"image\" size=\"7\" />";

fn images_of(req: &ModelRequest) -> usize {
    req.messages.iter().flat_map(|m| m.parts.iter()).filter(|p| matches!(p, Part::Image { .. })).count()
}

#[tokio::test]
async fn room_members_get_the_persons_files_and_pictures() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![("coder", vec![Step::Events(text("Friday it is"))]), ("rev", vec![Step::Events(text("Seen the brief"))])],
    );
    g.say_with(&format!("{DOC}\n\n{PIC}\n\n@Coder @Reviewer when is the launch?"), vec![png(b"PNGDATA")]);
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let date = chrono::Utc::now().format("%Y-%m-%d").to_string();
    // Saved under Prism's home, not in the project; the person's message names the paths.
    let dir = g.home.path().join("uploads/g1").join(&date);
    let at = |n: &str| dir.join(n).to_string_lossy().into_owned();
    assert!(!g.dir.path().join(".prism/uploads").exists(), "nothing lands in the project");
    assert_eq!(std::fs::read_to_string(dir.join("brief.pdf.txt")).unwrap(), "The launch is on Friday. Budget: 300.");
    assert_eq!(std::fs::read(dir.join("mock.png")).unwrap(), b"PNGDATA");
    let rec = g.record();
    let said = rec.messages.iter().find(|m| m.role == Role::User).unwrap();
    assert!(said.text().contains(&format!("path=\"{}\"", at("brief.pdf.txt"))), "{}", said.text());
    assert!(said.parts.iter().any(|p| matches!(p, Part::Image { .. })), "the room keeps the picture");
    // A member that can see pictures gets the document in full and the picture.
    let coder = &g.reqs("coder")[0];
    let env = coder.messages[0].text();
    assert!(env.contains("## Files the person attached") && env.contains("The launch is on Friday. Budget: 300.") && env.contains("The pictures are attached"), "{env}");
    assert!(env.contains(&format!("[attached file brief.pdf: {}]", at("brief.pdf.txt"))), "the conversation line is short: {env}");
    assert_eq!(images_of(coder), 1);
    // One that can't gets the document and the picture's path.
    let rev = &g.reqs("rev")[0];
    let env = rev.messages[0].text();
    assert!(env.contains("Budget: 300") && env.contains(&format!("saved as {}", at("mock.png"))) && env.contains("can't see pictures"), "{env}");
    assert_eq!(images_of(rev), 0);
    // The brief stays short (no document text).
    let grp = rec.group.unwrap();
    assert!(grp.assignments.iter().all(|a| !a.brief.contains("Budget: 300")), "{:?}", grp.assignments.iter().map(|a| &a.brief).collect::<Vec<_>>());
    assert_eq!(grp.said_at.len(), 1, "the person's message has its time");
    assert_history_valid(&rec.messages);
}

#[tokio::test]
async fn the_lead_passes_attached_pictures_on_with_files() {
    let date = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let mut g = start_group(studio(GroupBudgets::default()), vec![("coder", vec![Step::Events(text("Matched"))])]);
    // Where the room saves the person's picture (Prism's home, not the project).
    let path = g.home.path().join("uploads/g1").join(&date).join("mock.png").to_string_lossy().into_owned();
    g.p["lead"].push(Step::Events(assign("c1", json!({"to": ["coder", "designer"], "brief": "Match this mock-up", "files": [path]}))));
    g.p["lead"].push(Step::Events(text("Done")));
    g.say_with(&format!("{PIC}\n\nbuild this"), vec![png(b"PNGDATA")]);
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    // The lead saw the picture and its path.
    let lead = &g.reqs("lead")[0];
    assert_eq!(images_of(lead), 1);
    assert!(all_text(lead).contains(&path));
    // The coder got it with the hand-off; the image member drew from it.
    let coder = &g.reqs("coder")[0];
    assert_eq!(images_of(coder), 1);
    assert!(coder.messages[0].text().contains("pictures among these files are attached"));
    let jobs = g.services.images.lock().unwrap();
    assert_eq!(jobs[0].references, [PathBuf::from(&path)]);
}

#[tokio::test]
async fn a_lead_that_cannot_see_pictures_gets_their_paths() {
    let mut group = studio(GroupBudgets::default());
    // The lead runs on the reviewer's provider, whose model can't see pictures.
    group.members[0].provider = "rev".into();
    let dir = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let p = MockProvider::new(vec![]);
    p.push(Step::Events(text("I can't see it, but it's saved")));
    let services = Arc::new(GroupServices { providers: [("rev".to_string(), p.clone())].into_iter().collect(), images: Mutex::new(vec![]), icons: Mutex::new(vec![]) });
    let env = ThreadEnv {
        config: Config::default(),
        services,
        tools: registry(Arc::new(Writer::default())),
        store: Some(prism_engine::store::ThreadStore::new(dir.path())),
        checkpoints: None,
        skills_home: Some(home.path().to_path_buf()),
        background: None,
        ssh: None,
    };
    let mut rec = agent::new_record("t1".into(), dir.path(), "rev".into(), "rev-model".into(), Effort::Medium, AgentMode::Build, group.approval_policy);
    rec.group = Some(Box::new(GroupThread::new(group)));
    let mut handle = agent::spawn_thread(env, rec);
    assert!(handle.submit(Op::UserMessage { text: format!("{PIC}\n\nwhat do you think?"), images: vec![png(b"PNGDATA")] }));
    loop {
        let e = tokio::time::timeout(Duration::from_secs(5), handle.events.recv()).await.unwrap().unwrap();
        if matches!(e, Event::TurnComplete { .. }) {
            break;
        }
    }
    let req = &p.requests()[0];
    assert_eq!(images_of(req), 0, "no pictures for a model that can't see them");
    assert!(all_text(req).contains(&format!("path=\"{}", home.path().join("uploads/g1").to_string_lossy())), "{}", all_text(req));
    let saved = prism_engine::store::ThreadStore::new(dir.path()).load("t1").unwrap();
    assert!(saved.messages[0].parts.iter().any(|p| matches!(p, Part::Image { .. })), "the room still has it");
}

// ── One long conversation: compaction keeps the room ───────────────────────

#[tokio::test]
async fn compaction_keeps_the_rooms_earlier_messages() {
    let mut g = start_group(
        studio(GroupBudgets::default()),
        vec![
            ("lead", vec![Step::Events(text("first answer")), Step::Events(text("second answer")), Step::Events(text("third answer")), Step::Events(text("SUMMARY OF THE ROOM"))]),
            ("coder", vec![Step::Events(text("hi"))]),
        ],
    );
    for t in ["one", "two", "three"] {
        g.say(t);
        g.turn().await;
    }
    g.send(Op::Compact);
    g.until(|e| matches!(e, Event::Compacted { .. })).await;
    g.say("@Coder hello");
    g.turn().await;
    let rec = g.record();
    assert!(prism_engine::context::compact::is_summary(&rec.messages[0]), "the model's history starts with the summary");
    let grp = rec.group.as_ref().unwrap();
    let earlier: Vec<String> = grp.earlier.iter().map(|m| m.text()).collect();
    assert!(earlier.contains(&"one".to_string()) && earlier.contains(&"first answer".to_string()), "{earlier:?}");
    assert!(!grp.earlier.iter().any(prism_engine::context::compact::is_summary));
    assert_eq!(grp.said_at.len(), 4, "every message the person sent keeps its time: {:?}", grp.said_at);
    // The summary is no line in the room.
    let env = g.reqs("coder")[0].messages[0].text();
    assert!(!env.contains("Conversation summary") && !env.contains("I will continue from this summary"), "{env}");
    assert!(env.contains("The person: @Coder hello"), "{env}");
    assert_history_valid(&rec.messages);
}


// ── Members that write at the same time ────────────────────────────────────

const PAGE: &str = "title\n\none\ntwo\nthree\nfour\nfive\nsix\nend\n";

/// A group with the real tools and a real work folder
/// (`site`) with `files` in it. Also returns that folder.
fn start_parallel(edit: impl FnOnce(&mut Group), files: &[(&str, &str)], scripts: Vec<(&'static str, Vec<Step>)>) -> (G, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().canonicalize().unwrap().join("site");
    std::fs::create_dir(&work).unwrap();
    for (n, t) in files {
        let p = work.join(n);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, t).unwrap();
    }
    let mut group = studio(GroupBudgets { max_cost_usd: 1000.0, ..Default::default() });
    edit(&mut group);
    (start_group_in(group, scripts, dir, &work, prism_engine::tools::ToolRegistry::builtin()), work)
}

fn write(id: &str, path: &str, content: &str) -> Vec<StreamEvent> {
    calls(&[(id, "write_file", &json!({"path": path, "content": content}).to_string())])
}

fn split() -> Step {
    Step::Events(assign("c1", json!({"to": ["coder", "helper"], "brief": "Do your part of the page", "done_when": "it reads well"})))
}

fn read(work: &Path, f: &str) -> String {
    std::fs::read_to_string(work.join(f)).unwrap_or_else(|e| panic!("{f}: {e}"))
}

fn state(g: &G) -> Vec<(AssignStatus, Option<MergeState>)> {
    g.record().group.unwrap().assignments.iter().map(|a| (a.status, a.merge)).collect()
}

fn no_copies_left(g: &G) {
    assert!(!g.home.path().join("parallel").exists(), "the copies are gone");
}

#[tokio::test]
async fn members_write_at_the_same_time_and_their_work_comes_together() {
    let (mut g, work) = start_parallel(
        |_| {},
        &[("page.txt", PAGE), ("node_modules/dep/index.js", "dep"), ("AGENTS.md", "Speak softly.")],
        vec![
            ("lead", vec![split(), Step::Events(text("All done."))]),
            ("coder", vec![
                Step::Delayed(write("w1", "page.txt", &PAGE.replace("title", "Title")), 150),
                Step::Events(calls(&[("r1", "read_file", r#"{"path":"node_modules/dep/index.js"}"#)])),
                Step::Events(text("Title done")),
            ]),
            ("helper", vec![
                Step::Delayed(write("w1", "page.txt", &PAGE.replace("end", "The end")), 150),
                Step::Events(calls(&[("s1", "shell", r#"{"command":"pwd; echo '{}' > package.json"}"#)])),
                Step::Events(text("End done")),
            ]),
        ],
    );
    g.say("go");
    let (evs, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Completed);
    let pos = |who: &str, end: bool| {
        evs.iter().position(|e| matches!(e, Event::GroupMember { member, event, .. } if member == who && (!end || matches!(**event, Event::TurnComplete { .. })))).unwrap()
    };
    assert!(pos("helper", false) < pos("coder", true) && pos("coder", false) < pos("helper", true), "both are at work at once");
    assert_eq!(read(&work, "page.txt"), PAGE.replace("title", "Title").replace("end", "The end"));
    assert_eq!(read(&work, "package.json"), "{}\n", "what a command made comes along");
    assert_eq!(state(&g), [(AssignStatus::Completed, Some(MergeState::Merged)); 2]);
    no_copies_left(&g);

    // A member knows it is in a copy, with the project's own instructions.
    let coder = g.reqs("coder");
    let env = coder[0].messages[0].text();
    assert!(env.contains("## Your own copy") && env.contains("Don't commit"), "{env}");
    assert!(coder[0].system.as_deref().unwrap().contains("Speak softly."));
    assert!(tool_result(&coder[2], "r1").contains("dep"), "installed packages are there");
    // The lead hears what came of it, once, and what to do now.
    let lead = g.reqs("lead");
    let out = tool_result(&lead[1], "c1");
    for part in ["Merged into the work folder (1 file(s)).", "Changed by commands: package.json", "Nobody has run it all together yet", "install them again first (package.json changed)"] {
        assert!(out.contains(part), "missing {part:?}:\n{out}");
    }
    assert_eq!(out.matches("Nobody has run it").count(), 1);
    // The copy is gone: what is kept names the folder itself.
    let rec = g.record();
    let kept = serde_json::to_string(&rec).unwrap();
    assert!(!kept.contains("/parallel/"), "a path of the copy stayed: …{}…", &kept[kept.find("/parallel/").unwrap_or(0).saturating_sub(200)..][..400]);
    let shown = evs.iter().find_map(|e| match e {
        Event::GroupMember { member, event, .. } if member == "helper" => match &**event {
            Event::ToolCallEnd { call_id, output, .. } if call_id == "s1" => Some(output.clone()),
            _ => None,
        },
        _ => None,
    });
    assert!(shown.unwrap().contains(work.to_str().unwrap()), "the person sees the folder itself");
}

#[tokio::test]
async fn the_later_member_settles_a_conflict_on_the_latest_version() {
    let (mut g, work) = start_parallel(
        |_| {},
        &[("page.txt", PAGE)],
        vec![
            ("lead", vec![split(), Step::Events(text("ok"))]),
            ("coder", vec![Step::Events(write("w1", "page.txt", &PAGE.replace("one", "ONE"))), Step::Events(text("coder's report"))]),
            ("helper", vec![
                Step::Events(write("w1", "page.txt", &PAGE.replace("one", "one!"))),
                Step::Delayed(text("helper's first report"), 600),
                Step::Events(calls(&[("r1", "read_file", r#"{"path":"page.txt"}"#)])),
                Step::Events(write("w2", "page.txt", &PAGE.replace("one", "ONE!"))),
                Step::Events(text("helper's last report")),
            ]),
        ],
    );
    g.say("go");
    let (evs, _) = g.turn().await;
    assert_eq!(read(&work, "page.txt"), PAGE.replace("one", "ONE!"));
    assert_eq!(state(&g), [(AssignStatus::Completed, Some(MergeState::Merged)); 2]);
    assert!(evs.iter().any(|e| matches!(e, Event::GroupUpdate { status } if status.assignments.iter().any(|a| a.member == "helper" && a.merge == Some(MergeState::Redo)))), "the room shows it");
    let helper = g.reqs("helper");
    let asked = helper[2].messages.last().unwrap().text();
    assert!(asked.contains("could not merge") && asked.contains("- page.txt"), "{asked}");
    let seen = tool_result(&helper[3], "r1");
    assert!(seen.contains("<<<<<<< yours") && seen.contains("ONE") && seen.contains("one!"), "{seen}");
    let lead = g.reqs("lead");
    let out = tool_result(&lead[1], "c1");
    assert!(out.contains("coder's report") && out.contains("helper's last report"), "{out}");
    no_copies_left(&g);
}

#[tokio::test]
async fn a_conflict_nobody_settles_is_kept_as_a_patch() {
    let (mut g, work) = start_parallel(
        |_| {},
        &[("page.txt", PAGE)],
        vec![
            ("lead", vec![split(), Step::Events(text("ok"))]),
            ("coder", vec![Step::Events(write("w1", "page.txt", &PAGE.replace("one", "ONE"))), Step::Events(text("coder done"))]),
            ("helper", vec![
                Step::Events(write("w1", "page.txt", &PAGE.replace("one", "one!"))),
                Step::Delayed(text("done"), 600),
                Step::Events(text("still done")),
                Step::Events(text("done, really")),
            ]),
        ],
    );
    g.say("go");
    g.turn().await;
    assert_eq!(read(&work, "page.txt"), PAGE.replace("one", "ONE"), "the folder has the first one's work only");
    assert_eq!(g.reqs("helper").len(), 4, "two tries, no more");
    assert_eq!(state(&g), [(AssignStatus::Completed, Some(MergeState::Merged)), (AssignStatus::Failed, Some(MergeState::Kept))]);
    let lead = g.reqs("lead");
    let out = tool_result(&lead[1], "c1");
    assert!(out.contains("NOT in the work folder") && out.contains("page.txt"), "{out}");
    let at = out.find("kept as a patch: ").unwrap() + "kept as a patch: ".len();
    let patch = &out[at..at + out[at..].find(".patch").unwrap() + 6];
    assert!(std::fs::read_to_string(patch).unwrap().contains("one!"));
    no_copies_left(&g);
}

#[tokio::test]
async fn stopping_leaves_the_folder_as_it_was() {
    let (mut g, work) = start_parallel(
        |_| {},
        &[("page.txt", PAGE)],
        vec![
            ("lead", vec![split()]),
            ("coder", vec![Step::Events(write("w1", "page.txt", "half")), Step::EventsThenHang(vec![])]),
            ("helper", vec![Step::EventsThenHang(vec![])]),
        ],
    );
    g.say("go");
    asked(&g, "coder", 2).await;
    asked(&g, "helper", 1).await;
    assert_eq!(read(&work, "page.txt"), PAGE);
    g.send(Op::Interrupt);
    let (_, reason) = g.turn().await;
    assert_eq!(reason, TurnEndReason::Interrupted);
    assert_eq!(read(&work, "page.txt"), PAGE);
    assert_eq!(state(&g), [(AssignStatus::Cancelled, Some(MergeState::Kept)), (AssignStatus::Cancelled, None)]);
    let rec = g.record();
    assert_history_valid(&rec.messages);
    let a = rec.group.unwrap().assignments[0].clone();
    assert!(a.result.unwrap().contains(".patch"), "what was made so far is kept aside");
    no_copies_left(&g);
}

#[tokio::test]
async fn members_take_turns_when_the_folder_cannot_be_copied() {
    // A repository inside: its changes couldn't be merged.
    let (mut g, work) = start_parallel(
        |_| {},
        &[("x", "x"), ("lib/.git/HEAD", "ref: x")],
        vec![
            ("lead", vec![split(), Step::Events(text("ok"))]),
            ("coder", vec![Step::Delayed(write("w1", "a.txt", "a"), 100), Step::Events(text("a"))]),
            ("helper", vec![Step::Events(write("w1", "b.txt", "b")), Step::Events(text("b"))]),
        ],
    );
    g.say("go");
    let (evs, _) = g.turn().await;
    let first = evs.iter().position(|e| matches!(e, Event::GroupMember { member, .. } if member == "helper")).unwrap();
    let done = evs.iter().position(|e| matches!(e, Event::GroupMember { member, event, .. } if member == "coder" && matches!(**event, Event::TurnComplete { .. }))).unwrap();
    assert!(done < first, "one after the other");
    assert_eq!((read(&work, "a.txt"), read(&work, "b.txt")), ("a".into(), "b".into()));
    assert!(!evs.iter().any(|e| matches!(e, Event::Notice { .. })), "nothing the person has to know");
    assert_eq!(state(&g), [(AssignStatus::Completed, None); 2]);
}

#[tokio::test]
async fn a_member_goes_on_from_its_work_in_a_copy() {
    let (mut g, work) = start_parallel(
        |_| {},
        &[("page.txt", PAGE)],
        vec![
            ("lead", vec![
                split(),
                Step::Events(text("ok")),
                Step::Events(assign("c2", json!({"to": ["coder"], "brief": "One more line", "done_when": "it is there"}))),
                Step::Events(text("ok")),
            ]),
            ("coder", vec![
                Step::Events(calls(&[("s1", "shell", r#"{"command":"pwd"}"#)])),
                Step::Events(text("looked")),
                Step::Events(write("w2", "more.txt", "more")),
                Step::Events(text("added")),
            ]),
            ("helper", vec![Step::Events(text("nothing to do"))]),
        ],
    );
    g.say("go");
    g.turn().await;
    assert_eq!(state(&g), [(AssignStatus::Completed, None); 2], "nothing changed: nothing to say");
    g.say("and one more");
    g.turn().await;
    // Alone it works in the folder itself; its memory names that folder.
    assert_eq!(read(&work, "more.txt"), "more");
    let coder = g.reqs("coder");
    let later = &coder[2];
    assert!(tool_result(later, "s1").contains(work.to_str().unwrap()) && !all_text(later).contains("/parallel/"));
    assert!(!later.messages.last().unwrap().text().contains("Your own copy"));
}

// ── A lead that may only look ──────────────────────────────────────────────

#[tokio::test]
async fn a_read_only_lead_plans_and_hands_out() {
    let (mut g, work) = start_parallel(
        |g| g.members[0].permission = MemberPermission::Reviewer,
        &[("page.txt", PAGE)],
        vec![
            ("lead", vec![
                Step::Events(write("w0", "page.txt", "mine")),
                Step::Events(assign("c1", json!({"to": ["coder"], "brief": "Write the page", "done_when": "it is there"}))),
                Step::Events(text("ok")),
            ]),
            ("coder", vec![Step::Events(write("w1", "page.txt", "by coder")), Step::Events(text("done"))]),
        ],
    );
    g.say("go");
    g.turn().await;
    let lead = g.reqs("lead");
    let tools = names(&lead[0]);
    assert!(!tools.contains(&"write_file".to_string()) && !tools.contains(&"shell".to_string()), "{tools:?}");
    for t in ["read_file", "assign", "group_plan", "ask"] {
        assert!(tools.contains(&t.to_string()), "{tools:?}");
    }
    let sys = lead[0].system.as_deref().unwrap();
    assert!(sys.contains("Mode: READ-ONLY") && !sys.contains("Mode: BUILD") && !sys.contains("Mode: PLAN"), "{sys}");
    assert!(tool_result(&lead[1], "w0").contains("Hand this to a member"), "asked anyway: refused");
    assert_eq!(read(&work, "page.txt"), "by coder", "its members still write");
}

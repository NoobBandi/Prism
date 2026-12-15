use std::path::Path;

use prism_engine::skills::{self, SkillScope, SkillTool};
use prism_engine::tools::{Tool, ToolContext, ToolError};
use prism_protocol::{Message, Role};

fn skill(dir: &Path, folder: &str, front: &str, body: &str) {
    let d = dir.join(folder);
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join("SKILL.md"), format!("---\n{front}\n---\n{body}\n")).unwrap();
}

fn ctx(cwd: &Path) -> ToolContext {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    ToolContext { cwd: cwd.to_path_buf(), shell_rules: Default::default(), cancel: Default::default(), events: tx, background: None, sandbox: None }
}

fn user(text: &str) -> Message {
    let mut m = Message::user_text(text);
    m.role = Role::User;
    m
}

#[test]
fn project_skills_win_over_user_skills_and_bad_ones_are_reported() {
    let home = tempfile::tempdir().unwrap(); // stands in for ~
    let prism = tempfile::tempdir().unwrap(); // $PRISM_HOME
    let repo = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(repo.path().join(".git")).unwrap();
    let cwd = repo.path().join("app");
    std::fs::create_dir_all(&cwd).unwrap();

    skill(&repo.path().join(".agents/skills"), "release", "name: release\ndescription: Cut a release (project)", "Project steps");
    skill(&prism.path().join("skills"), "release", "name: release\ndescription: Cut a release (user)", "User steps");
    skill(&home.path().join(".agents/skills"), "pdf", "description: Work with PDF files", "Use pdftotext");
    skill(&prism.path().join("skills"), "broken", "name: broken", "no description");
    skill(&prism.path().join("skills"), "off", "description: Switched off", "x");

    let set = skills::discover(&cwd, prism.path(), Some(home.path()), &["off".into()]);
    let names: Vec<(&str, &SkillScope, bool)> = set.skills.iter().map(|s| (s.name.as_str(), &s.scope, s.enabled)).collect();
    assert_eq!(
        names,
        vec![("release", &SkillScope::Project, true), ("off", &SkillScope::User, false), ("pdf", &SkillScope::User, true)],
        "{set:#?}"
    );
    assert_eq!(set.get("release").unwrap().description, "Cut a release (project)");
    assert_eq!(set.get("release").unwrap().shadowed.len(), 1);
    assert_eq!(set.problems.len(), 1);
    assert!(set.problems[0].message.contains("description"));

    // The prompt lists enabled skills only, and inlines a skill the user named with $.
    let plain = skills::prompt_section(&set, &[user("hello")]).unwrap();
    assert!(plain.contains("- release: Cut a release (project)"));
    assert!(plain.contains("- pdf: Work with PDF files"));
    assert!(!plain.contains("Switched off"));
    assert!(!plain.contains("Use pdftotext"));
    // Naming a skill doesn't change the system prompt (earlier reasoning stays
    // valid): its body goes with the message that named it, once.
    let asked = skills::prompt_section(&set, &[user("please use $pdf. thanks")]).unwrap();
    assert_eq!(asked, plain);
    let mut msgs = vec![user("hello"), user("please use $pdf. thanks"), user("again $pdf and $release")];
    skills::inline_invoked(&set, &mut msgs);
    assert_eq!(msgs[0].parts.len(), 1);
    let second = msgs[1].parts.iter().map(|p| match p { prism_engine::protocol::Part::Text { text } => text.as_str(), _ => "" }).collect::<Vec<_>>();
    assert_eq!(second.len(), 2);
    assert!(second[1].starts_with("<skill name=\"pdf\""));
    assert!(second[1].contains("Use pdftotext"));
    assert!(!second[1].contains("Project steps"));
    let third = msgs[2].parts.iter().map(|p| match p { prism_engine::protocol::Part::Text { text } => text.as_str(), _ => "" }).collect::<Vec<_>>();
    assert_eq!(third.len(), 2, "pdf already given; release added");
    assert!(third[1].starts_with("<skill name=\"release\""));
    // The same input gives the same request every time.
    let mut again = vec![user("hello"), user("please use $pdf. thanks"), user("again $pdf and $release")];
    skills::inline_invoked(&set, &mut again);
    assert_eq!(again, msgs);
}

#[test]
fn no_skills_no_prompt_section() {
    let home = tempfile::tempdir().unwrap();
    let prism = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let set = skills::discover(cwd.path(), prism.path(), Some(home.path()), &[]);
    assert!(skills::prompt_section(&set, &[]).is_none());
}

#[tokio::test]
async fn the_skill_tool_reads_the_skill_and_files_inside_its_folder_only() {
    let prism = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let root = prism.path().join("skills");
    skill(&root, "pdf", "name: pdf\ndescription: Work with PDF files", "# PDF\nSee references/api.md");
    std::fs::create_dir_all(root.join("pdf/references")).unwrap();
    std::fs::write(root.join("pdf/references/api.md"), "API notes").unwrap();
    std::fs::write(prism.path().join("secret.txt"), "nope").unwrap();

    let tool = SkillTool::new(prism.path().to_path_buf(), vec![]);
    let c = ctx(cwd.path());
    let out = tool.run(serde_json::json!({ "name": "pdf" }), &c).await.unwrap();
    assert!(!out.is_error);
    assert!(out.content.contains("# PDF") && out.content.contains("folder:"), "{}", out.content);
    assert!(!out.content.contains("description:"), "frontmatter is not repeated");

    let file = tool.run(serde_json::json!({ "name": "pdf", "file": "references/api.md" }), &c).await.unwrap();
    assert_eq!(file.content, "API notes");
    let listing = tool.run(serde_json::json!({ "name": "pdf", "file": "references" }), &c).await.unwrap();
    assert_eq!(listing.content, "api.md");

    let escape = tool.run(serde_json::json!({ "name": "pdf", "file": "../../secret.txt" }), &c).await;
    assert!(matches!(escape, Err(ToolError::OutsideWorkspace(_))), "{escape:?}");
    let missing = tool.run(serde_json::json!({ "name": "nope" }), &c).await.unwrap();
    assert!(missing.is_error && missing.content.contains("pdf"));
}

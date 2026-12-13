//! Skills: folders with a `SKILL.md` (YAML frontmatter `name` + `description`,
//! then Markdown instructions) and any scripts or files it refers to. Same
//! format and folders as OpenAI Codex and the Agent Skills spec
//! (agentskills.io), so a skill written for those works here.
//!
//! Where skills are found (first name wins):
//! 1. the project: `.agents/skills/*/SKILL.md` and `.prism/skills/*/SKILL.md`
//!    in the working directory and each parent up to the git repository root;
//! 2. the user: `$PRISM_HOME/skills/*/SKILL.md` and `~/.agents/skills/*/SKILL.md`.
//!
//! The model sees each enabled skill's name, description and location in the
//! system prompt and loads a skill's body with the read-only [`SkillTool`]
//! (skill folders are outside the workspace, where `read_file` can't go).
//! Writing `$skill-name` in a message puts that skill's body straight into the
//! prompt, as Codex does.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use prism_protocol::{ApprovalKind, Message};
use serde::{Deserialize, Serialize};

use crate::tools::{Tool, ToolContext, ToolError, ToolOutput};

pub const MAX_NAME_LEN: usize = 64;
pub const MAX_DESCRIPTION_LEN: usize = 1024;
/// Skills listed in the prompt at most.
pub const MAX_LISTED: usize = 64;
/// Largest `SKILL.md` read (bytes).
pub const MAX_SKILL_BYTES: u64 = 256 * 1024;
/// Largest other file the skill tool returns (bytes).
pub const MAX_FILE_BYTES: u64 = 256 * 1024;
/// Explicitly invoked (`$name`) skill bodies put in the prompt at most.
const MAX_INVOKED: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    Project,
    User,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// Absolute path of the `SKILL.md`.
    pub path: PathBuf,
    pub scope: SkillScope,
    pub enabled: bool,
    /// A skill of the same name found later (lower precedence) and ignored.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shadowed: Vec<PathBuf>,
}

impl Skill {
    pub fn dir(&self) -> &Path {
        self.path.parent().unwrap_or(&self.path)
    }
}

/// A `SKILL.md` that could not be used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillProblem {
    pub path: PathBuf,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillSet {
    pub skills: Vec<Skill>,
    pub problems: Vec<SkillProblem>,
    /// Folders searched, in order (they need not exist).
    pub roots: Vec<(SkillScope, PathBuf)>,
}

impl SkillSet {
    pub fn enabled(&self) -> impl Iterator<Item = &Skill> {
        self.skills.iter().filter(|s| s.enabled)
    }
    pub fn get(&self, name: &str) -> Option<&Skill> {
        self.skills.iter().find(|s| s.name == name)
    }
}

/// Folders skills are read from for `cwd`, highest precedence first.
pub fn roots(cwd: &Path, prism_home: &Path, user_home: Option<&Path>) -> Vec<(SkillScope, PathBuf)> {
    let mut out = Vec::new();
    // The working directory and its parents up to the repository root (only
    // the working directory itself when it isn't in a repository).
    let mut dirs = vec![cwd.to_path_buf()];
    if !cwd.join(".git").exists() {
        let mut d = cwd.parent();
        while let Some(p) = d {
            dirs.push(p.to_path_buf());
            if p.join(".git").exists() {
                break;
            }
            d = p.parent();
        }
        if !dirs.last().is_some_and(|p| p.join(".git").exists()) {
            dirs.truncate(1);
        }
    }
    for d in dirs {
        if user_home.is_some_and(|h| h == d) {
            continue; // ~/.agents/skills is the user's, below
        }
        out.push((SkillScope::Project, d.join(".agents").join("skills")));
        out.push((SkillScope::Project, d.join(".prism").join("skills")));
    }
    out.push((SkillScope::User, prism_home.join("skills")));
    if let Some(h) = user_home {
        out.push((SkillScope::User, h.join(".agents").join("skills")));
    }
    out
}

/// Find every skill for `cwd`. `disabled`: names the user switched off.
pub fn discover(cwd: &Path, prism_home: &Path, user_home: Option<&Path>, disabled: &[String]) -> SkillSet {
    let roots = roots(cwd, prism_home, user_home);
    let mut set = SkillSet { roots: roots.clone(), ..Default::default() };
    let mut seen_dirs = HashSet::new();
    for (scope, root) in roots {
        let Ok(rd) = std::fs::read_dir(&root) else { continue };
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for dir in entries {
            let file = dir.join("SKILL.md");
            if !file.is_file() {
                continue;
            }
            let key = dir.canonicalize().unwrap_or_else(|_| dir.clone());
            if !seen_dirs.insert(key) {
                continue; // the same folder through a symlink or a repeated root
            }
            match load(&file) {
                Ok((name, description)) => {
                    if let Some(first) = set.skills.iter_mut().find(|s| s.name == name) {
                        first.shadowed.push(file);
                        continue;
                    }
                    let enabled = !disabled.iter().any(|d| d == &name);
                    set.skills.push(Skill { name, description, path: file, scope: scope.clone(), enabled, shadowed: Vec::new() });
                }
                Err(message) => set.problems.push(SkillProblem { path: file, message }),
            }
        }
    }
    set
}

fn load(file: &Path) -> Result<(String, String), String> {
    let len = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    if len > MAX_SKILL_BYTES {
        return Err(format!("SKILL.md is larger than {} KB", MAX_SKILL_BYTES / 1024));
    }
    let text = std::fs::read_to_string(file).map_err(|e| format!("cannot read SKILL.md: {e}"))?;
    let folder = file.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    parse_frontmatter(&text, &folder)
}

/// `name` and `description` from a `SKILL.md`'s frontmatter. `name` defaults
/// to the folder's name; `description` is required (it is how the model knows
/// when to use the skill).
pub fn parse_frontmatter(text: &str, folder: &str) -> Result<(String, String), String> {
    let fm = frontmatter(text).ok_or("SKILL.md must start with a --- frontmatter block (name, description)")?;
    let name = field(fm, "name").filter(|s| !s.is_empty()).unwrap_or_else(|| folder.to_string());
    let description = field(fm, "description").unwrap_or_default();
    if name.is_empty() {
        return Err("the skill has no name".into());
    }
    if name.chars().count() > MAX_NAME_LEN {
        return Err(format!("name is longer than {MAX_NAME_LEN} characters"));
    }
    if name.chars().any(|c| c.is_whitespace() || c == '$' || c == '/') {
        return Err("name may not contain spaces, '$' or '/'".into());
    }
    if description.is_empty() {
        return Err("description is missing (it tells the model when to use the skill)".into());
    }
    if description.chars().count() > MAX_DESCRIPTION_LEN {
        return Err(format!("description is longer than {MAX_DESCRIPTION_LEN} characters"));
    }
    Ok((name, description))
}

pub(crate) fn frontmatter(text: &str) -> Option<&str> {
    let t = text.strip_prefix('\u{feff}').unwrap_or(text);
    let rest = t.strip_prefix("---")?;
    let rest = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'))?;
    let mut off = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            return Some(&rest[..off]);
        }
        off += line.len();
    }
    None
}

/// A top-level scalar from simple YAML: `key: value`, quoted values, and
/// `>` / `|` block scalars (joined into one line). Whitespace is collapsed.
pub(crate) fn field(fm: &str, key: &str) -> Option<String> {
    let lines: Vec<&str> = fm.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        if line.starts_with(' ') || line.starts_with('\t') {
            continue;
        }
        let Some(v) = line.strip_prefix(key).and_then(|r| r.strip_prefix(':')) else { continue };
        let v = v.trim();
        let raw = if v.is_empty() || v.starts_with('>') || v.starts_with('|') {
            lines[i + 1..]
                .iter()
                .take_while(|l| l.trim().is_empty() || l.starts_with(' ') || l.starts_with('\t'))
                .map(|l| l.trim())
                .collect::<Vec<_>>()
                .join(" ")
        } else if let Some(inner) = quoted(v) {
            inner
        } else {
            // Drop a trailing comment.
            v.split(" #").next().unwrap_or(v).to_string()
        };
        return Some(raw.split_whitespace().collect::<Vec<_>>().join(" "));
    }
    None
}

/// The value of a quoted YAML scalar (anything after the closing quote, such
/// as a comment, is dropped). `None` when `v` isn't quoted.
fn quoted(v: &str) -> Option<String> {
    let q = v.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let mut out = String::new();
    let mut chars = v[1..].chars().peekable();
    while let Some(c) = chars.next() {
        match (q, c) {
            ('"', '\\') => match chars.next() {
                Some('n') | Some('t') => out.push(' '),
                Some(other) => out.push(other),
                None => {}
            },
            ('\'', '\'') if chars.peek() == Some(&'\'') => {
                chars.next();
                out.push('\'');
            }
            (q, c) if c == q => return Some(out),
            (_, c) => out.push(c),
        }
    }
    Some(out) // unterminated: take the rest
}

/// The `SKILL.md` body after the frontmatter.
pub fn body(text: &str) -> &str {
    match frontmatter(text) {
        Some(fm) => {
            let start = text.find(fm).map(|i| i + fm.len()).unwrap_or(0);
            let rest = &text[start..];
            let rest = rest.trim_start_matches(['-', '\r', '\n']);
            rest
        }
        None => text,
    }
}

/// `$name` mentions of known skills in the user's messages, in first-mention
/// order.
pub fn invoked<'a>(set: &'a SkillSet, messages: &[Message]) -> Vec<&'a Skill> {
    let mut out: Vec<&Skill> = Vec::new();
    for m in messages.iter().filter(|m| m.role == prism_protocol::Role::User) {
        let text = m.text();
        for (i, _) in text.match_indices('$') {
            let rest = &text[i + 1..];
            let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ':')).collect();
            let name = name.trim_end_matches(['.', ':']);
            if name.is_empty() {
                continue;
            }
            if let Some(s) = set.enabled().find(|s| s.name == name) {
                if !out.iter().any(|o| o.name == s.name) {
                    out.push(s);
                }
            }
        }
    }
    out.truncate(MAX_INVOKED);
    out
}

/// The system prompt section: the list and how to use it. The bodies of the
/// skills the user invoked with `$name` go with the message that named them
/// ([`inline_invoked`]), so the system prompt stays the same all conversation.
pub fn prompt_section(set: &SkillSet, _messages: &[Message]) -> Option<String> {
    let listed: Vec<&Skill> = set.enabled().take(MAX_LISTED).collect();
    if listed.is_empty() {
        return None;
    }
    let mut s = String::from(
        "\n\n# Skills\nSkills are folders of instructions (and sometimes scripts or reference files) for particular tasks. \
When a task matches a skill's description, call the `skill` tool with its name to read its instructions before you start, then follow them. \
Files a skill mentions are relative to its folder; read them with the `skill` tool (`file`), and run its scripts with the shell from that folder. \
Only load skills you need.\n\n",
    );
    for sk in &listed {
        s.push_str(&format!("- {}: {}\n", sk.name, sk.description));
    }
    Some(s)
}

fn skill_block(sk: &Skill) -> Option<String> {
    let text = std::fs::read_to_string(&sk.path).ok()?;
    Some(format!(
        "<skill name=\"{}\" folder=\"{}\">\nThe user asked for this skill (${}); follow it.\n\n{}\n</skill>",
        sk.name,
        sk.dir().display(),
        sk.name,
        body(&text).trim()
    ))
}

/// Add the body of each skill the user invoked with `$name` to the user
/// message that first named it (in the request only, not the saved history).
/// Earlier messages come out the same on every request, which keeps the
/// model's earlier reasoning valid.
pub fn inline_invoked(set: &SkillSet, messages: &mut [Message]) {
    let mut seen: Vec<String> = Vec::new();
    for i in 0..messages.len() {
        if messages[i].role != prism_protocol::Role::User || seen.len() >= MAX_INVOKED {
            continue;
        }
        let new: Vec<&Skill> = invoked(set, &messages[i..=i])
            .into_iter()
            .filter(|s| !seen.contains(&s.name))
            .take(MAX_INVOKED - seen.len())
            .collect();
        for sk in new {
            seen.push(sk.name.clone());
            if let Some(text) = skill_block(sk) {
                messages[i].parts.push(prism_protocol::Part::Text { text });
            }
        }
    }
}

// ── The `skill` tool ────────────────────────────────────────────────────────

/// Reads a skill's `SKILL.md` or a file inside its folder.
pub struct SkillTool {
    prism_home: PathBuf,
    disabled: Vec<String>,
}

impl SkillTool {
    pub fn new(prism_home: PathBuf, disabled: Vec<String>) -> Self {
        Self { prism_home, disabled }
    }
    fn set(&self, cwd: &Path) -> SkillSet {
        discover(cwd, &self.prism_home, dirs::home_dir().as_deref(), &self.disabled)
    }
}

#[derive(Deserialize)]
struct Args {
    name: String,
    #[serde(default)]
    file: Option<String>,
}

#[async_trait]
impl Tool for SkillTool {
    fn name(&self) -> &str {
        "skill"
    }
    fn description(&self) -> &str {
        "Load a skill listed under # Skills: returns its SKILL.md instructions and its folder. Pass `file` to read another file inside the skill's folder (a path relative to that folder)."
    }
    fn parameters(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "The skill's name." },
                "file": { "type": "string", "description": "Optional: a file inside the skill's folder, relative to it (e.g. references/api.md)." }
            },
            "required": ["name"]
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::Other { description: format!("skill {}", args.get("name").and_then(|v| v.as_str()).unwrap_or("")) })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = serde_json::from_value(args).map_err(|e| ToolError::InvalidArgs(e.to_string()))?;
        let set = self.set(&ctx.cwd);
        let Some(sk) = set.enabled().find(|s| s.name == a.name.trim().trim_start_matches('$')) else {
            let names: Vec<&str> = set.enabled().map(|s| s.name.as_str()).collect();
            return Ok(ToolOutput::err(format!("No skill named {:?}. Available: {}", a.name, if names.is_empty() { "none".into() } else { names.join(", ") })));
        };
        let dir = sk.dir().to_path_buf();
        match a.file.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
            None => {
                let text = std::fs::read_to_string(&sk.path).map_err(|e| ToolError::Failed(format!("cannot read {}: {e}", sk.path.display())))?;
                Ok(ToolOutput::ok(format!("Skill {} (folder: {})\n\n{}", sk.name, dir.display(), body(&text).trim())))
            }
            Some(rel) => {
                let target = dir.join(rel);
                let (Ok(real), Ok(base)) = (target.canonicalize(), dir.canonicalize()) else {
                    return Ok(ToolOutput::err(format!("{rel} does not exist in the skill's folder")));
                };
                if !real.starts_with(&base) {
                    return Err(ToolError::OutsideWorkspace(format!("{rel} is outside the skill's folder")));
                }
                if real.is_dir() {
                    let mut names: Vec<String> = std::fs::read_dir(&real)
                        .map_err(|e| ToolError::Failed(e.to_string()))?
                        .flatten()
                        .map(|e| {
                            let n = e.file_name().to_string_lossy().into_owned();
                            if e.path().is_dir() { format!("{n}/") } else { n }
                        })
                        .collect();
                    names.sort();
                    return Ok(ToolOutput::ok(names.join("\n")));
                }
                let len = std::fs::metadata(&real).map(|m| m.len()).unwrap_or(0);
                if len > MAX_FILE_BYTES {
                    return Ok(ToolOutput::err(format!("{rel} is larger than {} KB", MAX_FILE_BYTES / 1024)));
                }
                let bytes = std::fs::read(&real).map_err(|e| ToolError::Failed(e.to_string()))?;
                if crate::tools::util::looks_binary(&bytes) {
                    return Ok(ToolOutput::err(format!("{rel} is a binary file")));
                }
                Ok(ToolOutput::ok(String::from_utf8_lossy(&bytes).into_owned()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter_fields() {
        let t = "---\nname: pdf-tools\ndescription: >\n  Work with PDFs:\n  merge and split.\nlicense: MIT\n---\n# PDF\nBody";
        assert_eq!(parse_frontmatter(t, "x").unwrap(), ("pdf-tools".into(), "Work with PDFs: merge and split.".into()));
        assert_eq!(body(t).trim(), "# PDF\nBody");
        let q = "---\ndescription: \"Say \\\"hi\\\"\" # comment\n---\n";
        assert_eq!(parse_frontmatter(q, "greeter").unwrap(), ("greeter".into(), "Say \"hi\"".into()));
        assert!(parse_frontmatter("# no frontmatter", "x").unwrap_err().contains("frontmatter"));
        assert!(parse_frontmatter("---\nname: a\n---\n", "x").unwrap_err().contains("description"));
        assert!(parse_frontmatter("---\nname: a b\ndescription: d\n---\n", "x").unwrap_err().contains("spaces"));
    }
}

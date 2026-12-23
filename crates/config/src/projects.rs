//! Projects: a named working folder with optional instructions that are added
//! to the system prompt of every conversation in that folder. Stored as JSON in
//! `$PRISM_HOME/projects.json` (UI state, not part of `config.toml`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::prism_home;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    /// Absolute folder path; conversations whose `cwd` equals it belong here.
    pub cwd: String,
    /// What the project is, in a line or two.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub created_at: String,
    /// SSH hosts attached to new conversations in this project (ids from `[ssh_hosts]`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ssh_hosts: Vec<String>,
    /// Kept at the top of the lists.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
}

pub fn projects_path() -> PathBuf {
    prism_home().join("projects.json")
}

pub fn load_projects_from(path: &Path) -> Vec<Project> {
    std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub fn save_projects_to(path: &Path, projects: &[Project]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(projects).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(tmp, path)
}

pub fn load_projects() -> Vec<Project> {
    load_projects_from(&projects_path())
}

pub fn save_projects(projects: &[Project]) -> std::io::Result<()> {
    save_projects_to(&projects_path(), projects)
}

fn norm(p: &str) -> &str {
    let t = p.trim_end_matches(['/', '\\']);
    if t.is_empty() { p } else { t }
}

/// The project whose folder is exactly `cwd` (trailing separators ignored).
pub fn project_for_cwd<'a>(projects: &'a [Project], cwd: &str) -> Option<&'a Project> {
    let c = norm(cwd);
    projects.iter().find(|p| norm(&p.cwd) == c)
}

/// The project for `cwd`, if there is one and it says anything about itself
/// (a description or instructions).
pub fn described_project(cwd: &Path) -> Option<Project> {
    let projects = load_projects();
    let p = project_for_cwd(&projects, &cwd.to_string_lossy())?;
    (!p.description.trim().is_empty() || !p.instructions.trim().is_empty()).then(|| p.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proj(id: &str, cwd: &str, ins: &str) -> Project {
        Project { id: id.into(), name: id.into(), cwd: cwd.into(), description: String::new(), instructions: ins.into(), created_at: String::new(), ssh_hosts: vec![], pinned: false }
    }

    #[test]
    fn roundtrip_and_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.json");
        assert!(load_projects_from(&path).is_empty(), "missing file -> empty");
        let list = vec![proj("a", "/work/app/", "Use pnpm."), proj("b", "/work/lib", "")];
        save_projects_to(&path, &list).unwrap();
        let back = load_projects_from(&path);
        assert_eq!(back, list);
        assert_eq!(project_for_cwd(&back, "/work/app").unwrap().id, "a");
        assert_eq!(project_for_cwd(&back, "/work/lib/").unwrap().id, "b");
        assert!(project_for_cwd(&back, "/work").is_none());
        std::fs::write(&path, "not json").unwrap();
        assert!(load_projects_from(&path).is_empty(), "corrupt file -> empty");
    }

    #[test]
    fn default_hosts_are_optional() {
        let old: Project = serde_json::from_str(r#"{"id":"a","name":"a","cwd":"/w"}"#).unwrap();
        assert!(old.ssh_hosts.is_empty());
        let mut p = proj("a", "/w", "");
        let text = serde_json::to_string(&p).unwrap();
        assert!(!text.contains("ssh_hosts") && !text.contains("description"));
        p.ssh_hosts = vec!["staging".into()];
        let back: Project = serde_json::from_str(&serde_json::to_string(&p).unwrap()).unwrap();
        assert_eq!(back.ssh_hosts, ["staging"]);
    }

    #[test]
    fn pinning_is_optional_and_kept() {
        let old: Project = serde_json::from_str(r#"{"id":"a","name":"a","cwd":"/w"}"#).unwrap();
        assert!(!old.pinned);
        assert!(!serde_json::to_string(&old).unwrap().contains("pinned"));
        let p = Project { pinned: true, ..old };
        let back: Project = serde_json::from_str(&serde_json::to_string(&p).unwrap()).unwrap();
        assert!(back.pinned);
    }
}

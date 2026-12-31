//! `list_dir`: list a directory tree, respecting .gitignore.

use std::path::Path;

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;

use super::util::{canonical_root, display_rel, parse_args, resolve_in_workspace};
use super::{Tool, ToolContext, ToolError, ToolOutput};

pub const DEFAULT_DEPTH: usize = 2;
pub const MAX_DEPTH: usize = 6;
pub const MAX_ENTRIES: usize = 500;

pub struct ListDir;

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    depth: Option<usize>,
}

#[async_trait]
impl Tool for ListDir {
    fn name(&self) -> &str {
        "list_dir"
    }
    fn description(&self) -> &str {
        "List files and folders in a workspace directory as an indented tree. Directories end with `/`. \
         Files ignored by .gitignore (and the .git folder) are skipped. `depth` controls how many levels \
         deep to go (default 2, max 6). Use `path` \".\" for the workspace root. \
         Use this to explore the project structure; use grep to search file contents."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Directory relative to the workspace root. Default \".\"."},
                "depth": {"type": "integer", "minimum": 1, "maximum": MAX_DEPTH, "description": "How many levels to descend (default 2)."}
            },
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let a: Args = parse_args(args)?;
        Ok(ApprovalKind::Other { description: format!("list {}", a.path.as_deref().unwrap_or(".")) })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let cwd = ctx.cwd.clone();
        tokio::task::spawn_blocking(move || list(&cwd, a)).await.map_err(|e| ToolError::Failed(e.to_string()))?
    }
}

fn list(cwd: &Path, a: Args) -> Result<ToolOutput, ToolError> {
    let root = canonical_root(cwd)?;
    let dir = resolve_in_workspace(cwd, a.path.as_deref().unwrap_or("."))?;
    let rel = display_rel(&root, &dir);
    if !dir.exists() {
        return Ok(ToolOutput::err(format!("Directory not found: {rel}")));
    }
    if !dir.is_dir() {
        return Ok(ToolOutput::err(format!("{rel} is a file, not a directory; use read_file.")));
    }
    let depth = a.depth.unwrap_or(DEFAULT_DEPTH).clamp(1, MAX_DEPTH);

    let walker = ignore::WalkBuilder::new(&dir)
        .max_depth(Some(depth))
        .hidden(false)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|e| e.file_name() != ".git")
        .build();

    let mut lines = Vec::new();
    let mut truncated = false;
    for entry in walker {
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 {
            continue;
        }
        if lines.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let indent = "  ".repeat(entry.depth() - 1);
        lines.push(format!("{indent}{name}{}", if is_dir { "/" } else { "" }));
    }
    let mut out = format!("{}/\n", if rel == "." { "." } else { &rel });
    if lines.is_empty() {
        out.push_str("  (empty)\n");
    }
    for l in &lines {
        out.push_str("  ");
        out.push_str(l);
        out.push('\n');
    }
    if truncated {
        out.push_str(&format!(
            "\n[listing truncated at {MAX_ENTRIES} entries; list a subdirectory or use a smaller depth]\n"
        ));
    }
    Ok(ToolOutput::ok(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(dir: &Path, path: Option<&str>, depth: Option<usize>) -> ToolOutput {
        list(dir, Args { path: path.map(str::to_string), depth }).unwrap()
    }

    #[test]
    fn a_folder_that_is_empty_or_not_there_says_so() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(at(d.path(), None, None).content, "./\n  (empty)\n");
        let gone = at(d.path(), Some("nope"), None);
        assert!(gone.is_error && gone.content.contains("nope"), "{}", gone.content);
    }

    #[test]
    fn a_depth_of_nothing_is_one_level_and_there_is_a_deepest() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("1/2/3/4/5/6/7")).unwrap();
        assert_eq!(at(d.path(), None, Some(0)).content, "./\n  1/\n");
        let deep = at(d.path(), None, Some(99)).content;
        assert!(deep.contains("6/") && !deep.contains("7/"), "{deep}");
    }

    #[test]
    fn a_long_list_is_cut_and_says_so() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..=MAX_ENTRIES {
            std::fs::write(d.path().join(format!("f{i:04}")), "").unwrap();
        }
        let out = at(d.path(), None, None).content;
        assert_eq!(out.lines().filter(|l| l.starts_with("  f")).count(), MAX_ENTRIES);
        assert!(out.contains("truncated"));
    }

    #[test]
    fn never_outside_the_workspace() {
        let d = tempfile::tempdir().unwrap();
        assert!(list(d.path(), Args { path: Some("../".into()), depth: None }).is_err());
    }
}

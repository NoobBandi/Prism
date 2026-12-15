//! `repo_map`: a ranked outline of the project's files and definitions (see
//! [`crate::repomap`]).

use std::time::{Duration, Instant};

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;

use super::util::{canonical_root, parse_args, resolve_in_workspace};
use super::{Tool, ToolContext, ToolError, ToolOutput};
use crate::repomap::{self, MapOptions};

/// Time a call may spend scanning and parsing; files not reached by then are
/// listed by path only (and parsed by the next call).
pub const DEADLINE: Duration = Duration::from_secs(10);

pub struct RepoMap;

/// `focus` as a list or a single string (some models send one string).
#[derive(Deserialize)]
#[serde(untagged)]
enum Focus {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    focus: Option<Focus>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    max_tokens: Option<usize>,
}

#[async_trait]
impl Tool for RepoMap {
    fn name(&self) -> &str {
        "repo_map"
    }
    fn description(&self) -> &str {
        "Show a compact map of the project: its source files and their most important definitions (types, functions, \
         classes, methods), ranked by how much the rest of the code uses them, as `line: first line of the definition` \
         under each file. Use it to get oriented in an unfamiliar or large project before reading files, or to find \
         where things are defined and what is related to a file or symbol. `focus`: file or folder paths and/or symbol \
         names to rank toward (their definitions and the code they use come first). `path`: map only this folder. \
         `max_tokens`: size of the map (default 2048). Files ignored by .gitignore, dependencies and build output are \
         left out; symbols are extracted for Rust, Go, Python and JavaScript/TypeScript, other files appear by name."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "focus": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Paths (files or folders, relative to the workspace root) and/or symbol names to rank toward. Optional."
                },
                "path": {"type": "string", "description": "Only map files under this folder (relative to the workspace root). Default: the whole workspace."},
                "max_tokens": {"type": "integer", "minimum": repomap::MIN_TOKENS, "maximum": repomap::MAX_TOKENS, "description": "Approximate size of the map in tokens (default 2048)."}
            },
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, _args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::Other { description: "repo map".into() })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let cwd = ctx.cwd.clone();
        let cancel = ctx.cancel.clone();
        tokio::task::spawn_blocking(move || map(&cwd, a, &cancel)).await.map_err(|e| ToolError::Failed(e.to_string()))?
    }
}

fn map(cwd: &std::path::Path, a: Args, cancel: &tokio_util::sync::CancellationToken) -> Result<ToolOutput, ToolError> {
    let root = canonical_root(cwd)?;
    let scope = match a.path.as_deref().map(str::trim).filter(|p| !p.is_empty() && *p != ".") {
        Some(p) => {
            let dir = resolve_in_workspace(cwd, p)?;
            if !dir.is_dir() {
                return Ok(ToolOutput::err(format!("Folder not found: {p}")));
            }
            Some(super::util::display_rel(&root, &dir))
        }
        None => None,
    };
    let focus = match a.focus {
        Some(Focus::One(s)) => vec![s],
        Some(Focus::Many(v)) => v,
        None => Vec::new(),
    };
    let started = Instant::now();
    let index = repomap::index(&root, scope.as_deref(), started + DEADLINE, Some(cancel)).map_err(|_| ToolError::Cancelled)?;
    let max_tokens = a.max_tokens.unwrap_or(repomap::DEFAULT_TOKENS).clamp(repomap::MIN_TOKENS, repomap::MAX_TOKENS);
    let map = repomap::render(&index, &MapOptions { focus, max_tokens, scope: scope.clone() });
    if map.total_files == 0 {
        return Ok(ToolOutput::ok("No files to map (the folder is empty, or everything in it is ignored)."));
    }
    let mut out = format!(
        "Repo map of {}: {} of {} files shown, most used first; under each file `line: first line of a definition`.\n\n",
        scope.as_deref().unwrap_or("the workspace"),
        map.shown_files,
        map.total_files
    );
    out.push_str(&map.text);
    if !map.unmatched_focus.is_empty() {
        out.push_str(&format!("\n[no file or definition matches: {}]\n", map.unmatched_focus.join(", ")));
    }
    if index.truncated {
        out.push_str(&format!("\n[the scan stopped at {} files; map a folder with `path` to see the rest of it]\n", index.files.len()));
    }
    if index.partial {
        out.push_str("\n[time ran out before every file was read: some show by name only; call again to finish]\n");
    }
    tracing::debug!(files = index.files.len(), parsed = index.parsed_now, ms = started.elapsed().as_millis() as u64, "repo map");
    Ok(ToolOutput::ok(out))
}

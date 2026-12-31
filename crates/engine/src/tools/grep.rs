//! `grep`: regex search over workspace files (respects .gitignore).

use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::util::{canonical_root, clip_line, display_rel, looks_binary, parse_args, resolve_in_workspace};
use super::{Tool, ToolContext, ToolError, ToolOutput};

pub const DEFAULT_MAX_RESULTS: usize = 100;
pub const MAX_RESULTS_LIMIT: usize = 2000;
const MAX_LINE_CHARS: usize = 300;
const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;

pub struct Grep;

#[derive(Deserialize)]
struct Args {
    pattern: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    glob: Option<String>,
    #[serde(default)]
    case_insensitive: Option<bool>,
    #[serde(default)]
    max_results: Option<usize>,
}

#[async_trait]
impl Tool for Grep {
    fn name(&self) -> &str {
        "grep"
    }
    fn description(&self) -> &str {
        "Search file contents in the workspace with a regular expression (Rust regex syntax, like ripgrep). \
         Returns matching lines as `path:line: text`. Files ignored by .gitignore and binary files are skipped. \
         Optional: `path` (file or directory to search, default the workspace root), `glob` to filter file names \
         (e.g. \"*.rs\" or \"src/**/*.ts\"), `case_insensitive`, `max_results` (default 100). \
         Escape regex special characters such as `(`, `.`, `[` when searching for literal text."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Regular expression to search for."},
                "path": {"type": "string", "description": "File or directory to search, relative to the workspace root. Default \".\"."},
                "glob": {"type": "string", "description": "Only search files matching this glob, e.g. \"*.py\". Optional."},
                "case_insensitive": {"type": "boolean", "description": "Case-insensitive search. Default false."},
                "max_results": {"type": "integer", "minimum": 1, "maximum": MAX_RESULTS_LIMIT, "description": "Maximum matching lines to return (default 100)."}
            },
            "required": ["pattern"],
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let a: Args = parse_args(args)?;
        Ok(ApprovalKind::Other { description: format!("grep {}", a.pattern) })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let cwd = ctx.cwd.clone();
        let cancel = ctx.cancel.clone();
        tokio::task::spawn_blocking(move || search(&cwd, a, &cancel))
            .await
            .map_err(|e| ToolError::Failed(e.to_string()))?
    }
}

fn search(cwd: &Path, a: Args, cancel: &CancellationToken) -> Result<ToolOutput, ToolError> {
    let root = canonical_root(cwd)?;
    let base = resolve_in_workspace(cwd, a.path.as_deref().unwrap_or("."))?;
    if !base.exists() {
        return Ok(ToolOutput::err(format!("Path not found: {}", display_rel(&root, &base))));
    }
    let re = regex::RegexBuilder::new(&a.pattern)
        .case_insensitive(a.case_insensitive.unwrap_or(false))
        .size_limit(50 * 1024 * 1024)
        .build()
        .map_err(|e| ToolError::InvalidArgs(format!("invalid regex: {e}")))?;
    let max = a.max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, MAX_RESULTS_LIMIT);

    let mut builder = ignore::WalkBuilder::new(&base);
    builder
        .hidden(false)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|e| e.file_name() != ".git");
    if let Some(g) = a.glob.as_deref().filter(|g| !g.trim().is_empty()) {
        let mut ob = ignore::overrides::OverrideBuilder::new(&base);
        ob.add(g.trim()).map_err(|e| ToolError::InvalidArgs(format!("invalid glob: {e}")))?;
        builder.overrides(ob.build().map_err(|e| ToolError::InvalidArgs(format!("invalid glob: {e}")))?);
    }

    let mut results: Vec<String> = Vec::new();
    let mut files_with_matches = 0usize;
    let mut truncated = false;
    'walk: for entry in builder.build() {
        if cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let Ok(entry) = entry else { continue };
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        if entry.metadata().map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(true) {
            continue;
        }
        let Ok(file) = std::fs::File::open(path) else { continue };
        let mut reader = BufReader::new(file);
        // Binary check on the first chunk.
        let mut head = Vec::with_capacity(8192);
        if (&mut reader).take(8192).read_to_end(&mut head).is_err() || looks_binary(&head) {
            continue;
        }
        let rest = std::io::Cursor::new(head).chain(reader);
        let rel = display_rel(&root, path);
        let mut matched_file = false;
        for (idx, line) in BufReader::new(rest).split(b'\n').enumerate() {
            let Ok(line) = line else { break };
            let text = String::from_utf8_lossy(&line);
            let text = text.strip_suffix('\r').unwrap_or(&text);
            if re.is_match(text) {
                if results.len() >= max {
                    truncated = true;
                    break 'walk;
                }
                if !matched_file {
                    matched_file = true;
                    files_with_matches += 1;
                }
                results.push(format!("{rel}:{}: {}", idx + 1, clip_line(text, MAX_LINE_CHARS)));
            }
        }
    }
    if results.is_empty() {
        return Ok(ToolOutput::ok(format!("No matches for /{}/.", a.pattern)));
    }
    let mut out = results.join("\n");
    out.push('\n');
    if truncated {
        out.push_str(&format!(
            "\n[stopped after {max} matches; narrow the search with `path`/`glob` or raise max_results]\n"
        ));
    } else {
        out.push_str(&format!("\n[{} matches in {files_with_matches} files]\n", results.len()));
    }
    Ok(ToolOutput::ok(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(pattern: &str) -> Args {
        Args { pattern: pattern.into(), path: None, glob: None, case_insensitive: None, max_results: None }
    }

    #[test]
    fn stopped_when_the_person_stops_it() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a"), "x").unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(matches!(search(d.path(), args("x"), &cancel), Err(ToolError::Cancelled)));
    }

    #[test]
    fn windows_line_ends_and_very_long_lines() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.txt"), format!("one\r\n{}\n", "y".repeat(5000))).unwrap();
        let run = |p: &str| search(d.path(), args(p), &CancellationToken::new()).unwrap().content;
        assert!(run("one$").starts_with("a.txt:1: one\n"));
        assert!(run("yyy").lines().next().unwrap().chars().count() < 400);
    }

    #[test]
    fn wrong_places_and_patterns() {
        let d = tempfile::tempdir().unwrap();
        let none = CancellationToken::new();
        assert!(search(d.path(), Args { path: Some("nope".into()), ..args("x") }, &none).unwrap().is_error);
        assert!(matches!(search(d.path(), Args { glob: Some("a{".into()), ..args("x") }, &none), Err(ToolError::InvalidArgs(_))));
        assert!(search(d.path(), Args { path: Some("..".into()), ..args("x") }, &none).is_err());
    }
}

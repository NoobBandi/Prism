//! `read_file`: read a text file with line numbers.

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;

use super::util::{clip_line, display_rel, looks_binary, parse_args, resolve_in_workspace};
use super::{Tool, ToolContext, ToolError, ToolOutput};

/// Maximum number of lines returned when no explicit range is given.
pub const DEFAULT_MAX_LINES: usize = 2000;
/// Files larger than this are refused.
pub const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 2000;

pub struct ReadFile;

#[derive(Deserialize)]
struct Args {
    path: String,
    #[serde(default)]
    start_line: Option<usize>,
    #[serde(default)]
    end_line: Option<usize>,
}

#[async_trait]
impl Tool for ReadFile {
    fn name(&self) -> &str {
        "read_file"
    }
    fn description(&self) -> &str {
        "Read a text file from the workspace. Returns the content with 1-based line numbers \
         (format: `line_number<TAB>text`). Paths are relative to the workspace root. \
         Use `start_line` and `end_line` (inclusive, 1-based) to read part of a large file; \
         without them at most 2000 lines are returned. Binary files are refused. \
         Use this before editing a file so your patch matches its exact current content."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File path relative to the workspace root."},
                "start_line": {"type": "integer", "minimum": 1, "description": "First line to read (1-based, inclusive). Optional."},
                "end_line": {"type": "integer", "minimum": 1, "description": "Last line to read (1-based, inclusive). Optional."}
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        true
    }
    async fn describe(&self, args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let a: Args = parse_args(args)?;
        Ok(ApprovalKind::Other { description: format!("read {}", a.path) })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let cwd = ctx.cwd.clone();
        tokio::task::spawn_blocking(move || read(&cwd, a))
            .await
            .map_err(|e| ToolError::Failed(e.to_string()))?
    }
}

fn read(cwd: &std::path::Path, a: Args) -> Result<ToolOutput, ToolError> {
    // Files the person attached in a group's room live in Prism's uploads folder.
    let abs = match resolve_in_workspace(cwd, &a.path) {
        Ok(p) => p,
        Err(e) => crate::group::uploads::readable(&a.path).ok_or(e)?,
    };
    let root = super::util::canonical_root(cwd)?;
    let rel = display_rel(&root, &abs);
    let meta = match std::fs::metadata(&abs) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ToolOutput::err(format!("File not found: {rel}")));
        }
        Err(e) => return Ok(ToolOutput::err(format!("Cannot read {rel}: {e}"))),
    };
    if meta.is_dir() {
        return Ok(ToolOutput::err(format!("{rel} is a directory; use list_dir instead.")));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Ok(ToolOutput::err(format!(
            "{rel} is too large ({} bytes). Use grep to locate the relevant part.",
            meta.len()
        )));
    }
    let bytes = std::fs::read(&abs).map_err(|e| ToolError::Failed(format!("read {rel}: {e}")))?;
    if looks_binary(&bytes) {
        return Ok(ToolOutput::err(format!("{rel} appears to be a binary file ({} bytes); not shown.", bytes.len())));
    }
    let text = match String::from_utf8(bytes) {
        Ok(t) => t,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    };
    if text.is_empty() {
        return Ok(ToolOutput::ok(format!("({rel} is empty)")));
    }
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let start = a.start_line.unwrap_or(1).max(1);
    if start > total {
        return Ok(ToolOutput::err(format!("start_line {start} is past the end of {rel} ({total} lines).")));
    }
    let explicit_end = a.end_line.map(|e| e.min(total));
    let end = match explicit_end {
        Some(e) if e < start => {
            return Ok(ToolOutput::err(format!("end_line {} is before start_line {start}.", a.end_line.unwrap())));
        }
        Some(e) => e,
        None => (start + DEFAULT_MAX_LINES - 1).min(total),
    };
    let width = end.to_string().len().max(4);
    let mut out = String::with_capacity((end - start + 1) * 40);
    for (i, line) in lines[start - 1..end].iter().enumerate() {
        let n = start + i;
        let line = line.strip_suffix('\r').unwrap_or(line);
        out.push_str(&format!("{n:>width$}\t{}\n", clip_line(line, MAX_LINE_CHARS)));
    }
    if end < total || start > 1 {
        out.push_str(&format!("\n[showing lines {start}-{end} of {total} in {rel}"));
        if end < total {
            out.push_str(&format!("; use start_line={} to read more", end + 1));
        }
        out.push(']');
    }
    Ok(ToolOutput::ok(out))
}

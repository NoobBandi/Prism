//! `write_file`: create or overwrite a file.

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;

use super::util::{canonical_root, display_rel, file_change, looks_binary, parse_args, resolve_in_workspace, unified_diff};
use super::{Tool, ToolContext, ToolError, ToolOutput};

pub struct WriteFile;

#[derive(Deserialize)]
struct Args {
    path: String,
    content: String,
}

/// Current text content of a file, `None` if it does not exist.
/// Binary files yield `Some("")`-like placeholder handled by callers.
fn read_existing(abs: &std::path::Path) -> Result<Option<Vec<u8>>, ToolError> {
    match std::fs::read(abs) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(ToolError::Failed(format!("read {}: {e}", abs.display()))),
    }
}

#[async_trait]
impl Tool for WriteFile {
    fn name(&self) -> &str {
        "write_file"
    }
    fn description(&self) -> &str {
        "Create a new file or completely overwrite an existing file with `content`. Parent directories \
         are created automatically. Paths are relative to the workspace root. `content` must be the \
         ENTIRE file content (no placeholders like \"rest unchanged\"). For small changes to an existing \
         file prefer apply_patch."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File path relative to the workspace root."},
                "content": {"type": "string", "description": "Full content to write to the file."}
            },
            "required": ["path", "content"],
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let a: Args = parse_args(args)?;
        let root = canonical_root(&ctx.cwd)?;
        let abs = resolve_in_workspace(&ctx.cwd, &a.path)?;
        let rel = display_rel(&root, &abs);
        if abs.is_dir() {
            return Err(ToolError::InvalidArgs(format!("{rel} is a directory")));
        }
        let diff = match read_existing(&abs)? {
            None => unified_diff(&rel, None, Some(&a.content)),
            Some(b) if looks_binary(&b) => String::new(),
            Some(b) => unified_diff(&rel, Some(&String::from_utf8_lossy(&b)), Some(&a.content)),
        };
        Ok(ApprovalKind::FileChange { path: rel, diff })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let root = canonical_root(&ctx.cwd)?;
        let abs = resolve_in_workspace(&ctx.cwd, &a.path)?;
        let rel = display_rel(&root, &abs);
        if abs.is_dir() {
            return Ok(ToolOutput::err(format!("{rel} is a directory; cannot write to it.")));
        }
        let existed = abs.exists();
        let before = read_existing(&abs).ok().flatten().map(|b| String::from_utf8_lossy(&b).into_owned());
        if let Some(parent) = abs.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| ToolError::Failed(format!("create dirs for {rel}: {e}")))?;
        }
        tokio::fs::write(&abs, a.content.as_bytes()).await.map_err(|e| ToolError::Failed(format!("write {rel}: {e}")))?;
        let lines = a.content.lines().count();
        let change = file_change(&rel, if existed { Some(before.as_deref().unwrap_or("")) } else { None }, Some(&a.content));
        Ok(ToolOutput::ok(format!(
            "{} {rel} ({} bytes, {lines} lines).",
            if existed { "Overwrote" } else { "Created" },
            a.content.len()
        ))
        .with_changes(vec![change]))
    }
}

//! MCP server tools as engine tools: `mcp__<server>__<tool>`.

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde_json::{json, Value};

use super::client::{McpClient, McpToolDef};
use super::McpError;
use crate::tools::{Tool, ToolContext, ToolError, ToolOutput};

/// Longest tool name every provider accepts.
pub const MAX_TOOL_NAME: usize = 64;
/// Longest arguments text shown in an approval.
const MAX_APPROVAL_ARGS: usize = 4000;

/// FNV-1a, 64 bit.
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

fn sanitize(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

/// `mcp__<server>__<tool>` with characters providers reject replaced by `_`,
/// cut to [`MAX_TOOL_NAME`] with a hash suffix when too long.
pub fn mcp_tool_name(server: &str, tool: &str) -> String {
    let name = format!("mcp__{}__{}", sanitize(server), sanitize(tool));
    if name.len() <= MAX_TOOL_NAME {
        name
    } else {
        hashed(&name, server, tool)
    }
}

fn hashed(name: &str, server: &str, tool: &str) -> String {
    let suffix = format!("_{:08x}", fnv1a64(format!("{server}\0{tool}").as_bytes()) as u32);
    let keep = MAX_TOOL_NAME.min(name.len() + suffix.len()) - suffix.len();
    format!("{}{suffix}", &name[..keep.min(name.len())])
}

/// Model-facing names for a server's tools, unique among themselves and
/// against `taken` (which they are added to).
pub fn tool_names(server: &str, tools: &[String], taken: &mut HashSet<String>) -> Vec<String> {
    tools
        .iter()
        .map(|t| {
            let mut n = mcp_tool_name(server, t);
            if taken.contains(&n) {
                n = hashed(&n, server, t);
            }
            taken.insert(n.clone());
            n
        })
        .collect()
}

pub struct McpTool {
    name: String,
    server: String,
    def: McpToolDef,
    description: String,
    client: Arc<McpClient>,
}

impl McpTool {
    pub fn new(name: String, server: &str, def: McpToolDef, client: Arc<McpClient>) -> Self {
        let description = def
            .description
            .clone()
            .filter(|d| !d.trim().is_empty())
            .or_else(|| def.title.clone())
            .unwrap_or_else(|| def.name.clone());
        Self { name, server: server.to_string(), def, description, client }
    }
}

fn clip(s: String, max: usize) -> String {
    if s.chars().count() <= max {
        s
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

/// A `tools/call` result as text for the model.
pub fn result_text(result: &Value) -> String {
    let mut parts = Vec::new();
    for c in result.get("content").and_then(Value::as_array).into_iter().flatten() {
        let s = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("");
        match s("type") {
            "text" => parts.push(s("text").to_string()),
            "image" => parts.push(format!("[image {}]", s("mimeType"))),
            "audio" => parts.push(format!("[audio {}]", s("mimeType"))),
            "resource" => {
                let r = c.get("resource").cloned().unwrap_or_default();
                match r.get("text").and_then(Value::as_str) {
                    Some(t) => parts.push(t.to_string()),
                    None => parts.push(format!("[resource {}]", r.get("uri").and_then(Value::as_str).unwrap_or(""))),
                }
            }
            "resource_link" => parts.push(format!("[link {} {}]", s("name"), s("uri"))),
            other => parts.push(format!("[{other} content]")),
        }
    }
    if parts.is_empty() {
        if let Some(sc) = result.get("structuredContent") {
            return serde_json::to_string_pretty(sc).unwrap_or_default();
        }
    }
    parts.join("\n")
}

#[async_trait]
impl Tool for McpTool {
    fn name(&self) -> &str {
        &self.name
    }
    fn mcp_server(&self) -> Option<&str> {
        Some(&self.server)
    }
    fn description(&self) -> &str {
        &self.description
    }
    fn parameters(&self) -> Value {
        let s = &self.def.input_schema;
        if s.get("type").and_then(Value::as_str) == Some("object") {
            let mut s = s.clone();
            if s.get("properties").is_none() {
                s["properties"] = json!({});
            }
            s
        } else {
            json!({ "type": "object", "properties": {} })
        }
    }
    fn is_read_only(&self) -> bool {
        self.def.read_only == Some(true)
    }
    async fn describe(&self, args: &Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        Ok(ApprovalKind::McpTool {
            server: self.server.clone(),
            tool: self.def.name.clone(),
            arguments: clip(serde_json::to_string_pretty(args).unwrap_or_default(), MAX_APPROVAL_ARGS),
        })
    }
    async fn run(&self, args: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let args = if args.is_null() { json!({}) } else { args };
        match self.client.call_tool(&self.def.name, args, Some(&ctx.cancel)).await {
            Ok(result) => {
                let text = result_text(&result);
                if result.get("isError").and_then(Value::as_bool) == Some(true) {
                    Ok(ToolOutput::err(if text.is_empty() { "the tool failed".to_string() } else { text }))
                } else {
                    Ok(ToolOutput::ok(text))
                }
            }
            Err(McpError::Cancelled) => Err(ToolError::Cancelled),
            Err(e) => Ok(ToolOutput::err(e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe_short_and_unique() {
        assert_eq!(mcp_tool_name("github", "create_issue"), "mcp__github__create_issue");
        assert_eq!(mcp_tool_name("my srv", "do.it now"), "mcp__my_srv__do_it_now");
        let long = mcp_tool_name("server", &"x".repeat(100));
        assert_eq!(long.len(), MAX_TOOL_NAME);
        assert!(long.starts_with("mcp__server__xxx"));
        let mut taken = HashSet::new();
        let n = tool_names("s", &["a b".into(), "a.b".into()], &mut taken);
        assert_eq!(n[0], "mcp__s__a_b");
        assert_ne!(n[0], n[1]);
        assert!(n[1].len() <= MAX_TOOL_NAME);
    }

    #[test]
    fn results_become_text() {
        let r = json!({ "content": [
            { "type": "text", "text": "hello" },
            { "type": "image", "mimeType": "image/png", "data": "…" },
            { "type": "resource", "resource": { "uri": "file:///a", "text": "body" } },
            { "type": "resource_link", "name": "doc", "uri": "https://x" },
        ]});
        assert_eq!(result_text(&r), "hello\n[image image/png]\nbody\n[link doc https://x]");
        assert_eq!(result_text(&json!({ "content": [], "structuredContent": { "n": 1 } })), "{\n  \"n\": 1\n}");
    }
}

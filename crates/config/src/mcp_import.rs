//! MCP servers set up in other apps (Claude, Cursor, Codex), so they can be
//! added to Prism with one click, and definitions copied from a Codex config.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::McpServerConfig;

/// A server found in another app's settings.
#[derive(Debug, Clone, PartialEq)]
pub struct FoundServer {
    /// `"Claude Desktop"`, `"Claude Code"`, `"Cursor"`, `"Codex"`.
    pub app: &'static str,
    pub path: PathBuf,
    /// Its name there, made valid for Prism.
    pub name: String,
    pub server: McpServerConfig,
}

/// `name` with what a server name can't hold replaced.
pub fn clean_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        let c = if c.is_ascii_alphanumeric() || c == '_' { c } else { '-' };
        if c == '-' && (out.is_empty() || out.ends_with('-')) {
            continue;
        }
        out.push(c);
    }
    out.truncate(32);
    let out = out.trim_end_matches('-');
    if out.is_empty() { "server".into() } else { out.into() }
}

/// One entry of an `mcpServers` object. `None`: no command or URL, or the old
/// SSE transport, which Prism does not speak.
pub fn server_from_json(v: &Value) -> Option<McpServerConfig> {
    let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let map = |k: &str| -> BTreeMap<String, String> {
        let Some(o) = v.get(k).and_then(Value::as_object) else { return BTreeMap::new() };
        o.iter()
            .filter_map(|(k, v)| match v {
                Value::String(s) => Some((k.clone(), s.clone())),
                Value::Number(_) | Value::Bool(_) => Some((k.clone(), v.to_string())),
                _ => None,
            })
            .collect()
    };
    let mut out = McpServerConfig { enabled: true, ..Default::default() };
    if let Some(url) = text("url").or_else(|| text("serverUrl")).or_else(|| text("httpUrl")) {
        if text("type").as_deref() == Some("sse") || !crate::mcp::valid_server_url(&url) {
            return None;
        }
        out.url = Some(url);
        out.http_headers = map("headers");
        // Claude Code writes camelCase, Codex snake_case.
        let oauth = |a: &str, b: &str| v.get("oauth").and_then(|o| o.get(a).or_else(|| o.get(b))).cloned();
        let id = oauth("clientId", "client_id").and_then(|x| x.as_str().map(str::to_string));
        out.oauth = id.map(|id| crate::mcp::McpOAuthConfig {
            client_id: Some(id),
            callback_port: oauth("callbackPort", "callback_port").and_then(|p| p.as_u64()).and_then(|p| u16::try_from(p).ok()),
        });
    } else {
        out.command = Some(text("command")?);
        out.args = v
            .get("args")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string).or_else(|| x.is_number().then(|| x.to_string()))).collect())
            .unwrap_or_default();
        out.env = map("env");
        out.cwd = text("cwd");
    }
    Some(out)
}

/// `[mcp_servers.<name>]` sections of a TOML text (all of a Codex config, or
/// just the sections copied from one).
pub fn servers_from_toml(text: &str) -> Result<BTreeMap<String, McpServerConfig>, String> {
    #[derive(serde::Deserialize)]
    struct File {
        #[serde(default)]
        mcp_servers: BTreeMap<String, toml::Value>,
    }
    let f: File = toml::from_str(text).map_err(|e| e.message().to_string())?;
    Ok(f.mcp_servers
        .into_iter()
        .filter_map(|(name, v)| {
            let mut s: McpServerConfig = v.try_into().ok()?;
            s.normalize();
            (s.command.is_some() != s.url.is_some()).then(|| (clean_name(&name), s))
        })
        .collect())
}

/// Servers in the settings of other apps. `home`: the user's folder;
/// `app_data`: where apps keep settings (`~/Library/Application Support`,
/// `%APPDATA%`, `~/.config`). Files that are missing or unreadable are skipped.
pub fn other_apps(home: &Path, app_data: Option<&Path>) -> Vec<FoundServer> {
    let mut out: Vec<FoundServer> = Vec::new();
    let json = [
        ("Claude Desktop", app_data.map(|d| d.join("Claude").join("claude_desktop_config.json"))),
        ("Claude Code", Some(home.join(".claude.json"))),
        ("Cursor", Some(home.join(".cursor").join("mcp.json"))),
    ];
    for (app, path) in json {
        let Some(path) = path else { continue };
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        let Some(map) = v.get("mcpServers").and_then(Value::as_object) else { continue };
        for (name, s) in map {
            if let Some(server) = server_from_json(s) {
                out.push(FoundServer { app, path: path.clone(), name: clean_name(name), server });
            }
        }
    }
    let codex = home.join(".codex").join("config.toml");
    if let Ok(text) = std::fs::read_to_string(&codex) {
        for (name, mut server) in servers_from_toml(&text).unwrap_or_default() {
            server.enabled = true;
            out.push(FoundServer { app: "Codex", path: codex.clone(), name, server });
        }
    }
    // The same server in two apps is offered once.
    let mut seen: Vec<McpServerConfig> = Vec::new();
    out.retain(|f| {
        let new = !seen.iter().any(|s| same_target(s, &f.server));
        if new {
            seen.push(f.server.clone());
        }
        new
    });
    out
}

/// Both run the same command, or talk to the same URL.
pub fn same_target(a: &McpServerConfig, b: &McpServerConfig) -> bool {
    match (&a.url, &b.url) {
        (Some(x), Some(y)) => x.trim_end_matches('/') == y.trim_end_matches('/'),
        (None, None) => a.command == b.command && a.args == b.args,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_are_made_valid() {
        assert_eq!(clean_name("brave search"), "brave-search");
        assert_eq!(clean_name("@scope/my.server!"), "scope-my-server");
        assert_eq!(clean_name("天氣"), "server");
        assert!(crate::mcp::valid_server_name(&clean_name(&"long name ".repeat(9))));
    }

    #[test]
    fn json_entries_of_every_shape() {
        let s = server_from_json(&json!({ "command": "npx", "args": ["-y", "x", 8080], "env": { "PORT": 1, "KEY": "v" } })).unwrap();
        assert_eq!((s.command.as_deref(), s.args.len(), s.env["PORT"].as_str()), (Some("npx"), 3, "1"));
        for key in ["url", "serverUrl", "httpUrl"] {
            let s = server_from_json(&json!({ key: "https://x.dev/mcp", "headers": { "X-Team": "core" } })).unwrap();
            assert_eq!((s.url.as_deref(), s.http_headers["X-Team"].as_str()), (Some("https://x.dev/mcp"), "core"));
        }
        assert!(server_from_json(&json!({ "type": "sse", "url": "https://x.dev/sse" })).is_none());
        assert!(server_from_json(&json!({ "args": [] })).is_none());
        let s = server_from_json(&json!({ "type": "http", "url": "https://x.dev/mcp", "oauth": { "clientId": "abc", "callbackPort": 8080 } })).unwrap();
        assert_eq!((s.oauth_client_id(), s.oauth.as_ref().unwrap().callback_port), (Some("abc"), Some(8080)));
    }

    #[test]
    fn codex_sections_parse_without_the_rest_of_the_file() {
        let m = servers_from_toml("[mcp_servers.a]\ncommand = \"npx\"\nargs = [\"-y\", \"b\"]\n[mcp_servers.a.env]\nK = \"v\"\n[mcp_servers.\"c d\"]\nurl = \"https://x\"\n[mcp_servers.none]\n").unwrap();
        assert_eq!(m.keys().map(String::as_str).collect::<Vec<_>>(), ["a", "c-d"]);
        assert_eq!(m["a"].env["K"], "v");
        assert!(servers_from_toml("[mcp_servers.a\n").is_err());
    }

    #[test]
    fn other_apps_are_read_and_repeats_dropped() {
        let home = tempfile::tempdir().unwrap();
        let data = home.path().join("data");
        let put = |p: PathBuf, t: &str| {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        };
        put(data.join("Claude/claude_desktop_config.json"), r#"{"mcpServers":{"files":{"command":"npx","args":["fs"]}}}"#);
        put(home.path().join(".claude.json"), r#"{"projects":{},"mcpServers":{"fs2":{"command":"npx","args":["fs"]},"docs":{"type":"http","url":"https://d/mcp/"}}}"#);
        put(home.path().join(".cursor/mcp.json"), "not json");
        put(home.path().join(".codex/config.toml"), "model = \"x\"\n[mcp_servers.docs]\nurl = \"https://d/mcp\"\n[mcp_servers.git]\ncommand = \"uvx\"\nenabled = false\n");
        let f = other_apps(home.path(), Some(&data));
        let got: Vec<(&str, &str)> = f.iter().map(|f| (f.app, f.name.as_str())).collect();
        assert_eq!(got, [("Claude Desktop", "files"), ("Claude Code", "docs"), ("Codex", "git")]);
        assert!(f[2].server.enabled, "added servers start");
        assert!(other_apps(Path::new("/nonexistent"), None).is_empty());
    }
}

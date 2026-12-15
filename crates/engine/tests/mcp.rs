//! MCP over stdio and the manager. The fake server is this test binary run
//! again with PRISM_FAKE_MCP set (see `fake_mcp_server`).

#[path = "agent_support/mod.rs"]
mod support;

use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use prism_config::McpServerConfig;
use prism_engine::mcp::McpManager;
use prism_engine::tools::{DynTool, ToolContext, ToolError, ToolRegistry};
use prism_protocol::{AgentMode, ApprovalKind};
use serde_json::{json, Value};

const LONG: &str = "a tool with spaces and a very long name that goes on and on and on";

/// The fake server: a JSON-RPC loop on stdin / stdout.
#[test]
fn fake_mcp_server() {
    let Ok(mode) = std::env::var("PRISM_FAKE_MCP") else { return };
    let log = std::env::var("PRISM_FAKE_LOG").ok();
    let note = |s: &str| {
        if let Some(p) = &log {
            let mut f = std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap();
            writeln!(f, "{s}").unwrap();
        }
    };
    note(&format!("pid {}", std::process::id()));
    if mode == "crash" {
        eprintln!("boom: FAKE_TOKEN is not set");
        std::process::exit(1);
    }
    let out = std::io::stdout();
    let send = |v: Value| {
        let mut o = out.lock();
        writeln!(o, "{v}").unwrap();
        o.flush().unwrap();
    };
    println!("fake server starting (not JSON)");
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("").to_string();
        if method.is_empty() {
            // Our ping's answer.
            if msg["id"] == "srv-ping" && msg.get("result").is_some() {
                note("pong ok");
            }
            continue;
        }
        note(&method);
        let p = &msg["params"];
        let result = match method.as_str() {
            "initialize" => json!({
                "protocolVersion": p["protocolVersion"],
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "fake-mcp", "version": "1.2.3" },
                "instructions": "Use the fake tools for testing.",
            }),
            "notifications/initialized" => {
                send(json!({ "jsonrpc": "2.0", "id": "srv-ping", "method": "ping" }));
                send(json!({ "jsonrpc": "2.0", "method": "notifications/message", "params": { "level": "info", "data": "hi" } }));
                continue;
            }
            "notifications/cancelled" => {
                note(&format!("cancelled {}", p["requestId"]));
                continue;
            }
            "tools/list" if p.get("cursor").is_none() => json!({
                "tools": [
                    { "name": "echo", "description": "Echo the arguments", "inputSchema": { "type": "object", "properties": { "text": { "type": "string" } } } },
                    { "name": "read_notes", "title": "Read notes", "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": true } },
                ],
                "nextCursor": "page2",
            }),
            "tools/list" => json!({ "tools": [
                { "name": LONG, "description": "Long" },
                { "name": "fail", "description": "Always fails" },
                { "name": "slow", "description": "Takes ten seconds" },
            ] }),
            "tools/call" => match p["name"].as_str().unwrap_or("") {
                "echo" => json!({ "content": [{ "type": "text", "text": format!("echo: {}", p["arguments"]) }] }),
                "read_notes" => json!({ "content": [], "structuredContent": { "notes": 2 } }),
                "fail" => json!({ "content": [{ "type": "text", "text": "it broke" }], "isError": true }),
                "slow" => {
                    // Answer later from another thread; keep reading (the cancel notice).
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(10));
                        println!("{}", json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [] } }));
                    });
                    continue;
                }
                _ => {
                    send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32602, "message": "unknown tool" } }));
                    continue;
                }
            },
            _ => {
                if id.is_some() {
                    send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "method not found" } }));
                }
                continue;
            }
        };
        send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }
    note("exit");
}

fn fake(log: &Path, extra: impl FnOnce(&mut McpServerConfig)) -> McpServerConfig {
    let mut c = McpServerConfig {
        command: Some(std::env::current_exe().unwrap().to_string_lossy().into_owned()),
        args: ["fake_mcp_server", "--exact", "--nocapture", "--test-threads=1"].map(String::from).to_vec(),
        enabled: true,
        ..Default::default()
    };
    c.env.insert("PRISM_FAKE_MCP".into(), "1".into());
    c.env.insert("PRISM_FAKE_LOG".into(), log.to_string_lossy().into_owned());
    extra(&mut c);
    c
}

async fn wait_for(m: &McpManager, name: &str, state: &str) -> prism_protocol::McpServerStatus {
    let mut rx = m.subscribe();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(s) = m.status().into_iter().find(|s| s.name == name && s.state == state) {
            return s;
        }
        assert!(tokio::time::Instant::now() < deadline, "{name} never became {state}: {:?}", m.status());
        let _ = tokio::time::timeout(Duration::from_millis(200), rx.changed()).await;
    }
}

fn ctx() -> ToolContext {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    ToolContext { cwd: std::env::temp_dir(), shell_rules: Default::default(), cancel: Default::default(), events: tx, background: None, sandbox: None }
}

fn tool(tools: &[DynTool], name: &str) -> DynTool {
    tools.iter().find(|t| t.name() == name).cloned().unwrap_or_else(|| panic!("no {name}"))
}

fn log_text(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap_or_default()
}

fn pids(p: &Path) -> Vec<String> {
    log_text(p).lines().filter_map(|l| l.strip_prefix("pid ")).map(str::to_string).collect()
}

fn alive(pid: &str) -> bool {
    std::process::Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
}

async fn until(mut f: impl FnMut() -> bool) -> bool {
    for _ in 0..100 {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stdio_server_tools_calls_and_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("fake.log");
    let m = McpManager::new();
    let mut servers = BTreeMap::new();
    servers.insert("fake".to_string(), fake(&log, |c| c.tool_timeout_sec = Some(1)));
    m.sync(&servers);
    assert_eq!(m.status()[0].state, "starting");

    // Handshake, both tools/list pages, server info, the server's ping answered.
    let st = wait_for(&m, "fake", "ready").await;
    assert_eq!((st.server_name.as_deref(), st.server_version.as_deref()), (Some("fake-mcp"), Some("1.2.3")));
    assert_eq!(st.transport, "stdio");
    let names: Vec<&str> = st.tools.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, vec!["echo", "read_notes", LONG, "fail", "slow"]);
    assert!(st.tools[1].read_only && !st.tools[0].read_only);
    assert_eq!(st.tools[1].description.as_deref(), Some("Read notes"), "title stands in for a missing description");
    assert!(until(|| log_text(&log).contains("pong ok")).await, "{}", log_text(&log));
    assert_eq!(m.instructions(), vec![("fake".to_string(), "Use the fake tools for testing.".to_string())]);

    let tools = m.tools();
    let model_names: Vec<String> = tools.iter().map(|t| t.name().to_string()).collect();
    assert!(model_names.contains(&"mcp__fake__echo".to_string()), "{model_names:?}");
    assert!(model_names.iter().all(|n| n.len() <= 64 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')), "{model_names:?}");
    assert!(model_names.iter().any(|n| n.starts_with("mcp__fake__a_tool_with_spaces")));

    // Calls.
    let echo = tool(&tools, "mcp__fake__echo");
    assert!(!echo.is_read_only());
    assert_eq!(echo.parameters()["properties"]["text"]["type"], "string");
    let kind = echo.describe(&json!({ "text": "hi" }), &ctx()).await.unwrap();
    assert!(matches!(&kind, ApprovalKind::McpTool { server, tool, arguments } if server == "fake" && tool == "echo" && arguments.contains("\"hi\"")), "{kind:?}");
    let out = echo.run(json!({ "text": "hi" }), &ctx()).await.unwrap();
    assert!(!out.is_error && out.content == r#"echo: {"text":"hi"}"#, "{out:?}");
    let notes = tool(&tools, "mcp__fake__read_notes");
    assert!(notes.is_read_only());
    assert_eq!(notes.parameters(), json!({ "type": "object", "properties": {} }));
    assert!(notes.run(json!({}), &ctx()).await.unwrap().content.contains("\"notes\": 2"));
    let fail = tool(&tools, "mcp__fake__fail").run(json!({}), &ctx()).await.unwrap();
    assert!(fail.is_error && fail.content == "it broke");

    // Timeout: the call gives up after tool_timeout_sec and tells the server.
    let t0 = std::time::Instant::now();
    let slow = tool(&tools, "mcp__fake__slow").run(json!({}), &ctx()).await.unwrap();
    assert!(slow.is_error && slow.content.contains("within 1s"), "{slow:?}");
    assert!(t0.elapsed() < Duration::from_secs(5));
    assert!(until(|| log_text(&log).contains("cancelled")).await, "{}", log_text(&log));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_restart_filters_and_removal() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("fake.log");
    let m = McpManager::new();
    let mut servers = BTreeMap::new();
    servers.insert("fake".to_string(), fake(&log, |_| {}));
    m.sync(&servers);
    wait_for(&m, "fake", "ready").await;

    // Cancelling a call (Stop button) ends it at once.
    let c = ctx();
    let cancel = c.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        cancel.cancel();
    });
    let r = tool(&m.tools(), "mcp__fake__slow").run(json!({}), &c).await;
    assert!(matches!(r, Err(ToolError::Cancelled)), "{r:?}");

    // Switching a tool off: no restart, the tool disappears, status says so.
    let first = pids(&log);
    assert_eq!(first.len(), 1);
    servers.get_mut("fake").unwrap().disabled_tools = vec!["fail".into()];
    m.sync(&servers);
    assert_eq!(m.status()[0].state, "ready");
    assert!(m.tools().iter().all(|t| t.name() != "mcp__fake__fail"));
    assert!(!m.status()[0].tools.iter().find(|t| t.name == "fail").unwrap().enabled);
    servers.get_mut("fake").unwrap().enabled_tools = Some(vec!["echo".into()]);
    m.sync(&servers);
    assert_eq!(m.tools().len(), 1);

    // The registry offers MCP tools next to its own, and asks again each time.
    let mut reg = ToolRegistry::builtin();
    let mm = m.clone();
    reg.set_dynamic(Arc::new(move || mm.tools()));
    assert!(reg.get("mcp__fake__echo").is_some() && reg.get("read_file").is_some());
    assert!(reg.specs(AgentMode::Build).iter().any(|s| s.name == "mcp__fake__echo"));
    assert!(!reg.specs(AgentMode::Plan).iter().any(|s| s.name == "mcp__fake__echo"), "plan mode: read-only tools only");

    // A changed command line restarts the server; the old process ends.
    servers.get_mut("fake").unwrap().env.insert("X".into(), "1".into());
    m.sync(&servers);
    wait_for(&m, "fake", "ready").await;
    assert!(until(|| pids(&log).len() == 2).await);
    assert!(until(|| !alive(&first[0])).await, "old server still running");

    // Restart on request.
    m.restart("fake");
    wait_for(&m, "fake", "ready").await;
    assert!(until(|| pids(&log).len() == 3).await);

    // Switched off, then removed: the process is gone and so are its tools.
    servers.get_mut("fake").unwrap().enabled = false;
    m.sync(&servers);
    assert_eq!(m.status()[0].state, "disabled");
    assert!(m.tools().is_empty());
    let last = pids(&log).pop().unwrap();
    assert!(until(|| !alive(&last)).await, "disabled server still running");
    servers.clear();
    m.sync(&servers);
    assert!(m.status().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failures_explain_themselves() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("fake.log");
    let m = McpManager::new();
    let mut servers = BTreeMap::new();
    servers.insert("crash".to_string(), fake(&log, |c| {
        c.env.insert("PRISM_FAKE_MCP".into(), "crash".into());
    }));
    servers.insert("missing".to_string(), McpServerConfig { command: Some("prism-no-such-mcp-server".into()), enabled: true, ..Default::default() });
    servers.insert("folder".to_string(), fake(&log, |c| c.cwd = Some("/no/such/folder".into())));
    m.sync(&servers);
    let crash = wait_for(&m, "crash", "failed").await;
    let err = crash.error.unwrap();
    assert!(err.contains("exited") && err.contains("boom: FAKE_TOKEN is not set"), "{err}");
    let missing = wait_for(&m, "missing", "failed").await.error.unwrap();
    assert!(missing.contains("command not found: prism-no-such-mcp-server"), "{missing}");
    let folder = wait_for(&m, "folder", "failed").await.error.unwrap();
    assert!(folder.contains("/no/such/folder"), "{folder}");
    assert!(m.tools().is_empty());
}

/// The model calls an MCP tool: the user is asked (server, tool, arguments),
/// then the result goes back to the model. Read-only tools run without asking.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_agent_asks_then_calls_an_mcp_tool() {
    use prism_protocol::{ApprovalDecision, Event, Op, TurnEndReason};
    use support::{calls, start, text, tool_results, Opts, Step};

    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("fake.log");
    let m = McpManager::new();
    let mut servers = BTreeMap::new();
    servers.insert("fake".to_string(), fake(&log, |_| {}));
    m.sync(&servers);
    wait_for(&m, "fake", "ready").await;

    let mm = m.clone();
    let mut h = start(
        vec![
            Step::Events(calls(&[("c1", "mcp__fake__echo", r#"{"text":"yo"}"#)])),
            Step::Events(calls(&[("c2", "mcp__fake__read_notes", "{}")])),
            Step::Events(text("done")),
        ],
        Opts { extra_tools: Some(Arc::new(move || mm.tools())), ..Opts::default() },
    );
    h.say("use the fake server");
    let evs = h.until(|e| matches!(e, Event::ApprovalRequest { .. })).await;
    let Some(Event::ApprovalRequest { request_id, approval, tool, .. }) = evs.last().cloned() else { unreachable!() };
    assert_eq!(tool, "mcp__fake__echo");
    assert!(matches!(&approval, ApprovalKind::McpTool { server, tool, arguments } if server == "fake" && tool == "echo" && arguments.contains("yo")), "{approval:?}");
    h.send(Op::Approval { request_id, decision: ApprovalDecision::Approve });
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(!evs.iter().any(|e| matches!(e, Event::ApprovalRequest { .. })), "read-only MCP tools run without asking");

    // The model was offered the MCP tools and got both results back.
    let reqs = h.provider.requests();
    assert!(reqs[0].tools.iter().any(|t| t.name == "mcp__fake__echo"));
    let results: Vec<_> = reqs.last().unwrap().messages.iter().flat_map(tool_results).collect();
    assert!(results.iter().any(|(id, c, err)| id == "c1" && c == r#"echo: {"text":"yo"}"# && !err), "{results:?}");
    assert!(results.iter().any(|(id, c, _)| id == "c2" && c.contains("notes")), "{results:?}");
}

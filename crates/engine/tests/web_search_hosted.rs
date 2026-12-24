//! Provider-hosted web search: request bodies and stream parsing.

use prism_engine::protocol::{Message, ModelRequest, StreamEvent, ToolSpec, WebSource};
use prism_engine::provider::{anthropic, openai_responses};
use serde_json::json;

fn req(web_search: bool, tools: bool) -> ModelRequest {
    ModelRequest {
        model: "m".into(),
        messages: vec![Message::user_text("hi")],
        tools: if tools {
            vec![ToolSpec { name: "read_file".into(), description: "d".into(), parameters: json!({"type": "object"}) }]
        } else {
            vec![]
        },
        web_search,
        ..Default::default()
    }
}

#[test]
fn anthropic_body_adds_the_hosted_tool_only_when_asked() {
    let b = anthropic::build_request_body(&req(true, true), "https://api.anthropic.com");
    let tools = b["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 2);
    assert_eq!(tools[1]["type"], "web_search_20250305");
    assert_eq!(tools[1]["name"], "web_search");
    let b = anthropic::build_request_body(&req(true, false), "https://api.anthropic.com");
    assert_eq!(b["tools"].as_array().unwrap().len(), 1);
    let b = anthropic::build_request_body(&req(false, true), "https://api.anthropic.com");
    assert_eq!(b["tools"].as_array().unwrap().len(), 1);
    assert!(anthropic::build_request_body(&req(false, false), "https://api.anthropic.com").get("tools").is_none());
}

#[test]
fn responses_body_adds_the_hosted_tool_and_sources() {
    let b = openai_responses::build_request_body(&req(true, true));
    let tools = b["tools"].as_array().unwrap();
    assert_eq!(tools.last().unwrap(), &json!({"type": "web_search"}));
    assert!(b["include"].as_array().unwrap().contains(&json!("web_search_call.action.sources")));
    let b = openai_responses::build_request_body(&req(false, true));
    assert!(!b["tools"].as_array().unwrap().iter().any(|t| t["type"] == "web_search"));
}

fn sse(events: &[serde_json::Value]) -> String {
    events.iter().map(|e| format!("event: {}\ndata: {}\n\n", e["type"].as_str().unwrap(), e)).collect()
}

#[test]
fn anthropic_server_search_is_reported_not_run() {
    let raw = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 5, "output_tokens": 0}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {}}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{\"query\": \"rust 2026"}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": " edition\"}"}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "content_block_start", "index": 1, "content_block": {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_1", "content": [
            {"type": "web_search_result", "url": "https://blog.rust-lang.org/x", "title": "Rust Blog", "encrypted_content": "abc"},
            {"type": "web_search_result", "url": "https://doc.rust-lang.org/y", "title": "Docs"}
        ]}}),
        json!({"type": "content_block_stop", "index": 1}),
        json!({"type": "content_block_start", "index": 2, "content_block": {"type": "text", "text": ""}}),
        json!({"type": "content_block_delta", "index": 2, "delta": {"type": "text_delta", "text": "Answer"}}),
        json!({"type": "content_block_stop", "index": 2}),
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 9}}),
        json!({"type": "message_stop"}),
    ]);
    let evs = anthropic::parse_sse(&raw).unwrap();
    assert!(!evs.iter().any(|e| matches!(e, StreamEvent::ToolCallStart { .. })), "{evs:?}");
    let ws: Vec<_> = evs.iter().filter(|e| matches!(e, StreamEvent::WebSearch { .. })).collect();
    assert_eq!(ws.len(), 2, "{evs:?}");
    assert!(matches!(ws[0], StreamEvent::WebSearch { id, query, done: false, .. } if id == "srvtoolu_1" && query == "rust 2026 edition"));
    match ws[1] {
        StreamEvent::WebSearch { id, done: true, sources, error: None, .. } => {
            assert_eq!(id, "srvtoolu_1");
            assert_eq!(sources[0], WebSource { title: "Rust Blog".into(), url: "https://blog.rust-lang.org/x".into() });
            assert_eq!(sources.len(), 2);
        }
        other => panic!("{other:?}"),
    }
    assert!(evs.iter().any(|e| matches!(e, StreamEvent::TextDelta { text } if text == "Answer")));
}

#[test]
fn anthropic_search_error_is_reported() {
    let raw = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 5}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "web_search_tool_result", "tool_use_id": "s2", "content": {"type": "web_search_tool_result_error", "error_code": "max_uses_exceeded"}}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
        json!({"type": "message_stop"}),
    ]);
    let evs = anthropic::parse_sse(&raw).unwrap();
    assert!(evs.iter().any(|e| matches!(e, StreamEvent::WebSearch { error: Some(c), done: true, .. } if c == "max_uses_exceeded")), "{evs:?}");
}

#[test]
fn responses_web_search_call_items() {
    let raw = sse(&[
        json!({"type": "response.output_item.added", "output_index": 0, "item": {"type": "web_search_call", "id": "ws_1", "status": "in_progress"}}),
        json!({"type": "response.output_item.done", "output_index": 0, "item": {"type": "web_search_call", "id": "ws_1", "status": "completed",
            "action": {"type": "search", "query": "taipei weather", "sources": [{"type": "url", "url": "https://www.cwa.gov.tw/"}]}}}),
        json!({"type": "response.output_text.delta", "output_index": 1, "delta": "Sunny"}),
        json!({"type": "response.completed", "response": {"status": "completed", "usage": {"input_tokens": 3, "output_tokens": 2}}}),
    ]);
    let evs = openai_responses::parse_sse(&raw).unwrap();
    let ws: Vec<_> = evs.iter().filter(|e| matches!(e, StreamEvent::WebSearch { .. })).collect();
    assert_eq!(ws.len(), 2, "{evs:?}");
    assert!(matches!(ws[0], StreamEvent::WebSearch { done: false, .. }));
    match ws[1] {
        StreamEvent::WebSearch { id, query, done: true, sources, .. } => {
            assert_eq!(id, "ws_1");
            assert_eq!(query, "taipei weather");
            assert_eq!(sources[0].url, "https://www.cwa.gov.tw/");
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn anthropic_compatible_servers_get_no_hosted_tool() {
    let b = anthropic::build_request_body(&req(true, true), "https://dashscope.aliyuncs.com/apps/anthropic");
    assert_eq!(b["tools"].as_array().unwrap().len(), 1);
}

// ── Dynamic filtering (web_search_20260318), pause_turn, containers ─────────

fn req_for(model: &str, messages: Vec<Message>) -> ModelRequest {
    ModelRequest { model: model.into(), messages, web_search: true, ..Default::default() }
}

fn search_tool(b: &serde_json::Value) -> serde_json::Value {
    b["tools"].as_array().unwrap().iter().find(|t| t["name"] == "web_search").cloned().unwrap()
}

#[test]
fn models_with_programmatic_tool_calling_get_the_filtering_search() {
    for m in ["claude-opus-5-5", "claude-sonnet-4-6", "claude-opus-4-6-20260101", "claude-haiku-5-5", "claude-fable-5-2", "us.anthropic.claude-mythos-5"] {
        let t = search_tool(&anthropic::build_request_body(&req_for(m, vec![Message::user_text("hi")]), "https://api.anthropic.com"));
        assert_eq!(t, json!({"type": "web_search_20260318", "name": "web_search", "max_uses": 20}), "{m}");
    }
    for m in ["claude-opus-4-5", "claude-sonnet-4-5-20250929", "claude-haiku-4-5", "claude-3-7-sonnet", "m"] {
        let t = search_tool(&anthropic::build_request_body(&req_for(m, vec![Message::user_text("hi")]), "https://api.anthropic.com"));
        assert_eq!(t, json!({"type": "web_search_20250305", "name": "web_search", "max_uses": 10}), "{m}");
    }
}

#[test]
fn a_refusal_switches_to_the_plain_search() {
    let mut b = anthropic::build_request_body(&req_for("claude-opus-5-5", vec![Message::user_text("hi")]), "https://api.anthropic.com");
    b["container"] = json!("cnt_1");
    assert!(anthropic::search_needs_direct(r#"{"error":{"message":"tools.0: this model requires allowed_callers: [\"direct\"]"}}"#));
    assert!(anthropic::use_basic_search(&mut b));
    assert_eq!(search_tool(&b)["type"], "web_search_20250305");
    assert!(b.get("container").is_none());
    assert!(!anthropic::use_basic_search(&mut b), "already plain");
    assert!(anthropic::container_refused(r#"{"error":{"message":"container cnt_1 has expired"}}"#));
    assert!(!anthropic::container_refused(r#"{"error":{"message":"set allowed_callers on the container tool"}}"#));
}

fn native_reply(blocks: serde_json::Value) -> Message {
    Message {
        role: prism_engine::protocol::Role::Assistant,
        parts: vec![
            prism_engine::protocol::Part::Text { text: "searching".into() },
            prism_engine::protocol::Part::Native { provider: "anthropic".into(), origin: "api.anthropic.com".into(), content: blocks },
        ],
        stats: None,
    }
}

fn tool_result(id: &str) -> Message {
    Message { role: prism_engine::protocol::Role::Tool, parts: vec![prism_engine::protocol::Part::ToolResult { call_id: id.into(), content: "ok".into(), is_error: false }], stats: None }
}

#[test]
fn the_container_goes_with_requests_that_continue_its_turn() {
    let reply = native_reply(json!([
        {"type": "text", "text": "searching"},
        {"type": "server_tool_use", "id": "srvtoolu_c", "name": "code_execution", "input": {"code": "r = await web_search({'query': 'x'})"}},
        {"type": "prism.container", "id": "cnt_9"}
    ]));
    let url = "https://api.anthropic.com";
    // Paused: the reply is the last message.
    let b = anthropic::build_request_body(&req_for("claude-opus-5-5", vec![Message::user_text("find x"), reply.clone()]), url);
    assert_eq!(b["container"], "cnt_9");
    // Prism's own block is not sent as content.
    let content = b["messages"][1]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert!(!content.iter().any(|c| c["type"] == "prism.container"));
    // With the results of its tool calls: still the same turn.
    let b = anthropic::build_request_body(&req_for("claude-opus-5-5", vec![Message::user_text("find x"), reply.clone(), tool_result("t1")]), url);
    assert_eq!(b["container"], "cnt_9");
    // A new prompt starts a new turn; without search there is no container either.
    let b = anthropic::build_request_body(&req_for("claude-opus-5-5", vec![Message::user_text("find x"), reply.clone(), Message::user_text("next")]), url);
    assert!(b.get("container").is_none());
    let mut off = req_for("claude-opus-5-5", vec![Message::user_text("find x"), reply.clone()]);
    off.web_search = false;
    assert!(anthropic::build_request_body(&off, url).get("container").is_none());
    // An expired container is dropped from the request.
    let fresh = anthropic::without_container(&req_for("claude-opus-5-5", vec![Message::user_text("find x"), reply])).unwrap();
    assert!(anthropic::build_request_body(&fresh, url).get("container").is_none());
}

#[test]
fn filtering_code_is_kept_but_not_shown_and_a_pause_is_reported() {
    let raw = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 5}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "server_tool_use", "id": "srvtoolu_code", "name": "code_execution", "input": {}}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{\"code\": \"r = await web_search({'query': 'rust'})\"}"}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "content_block_start", "index": 1, "content_block": {"type": "server_tool_use", "id": "srvtoolu_s", "name": "web_search", "input": {"query": "rust"}, "caller": {"type": "code_execution_20260120", "tool_id": "srvtoolu_code"}}}),
        json!({"type": "content_block_stop", "index": 1}),
        json!({"type": "content_block_start", "index": 2, "content_block": {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_s", "caller": {"type": "code_execution_20260120", "tool_id": "srvtoolu_code"}, "content": [
            {"type": "web_search_result", "url": "https://www.rust-lang.org/", "title": "Rust", "encrypted_content": "e"}
        ]}}),
        json!({"type": "content_block_stop", "index": 2}),
        json!({"type": "message_delta", "delta": {"stop_reason": "pause_turn", "container": {"id": "cnt_7", "expires_at": "2026-12-13T12:00:00Z"}}}),
        json!({"type": "message_stop"}),
    ]);
    let evs = anthropic::parse_sse_from(&raw, "api.anthropic.com").unwrap();
    // The nested search is a search row; the code that ran it is not.
    let begun: Vec<_> = evs.iter().filter_map(|e| match e { StreamEvent::WebSearch { id, done: false, query, .. } => Some((id.as_str(), query.as_str())), _ => None }).collect();
    assert_eq!(begun, [("srvtoolu_s", "rust")]);
    assert!(evs.iter().any(|e| matches!(e, StreamEvent::WebSearch { id, done: true, sources, .. } if id == "srvtoolu_s" && sources.len() == 1)));
    assert!(evs.iter().any(|e| matches!(e, StreamEvent::Done { stop_reason: prism_engine::protocol::StopReason::PauseTurn })), "{evs:?}");
    // Every block is kept as received, and the container goes last.
    let native: Vec<_> = evs.iter().filter_map(|e| match e { StreamEvent::NativeBlock { index, block, .. } => Some((*index, block.clone())), _ => None }).collect();
    assert_eq!(native.len(), 4);
    assert_eq!(native[0].1["input"]["code"], "r = await web_search({'query': 'rust'})");
    assert_eq!(native[3], (u64::MAX, json!({"type": "prism.container", "id": "cnt_7"})));
}

#[test]
fn a_reminder_is_left_out_while_a_hosted_call_waits() {
    use prism_engine::protocol::{Part, Role};
    let url = "https://api.anthropic.com";
    let reminder = "<system-reminder>update the plan</system-reminder>";
    let results = Message {
        role: Role::Tool,
        parts: vec![
            Part::ToolResult { call_id: "toolu_1".into(), content: "ok".into(), is_error: false },
            Part::Text { text: reminder.into() },
        ],
        stats: None,
    };
    // Claude called web search and a client tool at once: the search waits.
    let waiting = native_reply(json!([
        {"type": "server_tool_use", "id": "srvtoolu_w", "name": "web_search", "input": {"query": "x"}},
        {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {"path": "a"}}
    ]));
    let b = anthropic::build_request_body(&req_for("claude-opus-5-5", vec![Message::user_text("go"), waiting, results.clone()]), url);
    let content = b["messages"][2]["content"].as_array().unwrap();
    assert_eq!(content.len(), 1, "{content:?}");
    assert_eq!(content[0]["type"], "tool_result");
    // A finished search (its result is in the reply): the reminder goes along.
    let done = native_reply(json!([
        {"type": "server_tool_use", "id": "srvtoolu_w", "name": "web_search", "input": {"query": "x"}},
        {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_w", "content": []},
        {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {"path": "a"}}
    ]));
    let b = anthropic::build_request_body(&req_for("claude-opus-5-5", vec![Message::user_text("go"), done, results]), url);
    let content = b["messages"][2]["content"].as_array().unwrap();
    assert_eq!(content.len(), 2);
    assert_eq!(content[1]["text"], reminder);
}

// ── Chat Completions servers that search the web themselves ─────────────────

#[test]
fn a_chat_server_with_web_tools_of_its_own() {
    use prism_engine::provider::openai_compat::{build_request_body, CompatOptions};
    let def = |n: &str| ToolSpec { name: n.into(), description: String::new(), parameters: json!({}) };
    let cfg = prism_config::ProviderConfig { web_tools: vec!["ts_web_search".into(), " ts_web_fetch ".into(), "".into()], ..serde_json::from_value(json!({ "kind": "openai_compat", "base_url": "http://x/v1" })).unwrap() };
    let mut req = ModelRequest { model: "m".into(), messages: vec![Message::user_text("hi")], tools: vec![def("read_file"), def("web_fetch")], web_search: true, ..Default::default() };
    let tools = |req: &ModelRequest, cfg| build_request_body(req, &CompatOptions::from_config(cfg))["tools"].as_array().cloned().unwrap_or_default();

    let t = tools(&req, &cfg);
    assert_eq!(t.len(), 3, "the server reads pages, so Prism's web_fetch stays out: {t:?}");
    assert_eq!((t[0]["function"]["name"].as_str(), &t[1], &t[2]), (Some("read_file"), &json!({"type": "ts_web_search"}), &json!({"type": "ts_web_fetch"})));

    // One that only searches: pages are still read by Prism.
    let only = prism_config::ProviderConfig { web_tools: vec!["ts_web_search".into()], ..cfg.clone() };
    assert_eq!(tools(&req, &only).iter().filter(|t| t["function"]["name"] == "web_fetch").count(), 1);

    // Switched off in Settings, a model that takes no tools, or none set.
    req.web_search = false;
    assert_eq!(tools(&req, &cfg).len(), 2);
    req.web_search = true;
    let plain = prism_config::ProviderConfig { web_tools: vec![], ..cfg.clone() };
    assert!(tools(&req, &plain).iter().all(|t| t["type"] == "function"));
    req.tools.clear();
    assert!(tools(&req, &cfg).is_empty());
}

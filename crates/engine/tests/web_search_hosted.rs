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

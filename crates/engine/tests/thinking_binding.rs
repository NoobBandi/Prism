//! Anthropic thinking blocks are bound to everything before them: assistant
//! messages go back exactly as received, stale thinking is dropped (beta
//! block binding) or stripped and resent, and Prism's own history edits
//! remove the reasoning they invalidate.

mod fake_http;

use futures::StreamExt;
use prism_config::{ProviderConfig, ProviderKind};
use prism_engine::context::compact as cc;
use prism_engine::protocol::{Effort, Message, ModelRequest, Part, Role, StreamEvent};
use prism_engine::provider::anthropic::{self, AnthropicProvider, ThinkingStyle};
use prism_engine::provider::Provider;
use serde_json::{json, Value};

fn sse(events: &[Value]) -> String {
    events.iter().map(|e| format!("event: {}\ndata: {}\n\n", e["type"].as_str().unwrap(), e)).collect()
}

/// A reply with every kind of block, streamed the way the API does.
fn reply_stream() -> String {
    sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 9, "output_tokens": 0}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Let me "}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "look."}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "SIG0"}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "content_block_start", "index": 1, "content_block": {"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {}}}),
        json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"query\":"}}),
        json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "\"rust\"}"}}),
        json!({"type": "content_block_stop", "index": 1}),
        json!({"type": "content_block_start", "index": 2, "content_block": {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_1", "content": [{"type": "web_search_result", "url": "https://r.example/x", "title": "R", "encrypted_content": "E1"}]}}),
        json!({"type": "content_block_stop", "index": 2}),
        // A progress update: a second signed thinking block right before the tool call.
        json!({"type": "content_block_start", "index": 3, "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
        json!({"type": "content_block_delta", "index": 3, "delta": {"type": "signature_delta", "signature": "SIG3"}}),
        json!({"type": "content_block_stop", "index": 3}),
        json!({"type": "content_block_start", "index": 4, "content_block": {"type": "text", "text": ""}}),
        json!({"type": "content_block_delta", "index": 4, "delta": {"type": "text_delta", "text": "Rust is "}}),
        json!({"type": "content_block_delta", "index": 4, "delta": {"type": "citations_delta", "citation": {"type": "web_search_result_location", "url": "https://r.example/x", "cited_text": "c", "encrypted_index": "I"}}}),
        json!({"type": "content_block_delta", "index": 4, "delta": {"type": "text_delta", "text": "fast."}}),
        json!({"type": "content_block_stop", "index": 4}),
        // A block type Prism doesn't know: kept anyway.
        json!({"type": "content_block_start", "index": 5, "content_block": {"type": "future_block", "data": {"k": 1}}}),
        json!({"type": "content_block_stop", "index": 5}),
        json!({"type": "content_block_start", "index": 6, "content_block": {"type": "tool_use", "id": "toolu_9", "name": "read_file", "input": {}}}),
        json!({"type": "content_block_delta", "index": 6, "delta": {"type": "input_json_delta", "partial_json": "{\"path\":"}}),
        json!({"type": "content_block_delta", "index": 6, "delta": {"type": "input_json_delta", "partial_json": "\"a.md\"}"}}),
        json!({"type": "content_block_stop", "index": 6}),
        json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 20}}),
        json!({"type": "message_stop"}),
    ])
}

fn expected_blocks() -> Value {
    json!([
        {"type": "thinking", "thinking": "Let me look.", "signature": "SIG0"},
        {"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {"query": "rust"}},
        {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_1", "content": [{"type": "web_search_result", "url": "https://r.example/x", "title": "R", "encrypted_content": "E1"}]},
        {"type": "thinking", "thinking": "", "signature": "SIG3"},
        {"type": "text", "text": "Rust is fast.", "citations": [{"type": "web_search_result_location", "url": "https://r.example/x", "cited_text": "c", "encrypted_index": "I"}]},
        {"type": "future_block", "data": {"k": 1}},
        {"type": "tool_use", "id": "toolu_9", "name": "read_file", "input": {"path": "a.md"}},
    ])
}

fn natives(events: &[StreamEvent]) -> Vec<(String, String, u64, Value)> {
    events
        .iter()
        .filter_map(|e| match e {
            StreamEvent::NativeBlock { provider, origin, index, block } => Some((provider.clone(), origin.clone(), *index, block.clone())),
            _ => None,
        })
        .collect()
}

#[test]
fn every_block_is_kept_as_received_in_order() {
    let events = anthropic::parse_sse_from(&reply_stream(), "api.anthropic.com").unwrap();
    let got = natives(&events);
    assert_eq!(got.iter().map(|n| n.2).collect::<Vec<_>>(), vec![0, 1, 2, 3, 4, 5, 6]);
    assert!(got.iter().all(|n| n.0 == "anthropic" && n.1 == "api.anthropic.com"));
    let blocks: Vec<Value> = got.into_iter().map(|n| n.3).collect();
    assert_eq!(Value::Array(blocks), expected_blocks());
    // Before Done, so the message has them when it's put together.
    let done = events.iter().position(|e| matches!(e, StreamEvent::Done { .. })).unwrap();
    let last_native = events.iter().rposition(|e| matches!(e, StreamEvent::NativeBlock { .. })).unwrap();
    assert!(last_native < done);
    // Without an origin (fixtures, other callers) nothing changes.
    assert!(natives(&anthropic::parse_sse(&reply_stream()).unwrap()).is_empty());
}

#[test]
fn a_cut_off_stream_keeps_no_copy() {
    let full = reply_stream();
    // Stop in the middle of the tool call (no content_block_stop for index 6).
    let cut = &full[..full.find("\"a.md\\\"}").unwrap()];
    let cut = format!("{}\n\n{}", &cut[..cut.rfind("event:").unwrap()], sse(&[json!({"type": "message_delta", "delta": {"stop_reason": "max_tokens"}, "usage": {"output_tokens": 20}}), json!({"type": "message_stop"})]));
    let events = anthropic::parse_sse_from(&cut, "api.anthropic.com").unwrap();
    assert!(natives(&events).is_empty(), "a partial reply is rebuilt from its parts");
}

#[test]
fn a_synthesized_tool_id_is_kept_in_the_copy() {
    let raw = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 1, "output_tokens": 0}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "", "name": "ls", "input": {}}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 2}}),
        json!({"type": "message_stop"}),
    ]);
    let events = anthropic::parse_sse_from(&raw, "h").unwrap();
    let id = events.iter().find_map(|e| match e {
        StreamEvent::ToolCallStart { id, .. } => Some(id.clone()),
        _ => None,
    });
    let n = natives(&events);
    assert_eq!(n.len(), 1);
    assert_eq!(n[0].3["id"].as_str(), id.as_deref());
    assert_eq!(n[0].3["input"], json!({}));
}

#[test]
fn dropped_thinking_is_reported() {
    let raw = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 1, "output_tokens": 0}, "input_transformations": [
            {"type": "thinking_dropped", "reason": "prefix_binding_mismatch", "path": "messages.49.content.1"},
            {"type": "something_else"}
        ]}}),
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}}),
        json!({"type": "message_stop"}),
    ]);
    let events = anthropic::parse_sse(&raw).unwrap();
    let dropped: Vec<_> = events.iter().filter(|e| matches!(e, StreamEvent::ThinkingDropped { .. })).collect();
    assert_eq!(dropped, vec![&StreamEvent::ThinkingDropped { reason: "prefix_binding_mismatch".into(), path: "messages.49.content.1".into() }]);
}

fn native_assistant(origin: &str) -> Message {
    Message {
        role: Role::Assistant,
        parts: vec![
            Part::Reasoning { text: "Let me look.".into(), signature: Some("SIG0".into()) },
            Part::Text { text: "Rust is fast.".into() },
            Part::ToolCall { id: "toolu_9".into(), name: "read_file".into(), arguments: json!({"path": "a.md"}) },
            Part::Native { provider: "anthropic".into(), origin: origin.into(), content: expected_blocks() },
        ],
        stats: None,
    }
}

fn convo(origin: &str) -> Vec<Message> {
    vec![
        Message::user_text("is rust fast?"),
        native_assistant(origin),
        Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: "toolu_9".into(), content: "# A".into(), is_error: false }], stats: None },
    ]
}

#[test]
fn the_copy_goes_back_verbatim_to_the_same_host_only() {
    let (m, _) = anthropic::convert_messages_for(&convo("api.anthropic.com"), Some("api.anthropic.com"), true);
    assert_eq!(m[1]["role"], "assistant");
    assert_eq!(m[1]["content"], expected_blocks());

    // Hosted tools not offered this time: their blocks stay out.
    let (m, _) = anthropic::convert_messages_for(&convo("api.anthropic.com"), Some("api.anthropic.com"), false);
    let types: Vec<&str> = m[1]["content"].as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect();
    assert_eq!(types, vec!["thinking", "thinking", "text", "future_block", "tool_use"]);

    // Another host: rebuilt from the parts (as before).
    let (m, _) = anthropic::convert_messages_for(&convo("api.anthropic.com"), Some("proxy.example"), true);
    let types: Vec<&str> = m[1]["content"].as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect();
    assert_eq!(types, vec!["thinking", "text", "tool_use"]);

    // The full body uses the request's host.
    let req = ModelRequest { model: "claude-opus-5-5".into(), messages: convo("api.anthropic.com"), web_search: true, ..Default::default() };
    let b = anthropic::build_request_body(&req, "https://api.anthropic.com");
    assert_eq!(b["messages"][1]["content"], expected_blocks());
}

#[test]
fn block_binding_only_with_adaptive_thinking() {
    let adaptive = ThinkingStyle::Adaptive { can_disable: true, display: true };
    let req = |e: Effort| ModelRequest { model: "claude-opus-5-5".into(), messages: vec![Message::user_text("hi")], effort: Some(e), ..Default::default() };

    let mut b = anthropic::build_request_body_with(&req(Effort::High), "https://api.anthropic.com", adaptive);
    assert!(anthropic::add_block_binding(&mut b, adaptive));
    assert_eq!(b["thinking"]["type"], "adaptive");
    assert_eq!(b["thinking"]["block_binding"], json!({"prefix_mismatch_behavior": "drop_block"}));

    // Thinking switched off: nothing to bind.
    let mut b = anthropic::build_request_body_with(&req(Effort::Off), "https://api.anthropic.com", adaptive);
    assert!(!anthropic::add_block_binding(&mut b, adaptive));
    assert_eq!(b["thinking"]["type"], "disabled");

    // A model that always thinks, at "off": adaptive spelled out to carry it.
    let always = ThinkingStyle::Adaptive { can_disable: false, display: false };
    let mut b = anthropic::build_request_body_with(&req(Effort::Off), "https://api.anthropic.com", always);
    assert!(anthropic::add_block_binding(&mut b, always));
    assert_eq!(b["thinking"], json!({"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}}));

    // Budget thinking (older models) has no binding controls.
    let mut b = anthropic::build_request_body_with(&req(Effort::High), "https://api.anthropic.com", ThinkingStyle::Budget);
    assert!(!anthropic::add_block_binding(&mut b, ThinkingStyle::Budget));
    assert!(b["thinking"].get("block_binding").is_none());
}

/// The error the user hit (enforced account, no beta header sent).
const SIGNATURE_400: &str = r#"{"type":"error","error":{"type":"invalid_request_error","message":"messages.49.content.1: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \"drop_block\". That setting requires the `thinking-binding-controls-2026-08-01` value in the `anthropic-beta` header. Content that preceded this block when it was created is missing from this request, starting at `messages.49`."},"request_id":"req_x"}"#;

#[test]
fn errors_are_told_apart() {
    assert!(anthropic::is_signature_error(SIGNATURE_400));
    assert!(!anthropic::binding_unsupported(SIGNATURE_400), "names block_binding, but it's about the signature");
    let unknown = r#"{"type":"error","error":{"type":"invalid_request_error","message":"thinking.block_binding: Extra inputs are not permitted"}}"#;
    assert!(anthropic::binding_unsupported(unknown));
    assert!(!anthropic::is_signature_error(unknown));
}

#[test]
fn stripping_removes_thinking_everywhere() {
    let req = ModelRequest { messages: convo("api.anthropic.com"), ..Default::default() };
    let s = anthropic::without_thinking(&req).unwrap();
    let a = &s.messages[1];
    assert!(!a.parts.iter().any(|p| matches!(p, Part::Reasoning { .. })));
    let Some(Part::Native { content, .. }) = a.parts.iter().find(|p| matches!(p, Part::Native { .. })) else { panic!() };
    assert!(!content.as_array().unwrap().iter().any(|b| b["type"] == "thinking"));
    assert_eq!(content.as_array().unwrap().len(), 5);
    // Nothing to strip: no retry.
    assert!(anthropic::without_thinking(&ModelRequest { messages: vec![Message::user_text("x")], ..Default::default() }).is_none());
}

#[tokio::test]
async fn refused_thinking_is_stripped_and_sent_once_more() {
    let ok = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 3, "output_tokens": 0}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}}),
        json!({"type": "message_stop"}),
    ]);
    let srv = fake_http::serve(move |r| {
        if r.body.contains("\"thinking\",\"thinking\"") || r.body.contains("\"type\":\"thinking\"") {
            fake_http::Resp::status(400, SIGNATURE_400)
        } else {
            fake_http::Resp::Sse(ok.clone())
        }
    })
    .await;
    let cfg = ProviderConfig { kind: ProviderKind::Anthropic, base_url: srv.base.clone(), ..Default::default() };
    let p = AnthropicProvider::new("t", &cfg, Some("k".into()));
    let host = "127.0.0.1"; // the origin is the host, without the port
    let req = ModelRequest { model: "claude-opus-5-5".into(), messages: convo(host), effort: Some(Effort::High), ..Default::default() };
    let mut s = p.stream(req).await.expect("resent without thinking");
    let mut text = String::new();
    while let Some(ev) = s.next().await {
        if let Ok(StreamEvent::TextDelta { text: t }) = ev {
            text.push_str(&t);
        }
    }
    assert_eq!(text, "ok");
    let reqs = srv.requests();
    assert_eq!(reqs.len(), 2);
    let first = reqs[0].json();
    assert_eq!(first["messages"][1]["content"], expected_blocks().as_array().unwrap().iter().filter(|b| !b["type"].as_str().unwrap().contains("web_search") && b["type"] != "server_tool_use").cloned().collect::<Value>());
    let second = reqs[1].json();
    let types: Vec<&str> = second["messages"][1]["content"].as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect();
    assert_eq!(types, vec!["text", "future_block", "tool_use"]);
    // Not Anthropic's own API: no beta header, no binding field.
    assert!(reqs[0].header("anthropic-beta").is_none());
    assert!(first["thinking"].get("block_binding").is_none());
}

#[test]
fn compaction_drops_reasoning_it_invalidates() {
    let big = "x".repeat(5_000);
    let mut msgs = vec![
        Message::user_text("start"),
        native_assistant("h"),
        Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: "toolu_9".into(), content: big.clone(), is_error: false }], stats: None },
        native_assistant("h"),
        Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: "toolu_9".into(), content: "short".into(), is_error: false }], stats: None },
    ];
    let before_first = msgs[1].clone();
    assert!(cc::trim_old_tool_outputs(&mut msgs, 10));
    // Before the trimmed result: untouched. After it: no reasoning, no copy.
    assert_eq!(msgs[1], before_first);
    let kinds: Vec<&str> = msgs[3].parts.iter().map(|p| match p { Part::Text { .. } => "text", Part::ToolCall { .. } => "call", _ => "other" }).collect();
    assert_eq!(kinds, vec!["text", "call"]);

    // Keep-tail summary: the kept turns lose their reasoning.
    let msgs = vec![Message::user_text("a"), native_assistant("h"), Message::user_text("b"), native_assistant("h")];
    let out = cc::apply_summary(&msgs, 2, "did a");
    assert!(out.iter().all(|m| !m.parts.iter().any(|p| matches!(p, Part::Reasoning { .. } | Part::Native { .. }))));
    assert_eq!(out.last().unwrap().text(), "Rust is fast.");
}

/// The error from a long conversation after Prism was updated mid-way.
const SEARCH_400: &str = r#"{"type":"error","error":{"type":"invalid_request_error","message":"messages.15.content.0: Invalid `encrypted_content` in `search_result` block"},"request_id":"req_y"}"#;

#[test]
fn refused_search_results_are_told_apart_and_stripped() {
    assert!(anthropic::is_server_block_error(SEARCH_400));
    assert!(!anthropic::is_server_block_error(SIGNATURE_400));
    assert!(!anthropic::is_signature_error(SEARCH_400));
    let req = ModelRequest { messages: convo("api.anthropic.com"), ..Default::default() };
    let s = anthropic::without_server_blocks(&req).unwrap();
    let Some(Part::Native { content, .. }) = s.messages[1].parts.iter().find(|p| matches!(p, Part::Native { .. })) else { panic!() };
    let blocks = content.as_array().unwrap();
    let types: Vec<&str> = blocks.iter().map(|b| b["type"].as_str().unwrap()).collect();
    assert_eq!(types, vec!["thinking", "thinking", "text", "future_block", "tool_use"]);
    assert!(blocks.iter().all(|b| b.get("citations").is_none()));
    assert_eq!(blocks[2]["text"], "Rust is fast.");
    // Nothing of the kind: no retry.
    assert!(anthropic::without_server_blocks(&s).is_none());
}

#[tokio::test]
async fn refused_search_results_are_left_out_for_the_rest_of_the_conversation() {
    let ok = sse(&[
        json!({"type": "message_start", "message": {"usage": {"input_tokens": 3, "output_tokens": 0}}}),
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}}),
        json!({"type": "message_stop"}),
    ]);
    let srv = fake_http::serve(move |r| if r.body.contains("\"citations\"") { fake_http::Resp::status(400, SEARCH_400) } else { fake_http::Resp::Sse(ok.clone()) }).await;
    let cfg = ProviderConfig { kind: ProviderKind::Anthropic, base_url: srv.base.clone(), ..Default::default() };
    let p = AnthropicProvider::new("t", &cfg, Some("k".into()));
    let req = |first: &str| {
        let mut m = convo("127.0.0.1");
        m[0] = Message::user_text(first);
        ModelRequest { model: "claude-opus-5-5".into(), messages: m, effort: Some(Effort::High), ..Default::default() }
    };
    assert_eq!(text_of(&p, req("is rust fast?")).await, "ok");
    assert_eq!(srv.requests().len(), 2, "refused once, resent without");
    assert!(!srv.requests()[1].body.contains("\"citations\""));
    assert!(srv.requests()[1].body.contains("Rust is fast."));
    // Same conversation: straight away without them.
    assert_eq!(text_of(&p, req("is rust fast?")).await, "ok");
    assert_eq!(srv.requests().len(), 3);
    // Another conversation still sends its own as they are (and is refused here).
    assert_eq!(text_of(&p, req("something else")).await, "ok");
    let reqs = srv.requests();
    assert_eq!(reqs.len(), 5);
    assert!(reqs[3].body.contains("\"citations\""));
}

async fn text_of(p: &AnthropicProvider, r: ModelRequest) -> String {
    let mut s = p.stream(r).await.expect("stream");
    let mut out = String::new();
    while let Some(ev) = s.next().await {
        if let Ok(StreamEvent::TextDelta { text }) = ev {
            out.push_str(&text);
        }
    }
    out
}

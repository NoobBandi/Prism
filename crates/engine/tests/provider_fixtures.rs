//! Recorded-response tests: feed SSE fixtures through each adapter's parser and
//! assert the exact neutral `StreamEvent` sequence.
//!
//! `qwen_*` fixtures were captured from the live DashScope Token Plan endpoints
//! (model `qwen4-max`); `gemini_*` / `responses_*` are hand-written from the
//! public API docs.

use prism_engine::provider::{anthropic, gemini, openai_compat, openai_responses};
use prism_engine::protocol::{StopReason, StreamEvent, Usage as U};
use StreamEvent::{Done, ReasoningDelta, ReasoningSignature, TextDelta, ToolCallArgsDelta, ToolCallEnd, ToolCallStart};

fn fixture(name: &str) -> String {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name);
    let p = if p.exists() {
        p
    } else {
        // allow running from a shim crate
        std::path::Path::new("/Volumes/Data/Prism/prism/crates/engine/tests/fixtures").join(name)
    };
    std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("read {}: {e}", p.display()))
}

fn text(s: &str) -> StreamEvent {
    TextDelta { text: s.into() }
}
fn reason(s: &str) -> StreamEvent {
    ReasoningDelta { text: s.into() }
}
fn args(id: &str, d: &str) -> StreamEvent {
    ToolCallArgsDelta { id: id.into(), delta: d.into() }
}
fn usage(input: u64, output: u64, cached: u64, reasoning: u64) -> StreamEvent {
    StreamEvent::Usage {
        usage: U { input_tokens: input, output_tokens: output, cached_input_tokens: cached, reasoning_tokens: reasoning },
    }
}
fn done(r: StopReason) -> StreamEvent {
    Done { stop_reason: r }
}

// ---------------------------------------------------------------- OpenAI compat

#[test]
fn openai_compat_text() {
    let evs = openai_compat::parse_sse(&fixture("qwen_openai_text.sse")).unwrap();
    assert_eq!(
        evs,
        vec![text("Hello"), text(", nice"), text(" to meet you."), usage(39, 8, 0, 0), done(StopReason::EndTurn)]
    );
}

#[test]
fn openai_compat_tool_call() {
    let evs = openai_compat::parse_sse(&fixture("qwen_openai_tool.sse")).unwrap();
    let id = "call_54e128ff8d87466b860999d0";
    assert_eq!(
        evs,
        vec![
            ToolCallStart { id: id.into(), name: "get_weather".into() },
            args(id, "{\"city\": "),
            args(id, "\"Taipei"),
            args(id, "\"}"),
            ToolCallEnd { id: id.into() },
            usage(178, 27, 0, 0),
            done(StopReason::ToolUse),
        ]
    );
}

#[test]
fn openai_compat_reasoning() {
    let evs = openai_compat::parse_sse(&fixture("qwen_openai_reason.sse")).unwrap();
    assert_eq!(
        evs,
        vec![
            reason("1"),
            reason("7*23 = "),
            reason("3"),
            reason("91."),
            text("39"),
            text("1"),
            usage(37, 16, 0, 11),
            done(StopReason::EndTurn),
        ]
    );
}

#[test]
fn openai_compat_multi_turn_after_tool_result() {
    let evs = openai_compat::parse_sse(&fixture("qwen_openai_multi.sse")).unwrap();
    let joined: String = evs
        .iter()
        .filter_map(|e| match e {
            TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(joined.contains("24°C"), "{joined}");
    assert!(!evs.iter().any(|e| matches!(e, ToolCallStart { .. })));
    assert!(matches!(evs[evs.len() - 2], StreamEvent::Usage { .. }));
    assert_eq!(evs.last(), Some(&done(StopReason::EndTurn)));
}

#[test]
fn openai_compat_parallel_calls_without_ids_and_late_name() {
    // Synthetic: two calls by index, second call's name arrives after args,
    // no ids at all, finish_reason "stop" (Ollama style), reasoning via `reasoning`.
    let body = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"hmm\"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"a\",\"arguments\":\"{}\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":1,\"function\":{\"arguments\":\"{\\\"x\\\"\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":1,\"function\":{\"name\":\"b\",\"arguments\":\":1}\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n",
    );
    let evs = openai_compat::parse_sse(body).unwrap();
    assert_eq!(evs[0], reason("hmm"));
    let ids: Vec<String> = evs
        .iter()
        .filter_map(|e| match e {
            ToolCallStart { id, .. } => Some(id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert_eq!(
        &evs[1..],
        &[
            ToolCallStart { id: ids[0].clone(), name: "a".into() },
            args(&ids[0], "{}"),
            ToolCallStart { id: ids[1].clone(), name: "b".into() },
            args(&ids[1], "{\"x\""),
            args(&ids[1], ":1}"),
            ToolCallEnd { id: ids[0].clone() },
            ToolCallEnd { id: ids[1].clone() },
            done(StopReason::ToolUse),
        ]
    );
}

#[test]
fn openai_compat_in_stream_error_and_truncation() {
    let body = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\ndata: {\"error\":{\"message\":\"Rate limit\",\"code\":429}}\n\n";
    let err = openai_compat::parse_sse(body).unwrap_err();
    assert!(matches!(err, prism_engine::provider::ProviderError::RateLimited { .. }), "{err:?}");

    let truncated = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n";
    let err = openai_compat::parse_sse(truncated).unwrap_err();
    assert!(matches!(err, prism_engine::provider::ProviderError::Network(_)), "{err:?}");
}

// ---------------------------------------------------------------- Anthropic

#[test]
fn anthropic_text_no_space_sse() {
    // DashScope emits `event:ping` / `data:{...}` without a space after the colon.
    let raw = fixture("qwen_anthropic_text.sse");
    assert!(raw.starts_with("event:ping\ndata:{"));
    let evs = anthropic::parse_sse(&raw).unwrap();
    assert_eq!(
        evs,
        vec![text("Hello"), text(" there"), text(", how are you?"), usage(39, 8, 0, 0), done(StopReason::EndTurn)]
    );
}

#[test]
fn anthropic_tool_call() {
    let evs = anthropic::parse_sse(&fixture("qwen_anthropic_tool.sse")).unwrap();
    let id = "toolu_1cf3aa4f112949ecaa931933";
    assert_eq!(
        evs,
        vec![
            ToolCallStart { id: id.into(), name: "get_weather".into() },
            args(id, "{\"city\": "),
            args(id, "\"Taipei"),
            args(id, "\"}"),
            ToolCallEnd { id: id.into() },
            usage(178, 27, 0, 0),
            done(StopReason::ToolUse),
        ]
    );
}

#[test]
fn anthropic_reasoning() {
    // DashScope sends an empty signature_delta: no ReasoningSignature is emitted.
    let evs = anthropic::parse_sse(&fixture("qwen_anthropic_reason.sse")).unwrap();
    assert_eq!(
        evs,
        vec![
            reason("1"),
            reason("7*23 = "),
            reason("3"),
            reason("91."),
            text("39"),
            text("1"),
            usage(37, 16, 0, 0),
            done(StopReason::EndTurn),
        ]
    );
}

#[test]
fn anthropic_multi_turn_after_tool_result() {
    let evs = anthropic::parse_sse(&fixture("qwen_anthropic_multi.sse")).unwrap();
    let joined: String = evs
        .iter()
        .filter_map(|e| match e {
            TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(joined.contains("24°C"), "{joined}");
    assert!(!evs.iter().any(|e| matches!(e, ToolCallStart { .. })));
    assert_eq!(evs.last(), Some(&done(StopReason::EndTurn)));
}

#[test]
fn anthropic_signature_redacted_and_cache_usage() {
    // Real-Anthropic style: signature delta, redacted thinking, cache usage split
    // between message_start and message_delta, input_json in a single delta.
    let body = r#"event: message_start
data: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"claude","usage":{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":5,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me think"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"EqQBCgIYAhIM"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"ENCRYPTED"}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a.txt\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":2}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":42}}

event: message_stop
data: {"type":"message_stop"}

"#;
    let evs = anthropic::parse_sse(body).unwrap();
    assert_eq!(
        evs,
        vec![
            reason("Let me think"),
            ReasoningSignature { signature: "EqQBCgIYAhIM".into() },
            ReasoningSignature { signature: "redacted:ENCRYPTED".into() },
            ToolCallStart { id: "toolu_1".into(), name: "read_file".into() },
            args("toolu_1", "{\"path\":\"a.txt\"}"),
            ToolCallEnd { id: "toolu_1".into() },
            usage(115, 42, 100, 0),
            done(StopReason::ToolUse),
        ]
    );
}

#[test]
fn anthropic_error_event() {
    let body = "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n";
    let err = anthropic::parse_sse(body).unwrap_err();
    assert!(err.is_retryable(), "{err:?}");
}

// ---------------------------------------------------------------- Gemini

#[test]
fn gemini_text_reasoning_and_tool_call() {
    let evs = gemini::parse_sse(&fixture("gemini_tool.sse")).unwrap();
    let id = match &evs[2] {
        ReasoningSignature { .. } => match &evs[3] {
            ToolCallStart { id, .. } => id.clone(),
            e => panic!("{e:?}"),
        },
        e => panic!("{e:?}"),
    };
    assert_eq!(
        evs,
        vec![
            reason("The user wants weather. "),
            text("Let me check."),
            ReasoningSignature { signature: "gemini:c2lnbmF0dXJl".into() },
            ToolCallStart { id: id.clone(), name: "get_weather".into() },
            args(&id, "{\"city\":\"Taipei\"}"),
            ToolCallEnd { id: id.clone() },
            usage(120, 45, 20, 25),
            done(StopReason::ToolUse),
        ]
    );
}

#[test]
fn gemini_text_only() {
    let evs = gemini::parse_sse(&fixture("gemini_text.sse")).unwrap();
    assert_eq!(evs, vec![text("Hello"), text(" world!"), usage(8, 3, 0, 0), done(StopReason::EndTurn)]);
}

#[test]
fn gemini_max_tokens() {
    let body = "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"abc\"}]},\"finishReason\":\"MAX_TOKENS\"}],\"usageMetadata\":{\"promptTokenCount\":1,\"candidatesTokenCount\":2,\"totalTokenCount\":3}}\r\n\r\n";
    let evs = gemini::parse_sse(body).unwrap();
    assert_eq!(evs, vec![text("abc"), usage(1, 2, 0, 0), done(StopReason::MaxTokens)]);
}

// ---------------------------------------------------------------- OpenAI Responses

#[test]
fn responses_text_and_reasoning() {
    let evs = openai_responses::parse_sse(&fixture("responses_text.sse")).unwrap();
    assert_eq!(
        evs,
        vec![
            reason("Thinking about "),
            reason("greetings."),
            ReasoningSignature { signature: "{\"encrypted_content\":\"gAAAAB\",\"id\":\"rs_1\"}".into() },
            text("Hello"),
            text(" there!"),
            usage(20, 30, 4, 12),
            done(StopReason::EndTurn),
        ]
    );
}

#[test]
fn responses_tool_call() {
    let evs = openai_responses::parse_sse(&fixture("responses_tool.sse")).unwrap();
    assert_eq!(
        evs,
        vec![
            ToolCallStart { id: "call_abc".into(), name: "get_weather".into() },
            args("call_abc", "{\"city\":"),
            args("call_abc", "\"Taipei\"}"),
            ToolCallEnd { id: "call_abc".into() },
            usage(50, 18, 0, 0),
            done(StopReason::ToolUse),
        ]
    );
}

#[test]
fn responses_failed() {
    let body = "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"server_error\",\"message\":\"boom\"}}}\n\n";
    assert!(openai_responses::parse_sse(body).is_err());
}

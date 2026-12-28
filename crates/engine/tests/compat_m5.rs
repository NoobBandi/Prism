//! Plan 3.4 protocol fixes (M5), OpenAI-compatible adapter:
//! DeepSeek `reasoning_content` round-trip, Gemini 3 thought signatures,
//! OpenRouter `reasoning_details`, `stream_options` 400 fallback, tool-call
//! assembly fallbacks, reasoning field variants, v2 capability-driven params.

mod fake_http;

use fake_http::*;
use futures::StreamExt;
use prism_engine::config::{ProviderConfig, ProviderKind};
use prism_engine::protocol::{Effort, Message, ModelRequest, Part, Role, StopReason, StreamEvent};
use prism_engine::provider::catalog::parse_v2_shard;
use prism_engine::provider::openai_compat::{self, CompatOptions};
use prism_engine::provider::{anthropic, build_provider};
use serde_json::{json, Value};
use StreamEvent::*;

fn parse(chunks: &[Value]) -> Vec<StreamEvent> {
    openai_compat::parse_sse(&sse(chunks)).unwrap()
}

fn delta(d: Value) -> Value {
    json!({"choices": [{"index": 0, "delta": d}]})
}

fn finish(reason: &str) -> Value {
    json!({"choices": [{"index": 0, "delta": {}, "finish_reason": reason}]})
}

/// Assemble events into an assistant message the way the agent does.
fn assemble(evs: &[StreamEvent]) -> Message {
    let mut parts: Vec<Part> = vec![];
    for e in evs {
        match e {
            TextDelta { text } => match parts.last_mut() {
                Some(Part::Text { text: t }) => t.push_str(text),
                _ => parts.push(Part::Text { text: text.clone() }),
            },
            ReasoningDelta { text } => match parts.last_mut() {
                Some(Part::Reasoning {
                    text: t,
                    signature: None,
                }) => t.push_str(text),
                _ => parts.push(Part::Reasoning {
                    text: text.clone(),
                    signature: None,
                }),
            },
            ReasoningSignature { signature } => match parts.last_mut() {
                Some(Part::Reasoning {
                    signature: s @ None,
                    ..
                }) => *s = Some(signature.clone()),
                _ => parts.push(Part::Reasoning {
                    text: String::new(),
                    signature: Some(signature.clone()),
                }),
            },
            ToolCallStart { id, name } => parts.push(Part::ToolCall {
                id: id.clone(),
                name: name.clone(),
                arguments: json!(""),
            }),
            ToolCallArgsDelta { id, delta } => {
                if let Some(Part::ToolCall { arguments, .. }) = parts
                    .iter_mut()
                    .rev()
                    .find(|p| matches!(p, Part::ToolCall { id: i, .. } if i == id))
                {
                    let cur = arguments.as_str().unwrap_or("").to_string() + delta;
                    *arguments = json!(cur);
                }
            }
            _ => {}
        }
    }
    for p in &mut parts {
        if let Part::ToolCall { arguments, .. } = p {
            *arguments =
                serde_json::from_str(arguments.as_str().unwrap_or("{}")).unwrap_or(json!({}));
        }
    }
    Message {
        role: Role::Assistant,
        parts,
        stats: None,
    }
}

fn request(messages: Vec<Message>) -> ModelRequest {
    ModelRequest {
        web_search: false, model: "m".into(),
        messages,
        ..Default::default()
    }
}

fn assistant_msg(body: &Value) -> &Value {
    body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "assistant")
        .unwrap()
}

// ─── DeepSeek: reasoning_content must be sent back (thinking + tools) ──────

#[test]
fn deepseek_reasoning_content_round_trip() {
    let evs = parse(&[
        delta(json!({"role": "assistant", "reasoning_content": "Need the "})),
        delta(json!({"reasoning_content": "weather."})),
        delta(
            json!({"tool_calls": [{"index": 0, "id": "call_0", "type": "function", "function": {"name": "get_weather", "arguments": ""}}]}),
        ),
        delta(
            json!({"tool_calls": [{"index": 0, "function": {"arguments": "{\"city\":\"Taipei\"}"}}]}),
        ),
        finish("tool_calls"),
    ]);
    let msg = assemble(&evs);
    let history = vec![Message::user_text("weather?"), msg];
    // From the model's v2 compatibility block.
    let mut req = request(history.clone());
    req.compat = Some(prism_engine::protocol::ModelCompat {
        reasoning_field: Some("reasoning_content".into()),
        max_tokens_field: None,
    });
    let body = openai_compat::build_request_body(&req, &CompatOptions::new());
    let a = assistant_msg(&body);
    assert_eq!(a["reasoning_content"], "Need the weather.");
    assert_eq!(
        a["tool_calls"][0]["function"]["arguments"],
        "{\"city\":\"Taipei\"}"
    );
    // From the preset quirk (no catalog data).
    let body = openai_compat::build_request_body(
        &request(history.clone()),
        &CompatOptions {
            reasoning_echo: Some("reasoning_content".into()),
            ..CompatOptions::new()
        },
    );
    assert_eq!(
        assistant_msg(&body)["reasoning_content"],
        "Need the weather."
    );
    // Other providers: never sent.
    let body = openai_compat::build_request_body(&request(history), &CompatOptions::new());
    assert!(assistant_msg(&body).get("reasoning_content").is_none());
}

// ─── Gemini 3 on the OpenAI-compatible endpoint: thought signatures ───────

#[test]
fn gemini_thought_signatures_on_tool_calls() {
    let evs = parse(&[
        delta(json!({"role": "assistant", "tool_calls": [
            {"index": 0, "id": "c1", "type": "function", "function": {"name": "a", "arguments": "{}"}, "extra_content": {"google": {"thought_signature": "SIG_A"}}},
            {"index": 1, "id": "c2", "type": "function", "function": {"name": "b", "arguments": "{}"}}
        ]})),
        finish("tool_calls"),
    ]);
    // The signature precedes its call.
    let sig_pos = evs
        .iter()
        .position(|e| matches!(e, ReasoningSignature { signature } if signature == "gemini:SIG_A"))
        .unwrap();
    let call_pos = evs
        .iter()
        .position(|e| matches!(e, ToolCallStart { id, .. } if id == "c1"))
        .unwrap();
    assert!(sig_pos < call_pos);
    let msg = assemble(&evs);
    let body = openai_compat::build_request_body(
        &request(vec![Message::user_text("go"), msg.clone()]),
        &CompatOptions::new(),
    );
    let calls = &assistant_msg(&body)["tool_calls"];
    assert_eq!(
        calls[0]["extra_content"]["google"]["thought_signature"],
        "SIG_A"
    );
    assert!(
        calls[1].get("extra_content").is_none(),
        "only the first parallel call carries it"
    );
    // Never leaks into an Anthropic request after switching provider.
    let ab = anthropic::build_request_body(
        &request(vec![Message::user_text("go"), msg]),
        "https://api.anthropic.com",
    );
    assert!(!ab.to_string().contains("SIG_A"));
}

#[test]
fn gemini_thought_signature_on_text_answer() {
    let evs = parse(&[
        delta(
            json!({"content": "Hi", "extra_content": {"google": {"thought_signature": "SIG_T"}}}),
        ),
        finish("stop"),
    ]);
    let msg = assemble(&evs);
    let body = openai_compat::build_request_body(
        &request(vec![Message::user_text("x"), msg]),
        &CompatOptions::new(),
    );
    assert_eq!(
        assistant_msg(&body)["extra_content"]["google"]["thought_signature"],
        "SIG_T"
    );
}

// ─── OpenRouter reasoning_details passthrough ─────────────────────────────

#[test]
fn openrouter_reasoning_details_merged_and_sent_back() {
    let evs = parse(&[
        delta(
            json!({"reasoning": "Think", "reasoning_details": [{"type": "reasoning.text", "text": "Think", "index": 0, "format": "anthropic-claude-v1"}]}),
        ),
        delta(
            json!({"reasoning": "ing.", "reasoning_details": [{"type": "reasoning.text", "text": "ing.", "index": 0, "signature": null}]}),
        ),
        delta(
            json!({"reasoning_details": [{"type": "reasoning.text", "index": 0, "signature": "SIGX"}]}),
        ),
        delta(
            json!({"reasoning_details": [{"type": "reasoning.encrypted", "data": "ENC", "index": 1}]}),
        ),
        delta(json!({"content": "Done."})),
        finish("stop"),
    ]);
    let reasoning: String = evs
        .iter()
        .filter_map(|e| {
            if let ReasoningDelta { text } = e {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect();
    assert_eq!(
        reasoning, "Thinking.",
        "reasoning text not doubled from details"
    );
    let msg = assemble(&evs);
    let body = openai_compat::build_request_body(
        &request(vec![Message::user_text("q"), msg]),
        &CompatOptions::new(),
    );
    let details = &assistant_msg(&body)["reasoning_details"];
    assert_eq!(
        details,
        &json!([
            {"type": "reasoning.text", "text": "Thinking.", "index": 0, "format": "anthropic-claude-v1", "signature": "SIGX"},
            {"type": "reasoning.encrypted", "data": "ENC", "index": 1}
        ])
    );
}

// ─── Reasoning field variants ─────────────────────────────────────────────

#[test]
fn reasoning_field_variants() {
    // vLLM / OpenRouter `reasoning`
    let evs = parse(&[
        delta(json!({"reasoning": "r1"})),
        delta(json!({"content": "a"})),
        finish("stop"),
    ]);
    assert_eq!(
        &evs[..2],
        &[
            ReasoningDelta { text: "r1".into() },
            TextDelta { text: "a".into() }
        ]
    );
    // DeepSeek / Qwen `reasoning_content`
    let evs = parse(&[
        delta(json!({"reasoning_content": "r2"})),
        delta(json!({"content": "b"})),
        finish("stop"),
    ]);
    assert_eq!(
        &evs[..2],
        &[
            ReasoningDelta { text: "r2".into() },
            TextDelta { text: "b".into() }
        ]
    );
    // vLLM sending both fields with the same text: once, not twice
    // ("II need need respond respond" in real conversations).
    let evs = parse(&[
        delta(json!({"reasoning_content": "I need", "reasoning": "I need"})),
        delta(json!({"reasoning_content": " to answer", "reasoning": " to answer"})),
        delta(json!({"content": "c"})),
        finish("stop"),
    ]);
    assert_eq!(
        &evs[..3],
        &[
            ReasoningDelta { text: "I need".into() },
            ReasoningDelta { text: " to answer".into() },
            TextDelta { text: "c".into() }
        ]
    );
    // `<think>` in content, split across chunks (local R1-style models)
    let evs = parse(&[
        delta(json!({"content": "<thi"})),
        delta(json!({"content": "nk>plan "})),
        delta(json!({"content": "it</th"})),
        delta(json!({"content": "ink>\n\nAnswer"})),
        finish("stop"),
    ]);
    let r: String = evs
        .iter()
        .filter_map(|e| {
            if let ReasoningDelta { text } = e {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect();
    let t: String = evs
        .iter()
        .filter_map(|e| {
            if let TextDelta { text } = e {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect();
    assert_eq!((r.as_str(), t.as_str()), ("plan it", "Answer"));
    // Text that merely mentions <think> later is untouched.
    let evs = parse(&[
        delta(json!({"content": "Use <think> tags"})),
        finish("stop"),
    ]);
    assert_eq!(
        evs[0],
        TextDelta {
            text: "Use <think> tags".into()
        }
    );
}

// ─── Tool-call assembly: index → id → position ────────────────────────────

fn calls(evs: &[StreamEvent]) -> Vec<(String, String, String)> {
    let m = assemble(evs);
    m.parts
        .iter()
        .filter_map(|p| match p {
            Part::ToolCall {
                id,
                name,
                arguments,
            } => Some((id.clone(), name.clone(), arguments.to_string())),
            _ => None,
        })
        .collect()
}

#[test]
fn tool_calls_by_id_without_index() {
    let evs = parse(&[
        delta(
            json!({"tool_calls": [{"id": "x", "function": {"name": "a", "arguments": "{\"k\":"}}]}),
        ),
        delta(json!({"tool_calls": [{"id": "y", "function": {"name": "b", "arguments": "{}"}}]})),
        delta(json!({"tool_calls": [{"id": "x", "function": {"arguments": "1}"}}]})),
        finish("tool_calls"),
    ]);
    assert_eq!(
        calls(&evs),
        vec![
            ("x".into(), "a".into(), "{\"k\":1}".into()),
            ("y".into(), "b".into(), "{}".into())
        ]
    );
}

#[test]
fn tool_calls_by_position_without_index_or_id() {
    let evs = parse(&[
        delta(
            json!({"tool_calls": [{"id": "p", "function": {"name": "a", "arguments": ""}}, {"id": "q", "function": {"name": "b", "arguments": ""}}]}),
        ),
        delta(
            json!({"tool_calls": [{"function": {"arguments": "{\"n\":1}"}}, {"function": {"arguments": "{\"n\":2}"}}]}),
        ),
        finish("tool_calls"),
    ]);
    assert_eq!(
        calls(&evs),
        vec![
            ("p".into(), "a".into(), "{\"n\":1}".into()),
            ("q".into(), "b".into(), "{\"n\":2}".into())
        ]
    );
}

#[test]
fn tool_calls_reusing_index_zero_and_object_arguments() {
    // Some servers send every call at index 0 with a new id; Ollama sends whole
    // calls with arguments as an object and finish_reason "stop".
    let evs = parse(&[
        delta(
            json!({"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "a", "arguments": {"x": 1}}}]}),
        ),
        delta(
            json!({"tool_calls": [{"index": 0, "id": "c2", "function": {"name": "b", "arguments": {"y": 2}}}]}),
        ),
        finish("stop"),
    ]);
    assert_eq!(
        calls(&evs),
        vec![
            ("c1".into(), "a".into(), "{\"x\":1}".into()),
            ("c2".into(), "b".into(), "{\"y\":2}".into())
        ]
    );
    assert_eq!(
        evs.last(),
        Some(&Done {
            stop_reason: StopReason::ToolUse
        })
    );
}

// ─── stream_options 400 → retry without it, remembered per provider ───────

#[tokio::test]
async fn stream_options_rejected_then_remembered() {
    let srv = serve(|r: &Req| {
        if r.path != "/v1/chat/completions" {
            return Resp::not_found();
        }
        if r.json().get("stream_options").is_some() {
            Resp::status(400, r#"{"error":{"message":"Unrecognized request argument supplied: stream_options","type":"invalid_request_error"}}"#)
        } else {
            Resp::Sse(sse_text("ok"))
        }
    })
    .await;
    let cfg = ProviderConfig {
        kind: ProviderKind::OpenaiCompat,
        base_url: format!("{}/v1", srv.base),
        ..Default::default()
    };
    let p = build_provider("azure-ish", &cfg, Some("k".into()));
    for _ in 0..2 {
        let mut s = p
            .stream(request(vec![Message::user_text("hi")]))
            .await
            .unwrap();
        let mut text = String::new();
        while let Some(e) = s.next().await {
            if let TextDelta { text: t } = e.unwrap() {
                text.push_str(&t);
            }
        }
        assert_eq!(text, "ok");
    }
    let with: Vec<bool> = srv
        .requests()
        .iter()
        .map(|r| r.json().get("stream_options").is_some())
        .collect();
    assert_eq!(
        with,
        vec![true, false, false],
        "retried once, then remembered"
    );
}

// ─── Reasoning params from models.dev v2 capabilities ─────────────────────

#[test]
fn reasoning_params_from_v2_capabilities() {
    let shard = json!({"id": "deepseek", "models": {
        "deepseek-flash": {"id": "deepseek-flash", "limit": {"context": 1048576, "output": 393216},
            "capabilities": {"tools": {"supported": true}, "reasoning": {"supported": true, "toggle": true, "effort": ["low", "high", "max"], "default": {"type": "effort", "value": "high"}}},
            "api": {"chat-completions": {"base_url": "https://api.deepseek.com", "compatibility": {"reasoning_field": "reasoning_content", "max_tokens_field": "max_tokens"}}}},
        "plain": {"id": "plain", "capabilities": {"reasoning": {"supported": false}}}
    }});
    let map = parse_v2_shard(&shard.to_string()).unwrap();
    let mut info = prism_engine::protocol::ModelInfo {
        id: "deepseek-flash".into(),
        ..Default::default()
    };
    map["deepseek-flash"].apply(&mut info);
    let caps = info.reasoning.clone().unwrap();
    assert_eq!(
        caps.levels,
        vec![Effort::Off, Effort::Low, Effort::High, Effort::Max]
    );
    assert_eq!(caps.default, Some(Effort::High));
    assert_eq!(
        info.compat.as_ref().unwrap().reasoning_field.as_deref(),
        Some("reasoning_content")
    );
    assert_eq!(info.context_window, Some(1048576));
    // The request uses the model's own levels: High is listed → sent.
    let mut req = request(vec![Message::user_text("x")]);
    req.reasoning = Some(caps);
    req.effort = Some(Effort::High);
    let b = openai_compat::build_request_body(&req, &CompatOptions::new());
    assert_eq!(b["reasoning_effort"], "high");
    // A model whose capabilities say "no reasoning" gets no parameter.
    let mut plain = prism_engine::protocol::ModelInfo::default();
    map["plain"].apply(&mut plain);
    req.reasoning = plain.reasoning;
    let b = openai_compat::build_request_body(&req, &CompatOptions::new());
    assert!(b.get("reasoning_effort").is_none());
}

/// Levels a server lists for a model itself (OpenRouter's `reasoning`).
#[test]
fn reasoning_levels_from_the_model_list() {
    let v = serde_json::json!({ "data": [
        { "id": "always", "reasoning": { "supported_efforts": ["max", "low", "high"], "mandatory": true, "default_effort": "high" } },
        { "id": "optional", "reasoning": { "supported_efforts": ["high", "medium"], "mandatory": false } },
        { "id": "untold", "reasoning": { "supported_efforts": null, "mandatory": false } },
        { "id": "plain" }
    ] });
    let m = openai_compat::parse_models("p", &v);
    let caps = m[0].reasoning.clone().unwrap();
    assert_eq!((caps.levels.as_slice(), caps.default), (&[Effort::Low, Effort::High, Effort::Max][..], Some(Effort::High)));
    assert_eq!(m[0].supports_reasoning, Some(true));
    assert_eq!(m[1].reasoning.as_ref().unwrap().levels, [Effort::Off, Effort::Medium, Effort::High]);
    assert!(m[2].reasoning.is_none() && m[3].reasoning.is_none() && m[3].supports_reasoning.is_none());
}

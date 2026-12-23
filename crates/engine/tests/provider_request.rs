//! Request-body conversion tests for every adapter.

use prism_engine::config::ReasoningParam;
use prism_engine::protocol::{Effort, Message, ModelRequest, Part, Role, ToolSpec};
use prism_engine::protocol::{ModelCompat, ReasoningCaps};
use prism_engine::provider::openai_compat::CompatOptions;
use prism_engine::provider::{anthropic, gemini, openai_compat, openai_responses};
use serde_json::json;

/// DashScope / Qwen preset quirks.
fn dashscope() -> CompatOptions {
    CompatOptions::new().with_param(ReasoningParam::EnableThinking)
}

fn levels(l: &[Effort]) -> Option<ReasoningCaps> {
    Some(ReasoningCaps {
        levels: l.to_vec(),
        ..Default::default()
    })
}

fn weather_tool() -> ToolSpec {
    ToolSpec {
        name: "get_weather".into(),
        description: "Get weather".into(),
        parameters: json!({
            "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object",
            "properties": {"city": {"type": "string"}, "unit": {"type": ["string", "null"], "enum": ["c", "f"]}},
            "required": ["city"],
            "additionalProperties": false
        }),
    }
}

/// user → assistant(reasoning + text + tool call) → tool result → user (text + image)
fn conversation() -> Vec<Message> {
    vec![
        Message::user_text("Weather in Taipei?"),
        Message {
            role: Role::Assistant,
            parts: vec![
                Part::Reasoning {
                    text: "need tool".into(),
                    signature: Some("SIG".into()),
                },
                Part::Reasoning {
                    text: "unsigned".into(),
                    signature: None,
                },
                Part::Text {
                    text: "Checking.".into(),
                },
                Part::ToolCall {
                    id: "call_1".into(),
                    name: "get_weather".into(),
                    arguments: json!({"city": "Taipei"}),
                },
            ],
            stats: None,
        },
        Message {
            role: Role::Tool,
            parts: vec![Part::ToolResult {
                call_id: "call_1".into(),
                content: "24C rain".into(),
                is_error: false,
            }],
            stats: None,
        },
        Message {
            role: Role::User,
            parts: vec![
                Part::Text {
                    text: "And this?".into(),
                },
                Part::Image {
                    mime: "image/png".into(),
                    data: "AAAA".into(),
                },
            ],
            stats: None,
        },
    ]
}

fn request(effort: Option<Effort>) -> ModelRequest {
    ModelRequest {
        web_search: false, model: "qwen4-max".into(),
        system: Some("Be terse.".into()),
        messages: conversation(),
        tools: vec![weather_tool()],
        effort,
        max_output_tokens: None,
        temperature: Some(0.2),
        reasoning: None,
        compat: None,
        sampling: Default::default(),
        continue_final: false,
        ..Default::default()
    }
}

// ---------------------------------------------------------------- OpenAI compat

#[test]
fn openai_compat_messages() {
    let body = openai_compat::build_request_body(&request(None), &dashscope());
    assert_eq!(
        body["messages"],
        json!([
            {"role": "system", "content": "Be terse."},
            {"role": "user", "content": "Weather in Taipei?"},
            {"role": "assistant", "content": "Checking.", "tool_calls": [
                {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": "{\"city\":\"Taipei\"}"}}
            ]},
            {"role": "tool", "tool_call_id": "call_1", "content": "24C rain"},
            {"role": "user", "content": [
                {"type": "text", "text": "And this?"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
            ]}
        ])
    );
    assert_eq!(body["stream"], json!(true));
    assert_eq!(body["stream_options"], json!({"include_usage": true}));
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["function"]["name"], "get_weather");
    assert!((body["temperature"].as_f64().unwrap() - 0.2).abs() < 1e-6);
    // effort None → no reasoning params
    assert!(body.get("enable_thinking").is_none());
}

#[test]
fn openai_compat_multiple_tool_results_and_tool_only_assistant() {
    let msgs = vec![
        Message {
            role: Role::Assistant,
            parts: vec![
                Part::ToolCall {
                    id: "a".into(),
                    name: "x".into(),
                    arguments: json!({"_raw": "{bad"}),
                },
                Part::ToolCall {
                    id: "b".into(),
                    name: "y".into(),
                    arguments: json!({}),
                },
            ],
            stats: None,
        },
        Message {
            role: Role::Tool,
            parts: vec![
                Part::ToolResult {
                    call_id: "a".into(),
                    content: "boom".into(),
                    is_error: true,
                },
                Part::ToolResult {
                    call_id: "b".into(),
                    content: "ok".into(),
                    is_error: false,
                },
            ],
            stats: None,
        },
    ];
    let m = openai_compat::convert_messages(None, &msgs, None);
    assert_eq!(m[0]["content"], serde_json::Value::Null);
    assert_eq!(m[0]["tool_calls"][0]["function"]["arguments"], "{bad");
    assert_eq!(m[0]["tool_calls"][1]["function"]["arguments"], "{}");
    assert_eq!(
        m[1],
        json!({"role": "tool", "tool_call_id": "a", "content": "Error: boom"})
    );
    assert_eq!(
        m[2],
        json!({"role": "tool", "tool_call_id": "b", "content": "ok"})
    );
    assert_eq!(m.len(), 3);
}

#[test]
fn openai_compat_effort_from_quirks_and_caps() {
    let mut r = request(Some(Effort::High));
    let b = openai_compat::build_request_body(&r, &dashscope());
    assert_eq!(b["enable_thinking"], json!(true));
    assert_eq!(b["thinking_budget"], json!(32768));

    r.effort = Some(Effort::Off);
    let b = openai_compat::build_request_body(&r, &dashscope());
    assert_eq!(b["enable_thinking"], json!(false));
    assert!(b.get("thinking_budget").is_none());

    // Default param: reasoning_effort only when the model's capabilities list the level.
    let openai = CompatOptions::new();
    r.effort = Some(Effort::Low);
    r.model = "o4-mini".into();
    r.max_output_tokens = Some(1000);
    r.reasoning = levels(&[Effort::Low, Effort::Medium, Effort::High]);
    r.compat = Some(ModelCompat {
        max_tokens_field: Some("max_completion_tokens".into()),
        ..Default::default()
    });
    let b = openai_compat::build_request_body(&r, &openai);
    assert_eq!(b["reasoning_effort"], "low");
    assert_eq!(b["max_completion_tokens"], 1000);
    assert!(b.get("max_tokens").is_none());

    // No capabilities known: nothing is guessed from the model name or host.
    r.model = "gpt-5".into();
    r.reasoning = None;
    let b = openai_compat::build_request_body(&r, &openai);
    assert!(b.get("reasoning_effort").is_none());

    // Known non-reasoning model.
    r.model = "gpt-4o".into();
    r.reasoning = Some(ReasoningCaps::default());
    let b = openai_compat::build_request_body(&r, &openai);
    assert!(b.get("reasoning_effort").is_none());

    // Preset quirk for max tokens when the model says nothing.
    r.compat = None;
    let b = openai_compat::build_request_body(
        &r,
        &CompatOptions {
            max_tokens_field: Some("max_completion_tokens".into()),
            ..CompatOptions::new()
        },
    );
    assert_eq!(b["max_completion_tokens"], 1000);

    // OpenRouter: reasoning object.
    r.model = "anthropic/claude-sonnet-4".into();
    r.effort = Some(Effort::Medium);
    r.reasoning = levels(&[Effort::Low, Effort::Medium, Effort::High]);
    let b = openai_compat::build_request_body(
        &r,
        &CompatOptions::new().with_param(ReasoningParam::ReasoningObject),
    );
    assert_eq!(b["reasoning"], json!({"effort": "medium"}));
    assert_eq!(b["max_tokens"], 1000);
    r.effort = Some(Effort::Off);
    let b = openai_compat::build_request_body(
        &r,
        &CompatOptions::new().with_param(ReasoningParam::ReasoningObject),
    );
    assert_eq!(b["reasoning"], json!({"enabled": false}));

    // DeepSeek / GLM: thinking.type.
    r.effort = Some(Effort::High);
    let b = openai_compat::build_request_body(
        &r,
        &CompatOptions::new().with_param(ReasoningParam::ThinkingType),
    );
    assert_eq!(b["thinking"], json!({"type": "enabled"}));

    // Self-hosted gpt-oss (vLLM): levels from server metadata → reasoning_effort.
    r.model = "openai/gpt-oss-120b".into();
    r.effort = Some(Effort::Medium);
    let b = openai_compat::build_request_body(&r, &openai);
    assert_eq!(b["reasoning_effort"], "medium");

    // Ollama model without levels: nothing.
    r.model = "qwen3:8b".into();
    r.reasoning = Some(ReasoningCaps {
        levels: vec![Effort::Off, Effort::Medium],
        ..Default::default()
    });
    r.effort = Some(Effort::High);
    let b = openai_compat::build_request_body(&r, &openai);
    assert!(
        b.get("reasoning_effort").is_none()
            && b.get("reasoning").is_none()
            && b.get("enable_thinking").is_none()
    );

    // `none` quirk.
    let b = openai_compat::build_request_body(
        &r,
        &CompatOptions::new().with_param(ReasoningParam::None),
    );
    assert!(b.get("reasoning_effort").is_none());
}

// ---------------------------------------------------------------- Anthropic

#[test]
fn anthropic_messages() {
    let body = anthropic::build_request_body(&request(None), "https://x.example/apps/anthropic");
    assert_eq!(body["system"], "Be terse.");
    assert_eq!(
        body["messages"],
        json!([
            {"role": "user", "content": [{"type": "text", "text": "Weather in Taipei?"}]},
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "need tool", "signature": "SIG"},
                {"type": "text", "text": "Checking."},
                {"type": "tool_use", "id": "call_1", "name": "get_weather", "input": {"city": "Taipei"}}
            ]},
            // tool result + following user message merged into one user turn
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "call_1", "content": [{"type": "text", "text": "24C rain"}]},
                {"type": "text", "text": "And this?"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}}
            ]}
        ])
    );
    assert_eq!(
        body["tools"][0]["input_schema"]["required"],
        json!(["city"])
    );
    assert_eq!(body["max_tokens"], json!(anthropic::DEFAULT_MAX_TOKENS));
    assert!(body.get("thinking").is_none());
    assert!((body["temperature"].as_f64().unwrap() - 0.2).abs() < 1e-6);
}

#[test]
fn anthropic_effort_and_max_tokens() {
    let mut r = request(Some(Effort::High));
    r.max_output_tokens = Some(4000);
    let b = anthropic::build_request_body(&r, "https://api.anthropic.com");
    assert_eq!(
        b["thinking"],
        json!({"type": "enabled", "budget_tokens": 16384})
    );
    assert!(b["max_tokens"].as_u64().unwrap() > 16384);
    assert!(
        b.get("temperature").is_none(),
        "temperature must be dropped with thinking"
    );
    // anthropic.com gets prompt-cache breakpoints
    assert_eq!(
        b["system"][0]["cache_control"],
        json!({"type": "ephemeral"})
    );
    let last_msg = b["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(
        last_msg["content"].as_array().unwrap().last().unwrap()["cache_control"],
        json!({"type": "ephemeral"})
    );

    r.effort = Some(Effort::Off);
    let b = anthropic::build_request_body(&r, "https://x.example/apps/anthropic");
    assert_eq!(b["thinking"], json!({"type": "disabled"}));
    assert_eq!(b["max_tokens"], 4000);
}

#[test]
fn anthropic_redacted_thinking_roundtrip_and_same_role_merge() {
    let msgs = vec![
        Message::user_text("a"),
        Message::user_text("b"),
        Message {
            role: Role::Assistant,
            parts: vec![
                Part::Reasoning {
                    text: String::new(),
                    signature: Some("redacted:XYZ".into()),
                },
                Part::Text { text: "hi".into() },
            ],
            stats: None,
        },
        Message::system_text("extra rule"),
    ];
    let (m, sys) = anthropic::convert_messages(&msgs);
    assert_eq!(sys, vec!["extra rule".to_string()]);
    assert_eq!(m.len(), 2);
    assert_eq!(m[0]["content"].as_array().unwrap().len(), 2);
    assert_eq!(
        m[1]["content"][0],
        json!({"type": "redacted_thinking", "data": "XYZ"})
    );
}

// ---------------------------------------------------------------- Gemini

#[test]
fn gemini_contents_and_schema() {
    let mut msgs = conversation();
    // Attach a Gemini thought signature to the assistant turn.
    msgs[1].parts[0] = Part::Reasoning {
        text: "need tool".into(),
        signature: Some("gemini:TSIG".into()),
    };
    let r = ModelRequest {
        web_search: false, model: "gemini-2.5-flash".into(),
        messages: msgs,
        effort: Some(Effort::Off),
        ..request(None)
    };
    let b = gemini::build_request_body(&r);
    assert_eq!(
        b["systemInstruction"],
        json!({"parts": [{"text": "Be terse."}]})
    );
    assert_eq!(
        b["contents"],
        json!([
            {"role": "user", "parts": [{"text": "Weather in Taipei?"}]},
            {"role": "model", "parts": [
                {"text": "Checking."},
                {"functionCall": {"name": "get_weather", "args": {"city": "Taipei"}}, "thoughtSignature": "TSIG"}
            ]},
            {"role": "user", "parts": [
                {"functionResponse": {"name": "get_weather", "response": {"content": "24C rain"}}},
                {"text": "And this?"},
                {"inlineData": {"mimeType": "image/png", "data": "AAAA"}}
            ]}
        ])
    );
    let params = &b["tools"][0]["functionDeclarations"][0]["parameters"];
    assert!(params.get("$schema").is_none() && params.get("additionalProperties").is_none());
    assert_eq!(
        params["properties"]["unit"],
        json!({"type": "string", "nullable": true, "enum": ["c", "f"]})
    );
    assert_eq!(
        b["generationConfig"]["thinkingConfig"],
        json!({"includeThoughts": false, "thinkingBudget": 0})
    );
}

// ---------------------------------------------------------------- Responses

#[test]
fn responses_input_items() {
    let mut msgs = conversation();
    msgs[1].parts[0] = Part::Reasoning {
        text: "need tool".into(),
        signature: Some(r#"{"encrypted_content":"ENC","id":"rs_1"}"#.into()),
    };
    let r = ModelRequest {
        web_search: false, model: "gpt-5".into(),
        messages: msgs,
        effort: Some(Effort::High),
        ..request(None)
    };
    let b = openai_responses::build_request_body(&r);
    assert_eq!(b["instructions"], "Be terse.");
    assert_eq!(b["store"], json!(false));
    assert_eq!(b["reasoning"], json!({"summary": "auto", "effort": "high"}));
    assert_eq!(b["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(
        b["input"],
        json!([
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Weather in Taipei?"}]},
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "need tool"}], "encrypted_content": "ENC"},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Checking."}]},
            {"type": "function_call", "call_id": "call_1", "name": "get_weather", "arguments": "{\"city\":\"Taipei\"}"},
            {"type": "function_call_output", "call_id": "call_1", "output": "24C rain"},
            {"type": "message", "role": "user", "content": [
                {"type": "input_text", "text": "And this?"},
                {"type": "input_image", "image_url": "data:image/png;base64,AAAA"}
            ]}
        ])
    );
    assert_eq!(b["tools"][0]["name"], "get_weather");

    let r2 = ModelRequest {
        web_search: false, model: "gpt-4.1".into(),
        ..r
    };
    let b2 = openai_responses::build_request_body(&r2);
    assert!(b2.get("reasoning").is_none() && b2.get("include").is_none());
}

#[test]
fn anthropic_thinking_style_by_model() {
    use anthropic::{thinking_style, ThinkingStyle::*};
    let ad = |can_disable, display| Adaptive {
        can_disable,
        display,
    };
    assert_eq!(thinking_style("claude-opus-5-5"), ad(false, true));
    assert_eq!(thinking_style("claude-sonnet-5-5"), ad(false, true));
    assert_eq!(thinking_style("claude-haiku-5-5"), ad(true, true));
    assert_eq!(thinking_style("claude-opus-5"), ad(true, true));
    assert_eq!(thinking_style("claude-sonnet-5"), ad(true, true));
    assert_eq!(thinking_style("claude-opus-4-8"), ad(true, true));
    assert_eq!(thinking_style("claude-opus-4-6"), ad(true, false));
    assert_eq!(thinking_style("claude-sonnet-4-6"), ad(true, false));
    assert_eq!(thinking_style("claude-fable-5-2"), ad(false, true));
    assert_eq!(thinking_style("claude-mythos-5-1"), ad(false, true));
    assert_eq!(thinking_style("anthropic.claude-opus-5-5"), ad(false, true));
    assert_eq!(
        thinking_style("anthropic/claude-sonnet-4.6"),
        ad(true, false)
    );
    // older Claude and third-party models keep budget_tokens
    assert_eq!(thinking_style("claude-haiku-4-5"), Budget);
    assert_eq!(thinking_style("claude-sonnet-4-5-20250929"), Budget);
    assert_eq!(thinking_style("claude-opus-4-1-20250805"), Budget);
    assert_eq!(thinking_style("claude-3-7-sonnet-20250219"), Budget);
    assert_eq!(thinking_style("qwen4-max"), Budget);
    assert_eq!(thinking_style("deepseek-v4-pro"), Budget);
}

#[test]
fn anthropic_adaptive_body() {
    let mut r = request(Some(Effort::High));
    r.model = "claude-opus-5-5".into();
    r.temperature = Some(0.2);
    let b = anthropic::build_request_body(&r, "https://api.anthropic.com");
    assert_eq!(
        b["thinking"],
        json!({"type": "adaptive", "display": "summarized"})
    );
    assert_eq!(b["output_config"], json!({"effort": "high"}));
    assert!(
        b.get("temperature").is_none(),
        "sampling params are rejected on these models"
    );
    assert!(b["max_tokens"].as_u64().unwrap() >= 16_000);
    assert!(!b.to_string().contains("budget_tokens"));

    // Off on a model whose thinking can't be disabled → low effort, no thinking field
    r.effort = Some(Effort::Off);
    let b = anthropic::build_request_body(&r, "https://api.anthropic.com");
    assert!(b.get("thinking").is_none());
    assert_eq!(b["output_config"], json!({"effort": "low"}));

    // Off where disabling is allowed
    r.model = "claude-opus-4-8".into();
    let b = anthropic::build_request_body(&r, "https://api.anthropic.com");
    assert_eq!(b["thinking"], json!({"type": "disabled"}));

    // 4.6 gets adaptive without the display field
    r.model = "claude-sonnet-4-6".into();
    r.effort = Some(Effort::Medium);
    let b = anthropic::build_request_body(&r, "https://api.anthropic.com");
    assert_eq!(b["thinking"], json!({"type": "adaptive"}));
    assert_eq!(b["output_config"], json!({"effort": "medium"}));
}

#[test]
fn anthropic_style_switch_from_error() {
    use anthropic::{style_from_error, ThinkingStyle::*};
    let err = r#"{"type":"error","error":{"type":"invalid_request_error","message":"\"thinking.type.enabled\" is not supported for this model. Use \"thinking.type.adaptive\" and \"output_config.effort\" to control thinking behavior."}}"#;
    assert!(matches!(
        style_from_error(err, Budget),
        Some(Adaptive { .. })
    ));
    let back = r#"{"error":{"message":"thinking.type: Input tag 'adaptive' found using 'type' does not match any of the expected tags: 'enabled', 'disabled'"}}"#;
    assert_eq!(
        style_from_error(
            back,
            Adaptive {
                can_disable: true,
                display: true
            }
        ),
        Some(Budget)
    );
    assert_eq!(
        style_from_error(r#"{"error":{"message":"max_tokens too large"}}"#, Budget),
        None
    );
}

#[test]
fn effort_nearest_level() {
    use Effort::*;
    let glm = [Off, High, Max];
    assert_eq!(
        Medium.nearest(&glm),
        Some(High),
        "no level below except Off → weakest above"
    );
    assert_eq!(XHigh.nearest(&glm), Some(High));
    assert_eq!(Off.nearest(&glm), Some(Off));
    let opus55 = [Low, Medium, High, XHigh, Max];
    assert_eq!(
        Off.nearest(&opus55),
        Some(Low),
        "can't switch off → weakest level"
    );
    assert_eq!(Minimal.nearest(&opus55), Some(Low));
    let gpt5 = [Minimal, Low, Medium, High];
    assert_eq!(Max.nearest(&gpt5), Some(High));
    assert_eq!(Medium.nearest(&[]), None);
    // wire names and serde
    assert_eq!(serde_json::to_string(&XHigh).unwrap(), "\"xhigh\"");
    assert_eq!(serde_json::from_str::<Effort>("\"off\"").unwrap(), Off);
    assert_eq!(serde_json::from_str::<Effort>("\"none\"").unwrap(), Off);
    assert_eq!(Effort::from_api_str("xhigh"), Some(XHigh));
}

#[test]
fn dashscope_effort_shapes() {
    let graded = ReasoningCaps {
        levels: vec![Effort::Off, Effort::Low, Effort::High, Effort::XHigh],
        budget: true,
        budget_max: Some(262_144),
        ..Default::default()
    };
    // chat/completions on DashScope: graded levels → reasoning_effort
    let mut r = request(Some(Effort::XHigh));
    r.reasoning = Some(graded.clone());
    let b = openai_compat::build_request_body(&r, &dashscope());
    assert_eq!(b["enable_thinking"], json!(true));
    assert_eq!(b["reasoning_effort"], json!("xhigh"));
    assert!(b.get("thinking_budget").is_none());
    // no catalog levels → thinking_budget as before
    r.reasoning = None;
    r.effort = Some(Effort::High);
    let b = openai_compat::build_request_body(&r, &dashscope());
    assert_eq!(b["thinking_budget"], json!(32768));
    // Off
    r.effort = Some(Effort::Off);
    let b = openai_compat::build_request_body(&r, &dashscope());
    assert_eq!(b["enable_thinking"], json!(false));
    assert!(b.get("reasoning_effort").is_none());
    // Responses API (DashScope /responses): reasoning.effort for non-OpenAI models with catalog levels
    let mut r = request(Some(Effort::Max));
    r.reasoning = Some(ReasoningCaps {
        levels: vec![Effort::Low, Effort::Medium, Effort::Max],
        ..Default::default()
    });
    let b = openai_responses::build_request_body(&r);
    assert_eq!(b["reasoning"], json!({"effort": "max"}));
    r.reasoning = None;
    let b = openai_responses::build_request_body(&r);
    assert!(
        b.get("reasoning").is_none(),
        "unknown non-OpenAI model: no reasoning param"
    );
}

/// A message that is only an image (the composer sends attachments without
/// text): every adapter sends the image and no empty text part.
#[test]
fn image_only_user_message_all_adapters() {
    let msg = Message {
        role: Role::User,
        parts: vec![
            Part::Text {
                text: String::new(),
            },
            Part::Image {
                mime: "image/webp".into(),
                data: "UklG".into(),
            },
        ],
        stats: None,
    };
    let r = ModelRequest {
        messages: vec![msg],
        tools: vec![],
        ..request(None)
    };
    let b = openai_compat::build_request_body(&r, &dashscope());
    assert_eq!(
        b["messages"][1],
        json!({"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/webp;base64,UklG"}}]})
    );
    let b = anthropic::build_request_body(&r, "https://api.anthropic.com");
    let blocks = b["messages"][0]["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "image");
    assert_eq!(
        blocks[0]["source"],
        json!({"type": "base64", "media_type": "image/webp", "data": "UklG"})
    );
    let b = gemini::build_request_body(&ModelRequest {
        web_search: false, model: "gemini-2.5-flash".into(),
        ..r.clone()
    });
    assert_eq!(
        b["contents"][0]["parts"],
        json!([{"inlineData": {"mimeType": "image/webp", "data": "UklG"}}])
    );
    let b = openai_responses::build_request_body(&ModelRequest {
        web_search: false, model: "gpt-5".into(),
        ..r
    });
    assert_eq!(
        b["input"][0]["content"],
        json!([{"type": "input_image", "image_url": "data:image/webp;base64,UklG"}])
    );
}

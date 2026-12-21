//! The ChatGPT-plan route of the Responses adapter (Sign in with ChatGPT).

use prism_engine::protocol::{ErrorCode, Message, ModelRequest, Part, Role, ToolSpec};
use prism_engine::provider::openai_responses::{classify_plan_error, parse_plan_models, plan_request_body};
use prism_engine::provider::ProviderError;
use serde_json::json;

fn req() -> ModelRequest {
    ModelRequest {
        model: "gpt-6.2-sol".into(),
        system: Some("Be brief.".into()),
        messages: vec![
            Message::user_text("list files"),
            Message { role: Role::Assistant, parts: vec![Part::ToolCall { id: "c1".into(), name: "list_dir".into(), arguments: json!({"path": "."}) }], stats: None },
            Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: "c1".into(), content: "a.rs".into(), is_error: false }], stats: None },
        ],
        tools: vec![ToolSpec { name: "list_dir".into(), description: "d".into(), parameters: json!({"type": "object"}) }],
        temperature: Some(0.2),
        max_output_tokens: Some(1000),
        web_search: true,
        ..Default::default()
    }
}

#[test]
fn plan_body_follows_the_preview_rules() {
    let b = plan_request_body(&req());
    assert_eq!(b["store"], false);
    assert_eq!(b["stream"], true);
    assert_eq!(b["instructions"], "Be brief.");
    for k in ["temperature", "max_output_tokens", "previous_response_id", "metadata", "user"] {
        assert!(b.get(k).is_none(), "{k} must be omitted");
    }
    let input = b["input"].as_array().unwrap();
    assert!(!input.iter().any(|i| i["role"] == "system"), "no system-role items");
    let call = input.iter().find(|i| i["type"] == "function_call").unwrap();
    assert_eq!(call["namespace"], "prism");
    assert_eq!(call["name"], "list_dir");
    let tools = b["tools"].as_array().unwrap();
    assert_eq!(tools[0]["type"], "namespace");
    assert_eq!(tools[0]["name"], "prism");
    assert!(tools[0]["description"].as_str().unwrap().len() > 10);
    assert_eq!(tools[0]["tools"][0]["name"], "list_dir");
    assert_eq!(tools[1], json!({"type": "web_search"}), "hosted tools stay top-level");
}

#[test]
fn plan_models_keep_listed_entries_in_order() {
    let v = json!({"models": [
        {"slug": "gpt-6.2-sol", "display_name": "GPT-6.2 Sol", "visibility": "list"},
        {"slug": "internal-x", "display_name": "X", "visibility": "hide"},
        {"slug": "gpt-6.1-mini", "display_name": "GPT-6.1 mini", "visibility": "list"}
    ]});
    let m = parse_plan_models("chatgpt", &v);
    assert_eq!(m.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), ["gpt-6.2-sol", "gpt-6.1-mini"]);
    assert_eq!(m[0].name.as_deref(), Some("GPT-6.2 Sol"));
    assert_eq!(m[0].provider_id.as_deref(), Some("chatgpt"));
}

#[test]
fn plan_errors_get_plain_codes_and_are_not_retried() {
    let limit = classify_plan_error(ProviderError::RateLimited {
        retry_after_secs: Some(5),
        body: r#"{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"limit"}}"#.into(),
    });
    assert_eq!(limit.info().code, ErrorCode::PlanUsageLimit);
    assert!(!limit.is_retryable(), "no silent retries against a usage limit");
    let not_eligible = classify_plan_error(ProviderError::Http { status: 403, body: r#"{"error":{"code":"subscription_sharing_user_not_eligible"}}"#.into() });
    assert_eq!(not_eligible.info().code, ErrorCode::PlanUnavailable);
    let signed_out = classify_plan_error(ProviderError::Auth { status: 401, body: r#"{"detail":"invalid"}"#.into() });
    assert_eq!(signed_out.info().code, ErrorCode::SignInRequired);
    let temp = classify_plan_error(ProviderError::Http { status: 503, body: r#"{"error":{"code":"subscription_sharing_usage_unavailable"}}"#.into() });
    assert!(temp.is_retryable());
    let other = classify_plan_error(ProviderError::Http { status: 400, body: "bad".into() });
    assert_eq!(other.info().code, ErrorCode::BadRequest);
}

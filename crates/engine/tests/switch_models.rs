//! A conversation that several services answered, sent on to each of them: the
//! tool call ids and the signatures must be ones the next service takes.

use prism_config::{ProviderConfig, ProviderKind};
use prism_engine::provider::{anthropic, gemini, openai_compat, openai_responses};
use prism_protocol::{Message, ModelRequest, Part, Role};
use serde_json::{json, Value};

const CLAUDE: &str = "https://api.anthropic.com";

fn assistant(parts: Vec<Part>) -> Message {
    Message { role: Role::Assistant, parts, ..Message::user_text("") }
}

fn call(id: &str) -> Part {
    Part::ToolCall { id: id.into(), name: "read_file".into(), arguments: json!({"path": "a"}) }
}

fn thought(sig: &str) -> Part {
    Part::Reasoning { text: "hm".into(), signature: Some(sig.into()) }
}

/// The ids of each service, as they come. vLLM's are 46 characters long;
/// Kimi counts per conversation, but a second server starts at 0 again.
fn history() -> Vec<Message> {
    let turns: [(&str, Vec<&str>); 7] = [
        ("", vec!["functions.read_file:0", "functions.read_file:1"]),
        (r#"{"encrypted_content":"gAAAA","id":"rs_1"}"#, vec!["call_AbCdEf0123456789AbCdEf01"]),
        ("gemini:c2ln", vec!["gemini-5f0c2f9f1b7c"]),
        ("", vec!["chatcmpl-tool-0123456789abcdef0123456789abcdef"]),
        ("", vec!["D681PevKs"]),
        ("", vec!["functions.read_file:0"]),
        ("", vec!["toolu_01A09q90qw90lq917835lq9"]),
    ];
    let mut m = vec![];
    for (sig, ids) in turns {
        m.push(Message::user_text("next"));
        let mut parts = if sig.is_empty() { vec![] } else { vec![thought(sig)] };
        parts.extend(ids.iter().map(|i| call(i)));
        m.push(assistant(parts));
        for i in ids {
            m.push(Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: i.into(), content: "text".into(), is_error: false }], ..Message::user_text("") });
        }
    }
    m
}

fn req(model: &str) -> ModelRequest {
    ModelRequest { model: model.into(), messages: history(), ..Default::default() }
}

fn compat(base: &str, preset: Option<&str>, model: &str) -> Value {
    let cfg = ProviderConfig { kind: ProviderKind::OpenaiCompat, base_url: base.into(), preset: preset.map(Into::into), ..Default::default() };
    openai_compat::build_request_body(&req(model), &openai_compat::CompatOptions::from_config(&cfg))
}

/// Values of `key` in objects where `at` holds, in order.
fn pick(v: &Value, at: &dyn Fn(&Value) -> bool, key: &str, out: &mut Vec<String>) {
    match v {
        Value::Array(a) => a.iter().for_each(|v| pick(v, at, key, out)),
        Value::Object(o) => {
            if at(v) {
                out.push(v[key].as_str().unwrap().to_string());
            }
            o.values().for_each(|v| pick(v, at, key, out));
        }
        _ => {}
    }
}

fn ids(v: &Value, call: (&str, &str, &str), result: (&str, &str, &str)) -> Vec<String> {
    let find = |(field, is, key): (&str, &str, &str)| {
        let mut out = vec![];
        pick(v, &|o| o[field] == is, key, &mut out);
        out
    };
    let (calls, results) = (find(call), find(result));
    assert_eq!(calls, results, "each result names its call");
    assert_eq!(calls.len(), 8);
    assert_eq!(calls.iter().collect::<std::collections::HashSet<_>>().len(), 8, "used once: {calls:?}");
    calls
}

fn plain(id: &str) -> bool {
    id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[test]
fn claude_and_responses_take_every_id() {
    let b = anthropic::build_request_body(&req("claude-opus-5-6"), CLAUDE);
    let a = ids(&b, ("type", "tool_use", "id"), ("type", "tool_result", "tool_use_id"));
    assert!(a.iter().all(|i| plain(i)), "{a:?}");
    assert_eq!((a[2].as_str(), a[7].as_str()), ("call_AbCdEf0123456789AbCdEf01", "toolu_01A09q90qw90lq917835lq9"), "good ids stay");
    assert!(!b.to_string().contains("\"thinking\":\"hm\""), "nobody else's reasoning is sent as Claude's");
    // The cached part of the prompt depends on it.
    assert_eq!(b, anthropic::build_request_body(&req("claude-opus-5-6"), CLAUDE));

    let b = openai_responses::build_request_body(&req("gpt-6.3-astra"));
    let r = ids(&b, ("type", "function_call", "call_id"), ("type", "function_call_output", "call_id"));
    assert!(r.iter().all(|i| plain(i) && i.len() <= 64), "{r:?}");
}

#[test]
fn chat_completions_follow_the_service() {
    let of = |b: &Value| ids(b, ("type", "function", "id"), ("role", "tool", "tool_call_id"));
    for b in [compat("https://api.openai.com/v1", None, "gpt-4.1"), compat("https://openrouter.ai/api/v1", None, "openai/gpt-6.3-astra")] {
        assert!(of(&b).iter().all(|i| plain(i) && i.len() <= 40));
    }
    for b in [compat("https://api.mistral.ai/v1", Some("mistral"), "mistral-large"), compat("https://openrouter.ai/api/v1", None, "mistralai/mistral-large")] {
        let m = of(&b);
        assert!(m.iter().all(|i| i.len() == 9 && i.bytes().all(|b| b.is_ascii_alphanumeric())), "{m:?}");
        assert_eq!(m[5], "D681PevKs", "its own stays");
    }
    assert!(of(&compat("https://openrouter.ai/api/v1", None, "anthropic/claude-opus-5.6")).iter().all(|i| plain(i)));
    // Services with no known rule get the ids as they came (Kimi reads its own).
    let b = compat("https://api.moonshot.ai/v1", None, "kimi-k3");
    assert_eq!(b["messages"][1]["tool_calls"][0]["id"], "functions.read_file:0");
}

#[test]
fn what_claude_wrote_goes_back_as_it_was() {
    let native = json!([{"type": "tool_use", "id": "srv.odd:1", "name": "read_file", "input": {}}]);
    let m = vec![
        Message::user_text("go"),
        assistant(vec![call("srv.odd:1"), Part::Native { provider: "anthropic".into(), origin: "claude.example".into(), content: native }]),
        Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: "srv.odd:1".into(), content: "x".into(), is_error: false }], ..Message::user_text("") },
    ];
    let b = anthropic::build_request_body(&ModelRequest { model: "m".into(), messages: m, ..Default::default() }, "https://claude.example");
    assert_eq!((&b["messages"][1]["content"][0]["id"], &b["messages"][2]["content"][0]["tool_use_id"]), (&json!("srv.odd:1"), &json!("srv.odd:1")));
}

#[test]
fn gemini_3_goes_on_in_the_middle_of_a_turn() {
    let signed = |model: &str| {
        let b = gemini::build_request_body(&req(model));
        let mut out = vec![];
        pick(&b, &|o| o.get("thoughtSignature").is_some(), "thoughtSignature", &mut out);
        out
    };
    // Its own signature stays; only the step of the current turn needs one.
    assert_eq!(signed("gemini-3.8-flash"), ["c2ln", "skip_thought_signature_validator"]);
    assert_eq!(signed("gemini-2.5-pro"), ["c2ln"]);
}

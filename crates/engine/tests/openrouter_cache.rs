//! Prompt caching through OpenRouter: which requests carry marks, where they
//! are, and that a conversation stays with one upstream provider.

mod fake_http;

use fake_http::{serve, Resp, Server};
use futures::StreamExt;
use prism_config::{ProviderConfig, ProviderKind};
use prism_engine::provider::openai_compat::{build_request_body, CompatOptions, OpenAiCompatProvider};
use prism_engine::provider::Provider;
use prism_protocol::{Message, ModelRequest, Part, Role, StreamEvent, Usage};
use serde_json::{json, Value};

const DONE: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":2,\"prompt_tokens_details\":{\"cached_tokens\":800,\"cache_write_tokens\":150}}}\n\ndata: [DONE]\n\n";

fn cfg(base: &str, preset: Option<&str>) -> ProviderConfig {
    ProviderConfig { kind: ProviderKind::OpenaiCompat, base_url: base.into(), preset: preset.map(Into::into), ..Default::default() }
}

fn opts() -> CompatOptions {
    CompatOptions::from_config(&cfg("https://openrouter.ai/api/v1", None))
}

fn call(id: &str) -> Part {
    Part::ToolCall { id: id.into(), name: "read_file".into(), arguments: json!({"path": id}) }
}

fn result(id: &str, content: &str) -> Message {
    Message { role: Role::Tool, parts: vec![Part::ToolResult { call_id: id.into(), content: content.into(), is_error: false }], ..Message::user_text("") }
}

fn assistant(parts: Vec<Part>) -> Message {
    Message { role: Role::Assistant, parts, ..Message::user_text("") }
}

fn req(model: &str, messages: Vec<Message>) -> ModelRequest {
    ModelRequest { model: model.into(), system: Some("rules".into()), messages, conversation: Some("c-1".into()), ..Default::default() }
}

/// Indexes of the messages that carry a mark.
fn marked(body: &Value) -> Vec<usize> {
    let has = |m: &Value| m["content"].as_array().is_some_and(|c| c.iter().any(|b| b.get("cache_control").is_some()));
    body["messages"].as_array().unwrap().iter().enumerate().filter(|(_, m)| has(m)).map(|(i, _)| i).collect()
}

/// A body without its marks: what the cache compares.
fn unmarked(body: &Value) -> Vec<Value> {
    let mut m = body["messages"].as_array().unwrap().clone();
    for b in m.iter_mut().filter_map(|m| m["content"].as_array_mut()).flatten() {
        b.as_object_mut().unwrap().remove("cache_control");
    }
    m
}

fn steps() -> Vec<Vec<Message>> {
    let mut m = vec![Message::user_text("fix it")];
    let mut out = vec![m.clone()];
    // 25 calls at once: more than the 20 blocks a cache is searched back.
    let ids: Vec<String> = (0..25).map(|i| format!("a{i}")).collect();
    m.push(assistant(ids.iter().map(|i| call(i)).collect()));
    m.extend(ids.iter().map(|i| result(i, "text")));
    out.push(m.clone());
    m.push(assistant(vec![Part::Text { text: "one more".into() }, call("b")]));
    m.push(result("b", "text"));
    out.push(m.clone());
    m.push(assistant(vec![Part::Text { text: "done".into() }]));
    m.push(Message::user_text("thanks"));
    out.push(m);
    out
}

#[test]
fn claude_is_marked_where_the_last_request_ended() {
    let mut before: Option<(Vec<Value>, usize)> = None;
    for messages in steps() {
        let b = build_request_body(&req("anthropic/claude-opus-5.6", messages), &opts());
        let at = marked(&b);
        let end = b["messages"].as_array().unwrap().len() - 1;
        assert_eq!((at.first(), at.last()), (Some(&0), Some(&end)), "system prompt and the end");
        assert!(at.len() <= 4);
        assert_eq!(b["session_id"], "c-1");
        let now = unmarked(&b);
        if let Some((old, old_end)) = before {
            assert!(at.contains(&old_end), "marked where the last request wrote: {at:?} / {old_end}");
            assert_eq!(now[..old.len()], old[..], "the earlier part is sent the same");
        }
        before = Some((now, end));
    }
}

#[test]
fn qwen_follows_its_price_and_others_are_left_alone() {
    let m = || steps().remove(2);
    let paid = ModelRequest { paid_cache_writes: true, ..req("qwen/qwen4-max", m()) };
    assert_eq!(marked(&build_request_body(&paid, &opts())).len(), 3);
    assert!(marked(&build_request_body(&req("qwen/qwen3-coder", m()), &opts())).is_empty());
    // They cache on their own; the conversation is still named.
    for model in ["openai/gpt-6.3-astra", "google/gemini-3.8-flash", "deepseek/deepseek-v3.2"] {
        let b = build_request_body(&ModelRequest { paid_cache_writes: true, ..req(model, m()) }, &opts());
        assert!(marked(&b).is_empty(), "{model}");
        assert!(b["messages"][1]["content"].is_string());
        assert_eq!(b["session_id"], "c-1");
    }
    assert_eq!(marked(&build_request_body(&req("~anthropic/claude-opus-latest", m()), &opts())).len(), 3);
}

#[test]
fn one_offs_and_other_services_send_what_they_did() {
    let one_off = ModelRequest { conversation: None, ..req("anthropic/claude-opus-5.6", steps().remove(1)) };
    let b = build_request_body(&one_off, &opts());
    assert!(marked(&b).is_empty() && b.get("session_id").is_none());
    let elsewhere = CompatOptions::from_config(&cfg("https://api.example.com/v1", None));
    assert_eq!(build_request_body(&req("anthropic/claude-opus-5.6", steps().remove(1)), &elsewhere), build_request_body(&one_off, &elsewhere));
}

#[test]
fn empty_results_and_pictures_are_not_marked() {
    let mut m = steps().remove(0);
    m.push(assistant(vec![call("a"), call("b")]));
    m.push(result("a", "text"));
    m.push(result("b", "  "));
    let b = build_request_body(&req("anthropic/claude-opus-5.6", m.clone()), &opts());
    assert_eq!(marked(&b), vec![0, 1, 3], "Claude refuses a mark on empty text");
    m.push(Message { parts: vec![Part::Image { mime: "image/png".into(), data: "AA==".into() }], ..Message::user_text("") });
    assert_eq!(marked(&build_request_body(&req("anthropic/claude-opus-5.6", m), &opts())), vec![0, 1, 3]);
}

async fn run(server: &Server, r: ModelRequest) -> Usage {
    let p = OpenAiCompatProvider::new("or", &cfg(&server.base, Some("openrouter")), None);
    let mut s = p.stream(r).await.unwrap();
    let mut usage = Usage::default();
    while let Some(e) = s.next().await {
        if let StreamEvent::Usage { usage: u } = e.unwrap() {
            usage = u;
        }
    }
    usage
}

#[tokio::test]
async fn cache_writes_are_counted_and_a_refusal_goes_on_without_marks() {
    let ok = serve(|_| Resp::Sse(DONE.into())).await;
    let u = run(&ok, req("anthropic/claude-opus-5.6", steps().remove(1))).await;
    assert_eq!((u.input_tokens, u.cached_input_tokens, u.cache_write_tokens), (1000, 800, 150));
    let picky = serve(|r| {
        if r.body.contains("cache_control") {
            Resp::Json(400, r#"{"error":{"message":"unknown field cache_control","code":400}}"#.into())
        } else {
            Resp::Sse(DONE.into())
        }
    })
    .await;
    assert_eq!(run(&picky, req("anthropic/claude-opus-5.6", steps().remove(1))).await.output_tokens, 2);
    assert_eq!(picky.requests().len(), 2);
}

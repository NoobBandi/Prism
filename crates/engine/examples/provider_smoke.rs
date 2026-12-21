//! Live smoke test for the provider adapters.
//!
//! ```sh
//! PRISM_HOME=... QWEN_API_KEY=... cargo run -p prism-engine --example provider_smoke [provider ...] [--model M]
//! ```
//! Defaults: providers `qwen` (openai_compat) and `qwen-anthropic` (anthropic),
//! model `qwen4-max`. For each provider: (a) plain chat, (b) tool-call round
//! trip, (c) effort High with reasoning deltas, (d) list_models, (e) bad key → Auth. Also prints
//! the Models.dev catalog entry for the model. Exits non-zero on failure.

use std::time::Instant;

use anyhow::{bail, Context, Result};
use futures::StreamExt;
use prism_engine::config::Config;
use prism_engine::protocol::{Effort, Message, ModelRequest, Part, Role, StopReason, StreamEvent, ToolSpec, Usage};
use prism_engine::provider::{build_provider, common::parse_tool_args, ModelCatalog, Provider, ProviderError};
use serde_json::json;

#[derive(Default, Debug)]
struct Collected {
    text: String,
    reasoning: String,
    reasoning_deltas: usize,
    calls: Vec<(String, String, String)>,
    usage: Option<Usage>,
    stop: Option<StopReason>,
    events: usize,
}

impl Collected {
    fn assistant_message(&self) -> Message {
        let mut parts = Vec::new();
        if !self.reasoning.is_empty() {
            parts.push(Part::Reasoning { text: self.reasoning.clone(), signature: None });
        }
        if !self.text.is_empty() {
            parts.push(Part::Text { text: self.text.clone() });
        }
        for (id, name, args) in &self.calls {
            parts.push(Part::ToolCall { id: id.clone(), name: name.clone(), arguments: parse_tool_args(args) });
        }
        Message { role: Role::Assistant, parts, stats: None }
    }
}

async fn run(p: &dyn Provider, req: ModelRequest) -> Result<Collected> {
    let t0 = Instant::now();
    let mut s = p.stream(req).await.context("stream start")?;
    let mut c = Collected::default();
    while let Some(ev) = s.next().await {
        let ev = ev.context("stream event")?;
        c.events += 1;
        match ev {
            StreamEvent::TextDelta { text } => c.text.push_str(&text),
            StreamEvent::ReasoningDelta { text } => {
                c.reasoning_deltas += 1;
                c.reasoning.push_str(&text)
            }
            StreamEvent::ReasoningSignature { .. } => {}
            StreamEvent::ToolCallStart { id, name } => c.calls.push((id, name, String::new())),
            StreamEvent::ToolCallArgsDelta { id, delta } => {
                if let Some(call) = c.calls.iter_mut().find(|x| x.0 == id) {
                    call.2.push_str(&delta);
                }
            }
            StreamEvent::ToolCallEnd { .. } => {}
            StreamEvent::Usage { usage } => c.usage = Some(usage),
            StreamEvent::Done { stop_reason } => c.stop = Some(stop_reason),
            StreamEvent::WebSearch { .. } | StreamEvent::NativeBlock { .. } | StreamEvent::ThinkingDropped { .. } => {}
        }
    }
    if c.stop.is_none() {
        bail!("stream ended without Done");
    }
    println!(
        "    [{} events, {:.1}s, stop={:?}, usage={:?}]",
        c.events,
        t0.elapsed().as_secs_f32(),
        c.stop.unwrap(),
        c.usage.map(|u| (u.input_tokens, u.output_tokens, u.cached_input_tokens, u.reasoning_tokens))
    );
    Ok(c)
}

fn short(s: &str, n: usize) -> String {
    let s = s.replace('\n', " ");
    if s.chars().count() <= n {
        s
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

fn weather_tool() -> ToolSpec {
    ToolSpec {
        name: "get_weather".into(),
        description: "Get the current weather for a city.".into(),
        parameters: json!({"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}),
    }
}

async fn smoke(p: &dyn Provider, model: &str) -> Result<()> {
    // (a) plain chat
    println!("  (a) plain chat");
    let c = run(
        p,
        ModelRequest {
            web_search: false, model: model.into(),
            system: Some("You are a terse assistant.".into()),
            messages: vec![Message::user_text("Reply with exactly the word: pong")],
            effort: Some(Effort::Off),
            ..Default::default()
        },
    )
    .await?;
    println!("    text: {:?}", short(&c.text, 80));
    if !c.text.to_lowercase().contains("pong") {
        bail!("(a) unexpected reply");
    }
    if c.reasoning_deltas > 0 {
        println!("    note: {} reasoning deltas despite Effort::Off", c.reasoning_deltas);
    }

    // (b) tool call round trip
    println!("  (b) tool call round trip");
    let mut messages = vec![Message::user_text("What's the weather in Taipei right now? Use the tool.")];
    let req = |messages: Vec<Message>| ModelRequest {
        web_search: false, model: model.into(),
        messages,
        tools: vec![weather_tool()],
        effort: Some(Effort::Off),
        ..Default::default()
    };
    let c = run(p, req(messages.clone())).await?;
    if c.calls.is_empty() || c.stop != Some(StopReason::ToolUse) {
        bail!("(b) expected a tool call, got text {:?}", c.text);
    }
    let (id, name, args) = c.calls[0].clone();
    println!("    call: {name}({args}) id={id}");
    if parse_tool_args(&args).get("city").is_none() {
        bail!("(b) tool args missing city");
    }
    messages.push(c.assistant_message());
    messages.push(Message {
        role: Role::Tool,
        parts: vec![Part::ToolResult {
            call_id: id,
            content: json!({"city": "Taipei", "temp_c": 24, "condition": "light rain"}).to_string(),
            is_error: false,
        }],
        stats: None,
    });
    let c = run(p, req(messages)).await?;
    println!("    final: {:?}", short(&c.text, 120));
    if !c.calls.is_empty() || !c.text.contains("24") {
        bail!("(b) final answer did not use the tool result");
    }

    // (c) effort High → reasoning deltas
    println!("  (c) effort High");
    let c = run(
        p,
        ModelRequest {
            web_search: false, model: model.into(),
            messages: vec![Message::user_text("A bat and a ball cost $1.10 in total. The bat costs $1.00 more than the ball. How much does the ball cost? Answer briefly.")],
            effort: Some(Effort::High),
            ..Default::default()
        },
    )
    .await?;
    println!("    reasoning: {} deltas, {} chars: {:?}", c.reasoning_deltas, c.reasoning.chars().count(), short(&c.reasoning, 80));
    println!("    answer: {:?}", short(&c.text, 80));
    if c.reasoning_deltas == 0 {
        bail!("(c) no reasoning deltas with Effort::High");
    }

    // (d) list_models
    println!("  (d) list_models");
    let models = p.list_models().await.context("list_models")?;
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    println!("    {} models: {}", ids.len(), short(&ids.join(", "), 160));
    if !ids.contains(&model) {
        bail!("(d) {model} not in list");
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut model = "qwen4-max".to_string();
    if let Some(i) = args.iter().position(|a| a == "--model") {
        model = args.get(i + 1).cloned().context("--model needs a value")?;
        args.drain(i..=i + 1);
    }
    let providers = if args.is_empty() { vec!["qwen".to_string(), "qwen-anthropic".to_string()] } else { args };

    let cfg = Config::load().context("load config")?;
    let catalog = ModelCatalog::load().await;
    println!("catalog source: {:?}; {model}: {:?}", catalog.source(), catalog.lookup(Some("qwen"), &model));

    let mut failed = Vec::new();
    for id in &providers {
        let pcfg = cfg.provider(id)?;
        let key = cfg.resolve_api_key(id)?;
        println!("== {id} ({:?}, key {}) ==", pcfg.kind, if key.is_some() { "present" } else { "missing" });
        let p = build_provider(id, pcfg, key);
        // (e) a bad key must map to ProviderError::Auth without retries
        let bad = build_provider(id, pcfg, Some("sk-invalid".into()));
        let t0 = Instant::now();
        match bad.stream(ModelRequest { web_search: false, model: model.clone(), messages: vec![Message::user_text("hi")], ..Default::default() }).await {
            Err(e @ ProviderError::Auth { .. }) => println!("  (e) bad key → Auth in {:.1}s: {}", t0.elapsed().as_secs_f32(), short(&e.to_string(), 90)),
            Err(e) => failed.push(format!("{id}: bad key gave {e}")),
            Ok(_) => failed.push(format!("{id}: bad key accepted")),
        }
        match smoke(p.as_ref(), &model).await {
            Ok(()) => println!("== {id}: PASS ==\n"),
            Err(e) => {
                println!("== {id}: FAIL: {e:#} ==\n");
                failed.push(id.clone());
            }
        }
    }
    if !failed.is_empty() {
        bail!("failed providers: {failed:?}");
    }
    println!("ALL PASS");
    Ok(())
}

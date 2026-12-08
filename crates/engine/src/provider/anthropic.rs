//! Anthropic Messages API adapter (also DashScope `/apps/anthropic` and other
//! Anthropic-compatible endpoints).
//!
//! `base_url` excludes `/v1`; we append `/v1/messages` and `/v1/models`. Both
//! `x-api-key` and `Authorization: Bearer` are sent (compatible endpoints differ).
//!
//! ## Effort mapping
//! Two request shapes, chosen per model by [`thinking_style`]:
//! - **Adaptive** (Claude 4.6 and later: Opus 4.6–5.5, Sonnet 4.6–5.5, Haiku 5.5,
//!   Fable, Mythos): `Low/Medium/High` → `thinking: {type:"adaptive"}` plus
//!   `output_config: {effort}`; these models reject `budget_tokens` (400) and the
//!   newest ones reject sampling parameters, so `temperature` is never sent.
//!   `Off` → `thinking: {type:"disabled"}` where the model allows it, otherwise
//!   (Opus 5.5+, Sonnet 5.5+, Fable, Mythos — thinking can't be turned off) the
//!   field is omitted and effort is set to `low`. From 4.7 on the default thinking
//!   display is "omitted", so `display:"summarized"` is requested to keep the
//!   reasoning readable in the UI.
//! - **Budget** (older Claude and every non-Claude model on an
//!   Anthropic-compatible endpoint): `Low/Medium/High` →
//!   `thinking: {type:"enabled", budget_tokens: 2048/8192/16384}` and `max_tokens`
//!   is raised above the budget when needed (temperature is dropped, as the API
//!   requires when thinking). `Off` → `thinking: {type:"disabled"}` (explicit,
//!   because some compatible models — e.g. qwen4-max on DashScope — think by
//!   default when the field is omitted).
//! `None` → field omitted in both shapes. If an endpoint answers 400 saying the
//! other shape is required, the request is resent once in that shape and the
//! choice is remembered for the model.
//!
//! ## Reasoning round-trip
//! `thinking` blocks stream as `ReasoningDelta` + `ReasoningSignature`. When sent
//! back, a `Part::Reasoning` becomes a `thinking` block only if it carries a
//! signature. `redacted_thinking` blocks are surfaced as a `ReasoningSignature`
//! whose value is `"redacted:" + data` and echoed back as `redacted_thinking`.
//!
//! ## Compatibility notes
//! `tool_result.content` is always sent as an array of text blocks: DashScope's
//! Anthropic endpoint ignores plain-string tool results (the model re-calls the tool).

use std::collections::HashMap;

use async_trait::async_trait;
use prism_config::ProviderConfig;
use prism_protocol::{
    Effort, Message, ModelInfo, ModelRequest, Part, Role, StopReason, StreamEvent, Usage,
};
use reqwest::header::HeaderMap;
use serde_json::{json, Map, Value};

use super::common::{
    self, drive_parser, host_of, in_stream_error, join_url, send_checked, stream_with_retry,
    SseEvent, SseParser,
};
use super::{EventStream, Provider, ProviderError};

pub const ANTHROPIC_VERSION: &str = "2023-06-01";
/// Default `max_tokens` when the request does not set one.
pub const DEFAULT_MAX_TOKENS: u32 = 8192;
/// Prefix marking a redacted-thinking payload stored in `Part::Reasoning.signature`.
pub const REDACTED_PREFIX: &str = "redacted:";

/// How a model expects its reasoning to be configured.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThinkingStyle {
    /// `thinking: {type:"adaptive"}` + `output_config.effort`.
    Adaptive {
        /// `thinking: {type:"disabled"}` is accepted.
        can_disable: bool,
        /// Accepts `thinking.display` (4.7 and later).
        display: bool,
    },
    /// `thinking: {type:"enabled", budget_tokens}`.
    Budget,
}

/// Request shape for a model id. Handles plain ids (`claude-opus-5-5`), dated
/// snapshots (`claude-sonnet-4-5-20250929`), legacy order (`claude-3-7-sonnet`)
/// and platform prefixes (`anthropic.claude-…`, `us.anthropic.claude-…`,
/// `anthropic/claude-…`). Anything that is not a recognisable Claude 4.6+ id —
/// including every third-party model — keeps the budget shape.
pub fn thinking_style(model: &str) -> ThinkingStyle {
    let m = model.to_ascii_lowercase();
    let Some(pos) = m.find("claude-") else {
        return ThinkingStyle::Budget;
    };
    let tail = &m[pos + "claude-".len()..];
    let parts: Vec<&str> = tail
        .split(|c: char| c == '-' || c == '.' || c == '@' || c == ':')
        .collect();
    let family = parts.first().copied().unwrap_or("");
    if family == "fable" || family == "mythos" {
        return ThinkingStyle::Adaptive {
            can_disable: false,
            display: true,
        };
    }
    if !matches!(family, "opus" | "sonnet" | "haiku") {
        return ThinkingStyle::Budget; // e.g. claude-3-7-sonnet, claude-2.1
    }
    let num = |s: Option<&&str>| {
        s.filter(|x| !x.is_empty() && x.len() <= 2)
            .and_then(|x| x.parse::<u32>().ok())
    };
    let Some(major) = num(parts.get(1)) else {
        return ThinkingStyle::Budget;
    };
    let minor = num(parts.get(2)).unwrap_or(0);
    let v = major * 10 + minor;
    if v < 46 {
        return ThinkingStyle::Budget;
    }
    ThinkingStyle::Adaptive {
        // Opus/Sonnet 5.5 and later reject `disabled`; Haiku 5.5 still accepts it.
        can_disable: !(v >= 55 && family != "haiku"),
        display: v >= 47,
    }
}

/// Effort level name for `output_config.effort`. 4.6 models (no `display`)
/// stop at `high`/`max` (`xhigh` arrived with 4.7); nothing is below `low`.
fn effort_name(e: Effort, has_xhigh: bool) -> &'static str {
    match e {
        Effort::Off | Effort::Minimal | Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::XHigh if has_xhigh => "xhigh",
        Effort::XHigh => "high",
        Effort::Max => "max",
    }
}

/// When an endpoint rejects one thinking shape and names the other, the shape to retry with.
pub fn style_from_error(body: &str, current: ThinkingStyle) -> Option<ThinkingStyle> {
    let b = body.to_ascii_lowercase();
    if !b.contains("thinking") {
        return None;
    }
    match current {
        ThinkingStyle::Budget if b.contains("adaptive") || b.contains("budget_tokens") => {
            // Can't tell whether `disabled` is allowed; assume not (effort low instead).
            Some(ThinkingStyle::Adaptive {
                can_disable: !b.contains("disabled"),
                display: true,
            })
        }
        ThinkingStyle::Adaptive { .. }
            if b.contains("adaptive") || b.contains("output_config") || b.contains("display") =>
        {
            Some(ThinkingStyle::Budget)
        }
        _ => None,
    }
}

/// Thinking budget per effort level (`None` = thinking disabled).
pub fn thinking_budget(e: Effort) -> Option<u32> {
    e.budget_tokens()
}

/// Budget for `e`, bounded by the catalog when it knows the model's limits and
/// otherwise kept at or below 32K so `max_tokens` stays within older models' caps.
fn budget_for(req: &ModelRequest, e: Effort) -> Option<u32> {
    match req.reasoning.as_ref().filter(|c| c.budget) {
        Some(c) if c.budget_max.is_some() => c.budget_for(e),
        Some(c) => c.budget_for(e).map(|b| b.min(32_768)),
        None => thinking_budget(e).map(|b| b.min(32_768)),
    }
}

fn text_block(text: &str) -> Value {
    json!({"type": "text", "text": text})
}

/// Convert neutral messages to Anthropic `messages` (+ extra system text found
/// in `Role::System` messages, returned separately).
pub fn convert_messages(messages: &[Message]) -> (Vec<Value>, Vec<String>) {
    let mut extra_system = Vec::new();
    let mut out: Vec<(String, Vec<Value>)> = Vec::new();
    for m in messages {
        let (role, blocks): (&str, Vec<Value>) = match m.role {
            Role::System => {
                let t = m.text();
                if !t.is_empty() {
                    extra_system.push(t);
                }
                continue;
            }
            Role::Assistant => {
                let mut blocks = Vec::new();
                for p in &m.parts {
                    match p {
                        Part::Reasoning {
                            text,
                            signature: Some(sig),
                        } if !sig.is_empty() && !common::is_foreign_signature(sig) => {
                            if let Some(data) = sig.strip_prefix(REDACTED_PREFIX) {
                                blocks.push(json!({"type": "redacted_thinking", "data": data}));
                            } else {
                                blocks.push(
                                    json!({"type": "thinking", "thinking": text, "signature": sig}),
                                );
                            }
                        }
                        Part::Reasoning { .. } => {}
                        Part::Text { text } if !text.is_empty() => blocks.push(text_block(text)),
                        Part::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            let input = if arguments.is_object() && arguments.get("_raw").is_none()
                            {
                                arguments.clone()
                            } else {
                                json!({})
                            };
                            blocks.push(
                                json!({"type": "tool_use", "id": id, "name": name, "input": input}),
                            );
                        }
                        _ => {}
                    }
                }
                ("assistant", blocks)
            }
            Role::User | Role::Tool => {
                let mut blocks = Vec::new();
                for p in &m.parts {
                    match p {
                        Part::ToolResult {
                            call_id,
                            content,
                            is_error,
                        } => {
                            let mut b = json!({
                                "type": "tool_result",
                                "tool_use_id": call_id,
                                "content": [text_block(if content.is_empty() { "(empty)" } else { content })],
                            });
                            if *is_error {
                                b["is_error"] = json!(true);
                            }
                            blocks.push(b);
                        }
                        Part::Text { text } if !text.is_empty() => blocks.push(text_block(text)),
                        Part::Image { mime, data } => blocks.push(json!({
                            "type": "image",
                            "source": {"type": "base64", "media_type": mime, "data": data}
                        })),
                        _ => {}
                    }
                }
                ("user", blocks)
            }
        };
        if blocks.is_empty() {
            continue;
        }
        match out.last_mut() {
            Some((r, b)) if r == role => b.extend(blocks),
            _ => out.push((role.to_string(), blocks)),
        }
    }
    let msgs = out
        .into_iter()
        .map(|(role, mut blocks)| {
            if role == "user" {
                // tool_result blocks must come first in a user message.
                blocks.sort_by_key(|b| if b["type"] == "tool_result" { 0 } else { 1 });
            }
            json!({"role": role, "content": blocks})
        })
        .collect();
    (msgs, extra_system)
}

/// Build the full streaming request body (thinking shape chosen from the model id).
pub fn build_request_body(req: &ModelRequest, base_url: &str) -> Value {
    build_request_body_with(req, base_url, thinking_style(&req.model))
}

/// Build the full streaming request body with an explicit thinking shape.
pub fn build_request_body_with(req: &ModelRequest, base_url: &str, style: ThinkingStyle) -> Value {
    let is_anthropic_cloud = host_of(base_url).ends_with("anthropic.com");
    let (mut messages, extra_system) = convert_messages(&req.messages);
    let mut system_parts: Vec<String> = Vec::new();
    if let Some(s) = req.system.as_deref().filter(|s| !s.is_empty()) {
        system_parts.push(s.to_string());
    }
    system_parts.extend(extra_system);

    let mut body = Map::new();
    body.insert("model".into(), json!(req.model));
    body.insert("stream".into(), json!(true));

    if !system_parts.is_empty() {
        let sys = system_parts.join("\n\n");
        if is_anthropic_cloud {
            body.insert(
                "system".into(),
                json!([{"type": "text", "text": sys, "cache_control": {"type": "ephemeral"}}]),
            );
        } else {
            body.insert("system".into(), json!(sys));
        }
    }
    if is_anthropic_cloud {
        // Prompt-cache breakpoint on the last block of the conversation.
        if let Some(last) = messages
            .last_mut()
            .and_then(|m| m["content"].as_array_mut())
            .and_then(|c| c.last_mut())
        {
            if last["type"] != "thinking" && last["type"] != "redacted_thinking" {
                last["cache_control"] = json!({"type": "ephemeral"});
            }
        }
    }
    body.insert("messages".into(), Value::Array(messages));

    // Hosted search only on Anthropic's own API (compatible servers reject it).
    let web_search = req.web_search && is_anthropic_cloud;
    if !req.tools.is_empty() || web_search {
        let mut tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.parameters}))
            .collect();
        if web_search {
            // Anthropic's hosted search (runs on their side; results stream back).
            tools.push(json!({"type": "web_search_20250305", "name": "web_search", "max_uses": 5}));
        }
        body.insert("tools".into(), Value::Array(tools));
    }

    let mut max_tokens = req.max_output_tokens.unwrap_or(DEFAULT_MAX_TOKENS);
    let mut thinking_on = false;
    match style {
        ThinkingStyle::Adaptive {
            can_disable,
            display,
        } => {
            match req.effort {
                None => {}
                Some(Effort::Off) if can_disable => {
                    body.insert("thinking".into(), json!({"type": "disabled"}));
                }
                Some(Effort::Off) => {
                    // Thinking can't be switched off on this model: think as little as possible.
                    body.insert("output_config".into(), json!({"effort": "low"}));
                }
                Some(e) => {
                    let mut thinking = json!({"type": "adaptive"});
                    if display {
                        thinking["display"] = json!("summarized");
                    }
                    body.insert("thinking".into(), thinking);
                    body.insert(
                        "output_config".into(),
                        json!({"effort": effort_name(e, display)}),
                    );
                    // Adaptive thinking spends from max_tokens too; leave it room.
                    max_tokens = max_tokens.max(16_000);
                }
            }
            // Sampling parameters are rejected (or meaningless with thinking) on these models.
        }
        ThinkingStyle::Budget => {
            match req.effort {
                None => {}
                Some(Effort::Off) => {
                    body.insert("thinking".into(), json!({"type": "disabled"}));
                }
                Some(e) => {
                    if let Some(budget) = budget_for(req, e) {
                        if max_tokens <= budget {
                            max_tokens = budget + DEFAULT_MAX_TOKENS;
                        }
                        body.insert(
                            "thinking".into(),
                            json!({"type": "enabled", "budget_tokens": budget}),
                        );
                        thinking_on = true;
                    }
                }
            }
            if let Some(t) = req.temperature {
                if !thinking_on {
                    body.insert("temperature".into(), json!(t));
                }
            }
        }
    }
    body.insert("max_tokens".into(), json!(max_tokens));
    Value::Object(body)
}

#[derive(Debug)]
enum Block {
    Text,
    Thinking,
    Redacted,
    ToolUse {
        id: String,
        got_delta: bool,
        initial_input: Option<String>,
    },
    /// A hosted (server-side) tool call such as `web_search`: shown, not run here.
    Server {
        id: String,
        input: String,
    },
    Other,
}

/// Streaming parser for Anthropic Messages events.
#[derive(Debug, Default)]
pub struct AnthropicParser {
    blocks: HashMap<u64, Block>,
    usage: Usage,
    saw_usage: bool,
    stop: Option<StopReason>,
    finished: bool,
    any_tool: bool,
}

impl AnthropicParser {
    pub fn new() -> Self {
        Self::default()
    }

    fn merge_usage(&mut self, u: &Value) {
        let g = |k: &str| u.get(k).and_then(|x| x.as_u64());
        // Fields present in later events override earlier ones (message_delta
        // carries final counts; some compatible servers also repeat input_tokens).
        let base_in = g("input_tokens");
        let cache_read = g("cache_read_input_tokens")
            .into_iter()
            .chain(
                u.get("prompt_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
                    .and_then(|x| x.as_u64()),
            )
            .max();
        let cache_create = g("cache_creation_input_tokens");
        if base_in.is_some() || cache_read.is_some() || cache_create.is_some() {
            let base = base_in.unwrap_or(
                self.usage
                    .input_tokens
                    .saturating_sub(self.usage.cached_input_tokens),
            );
            let cr = cache_read.unwrap_or(0);
            // Anthropic reports input_tokens *excluding* cache reads/writes; our
            // `input_tokens` is the total prompt size.
            self.usage.input_tokens = base + cr + cache_create.unwrap_or(0);
            self.usage.cached_input_tokens = cr;
            self.saw_usage = true;
        }
        if let Some(o) = g("output_tokens") {
            self.usage.output_tokens = o;
            self.saw_usage = true;
        }
    }
}

fn map_stop(s: &str) -> StopReason {
    match s {
        "end_turn" | "stop_sequence" => StopReason::EndTurn,
        "tool_use" => StopReason::ToolUse,
        "max_tokens" | "model_context_window_exceeded" => StopReason::MaxTokens,
        "refusal" => StopReason::ContentFilter,
        _ => StopReason::Other,
    }
}

impl SseParser for AnthropicParser {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        let data = ev.data.trim();
        if data.is_empty() || ev.event == "ping" {
            return Ok(());
        }
        let v: Value = serde_json::from_str(data)
            .map_err(|e| ProviderError::Decode(format!("{e}: {data}")))?;
        let ty = v
            .get("type")
            .and_then(|t| t.as_str())
            .unwrap_or(ev.event.as_str());
        match ty {
            "ping" => {}
            "error" => return Err(in_stream_error(&v)),
            "message_start" => {
                if let Some(u) = v.get("message").and_then(|m| m.get("usage")) {
                    self.merge_usage(u);
                }
            }
            "content_block_start" => {
                let idx = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0);
                let cb = v.get("content_block").cloned().unwrap_or(Value::Null);
                let block = match cb.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "text" => {
                        if let Some(t) = cb
                            .get("text")
                            .and_then(|t| t.as_str())
                            .filter(|t| !t.is_empty())
                        {
                            out.push(StreamEvent::TextDelta {
                                text: t.to_string(),
                            });
                        }
                        Block::Text
                    }
                    "thinking" => {
                        if let Some(t) = cb
                            .get("thinking")
                            .and_then(|t| t.as_str())
                            .filter(|t| !t.is_empty())
                        {
                            out.push(StreamEvent::ReasoningDelta {
                                text: t.to_string(),
                            });
                        }
                        if let Some(s) = cb
                            .get("signature")
                            .and_then(|t| t.as_str())
                            .filter(|t| !t.is_empty())
                        {
                            out.push(StreamEvent::ReasoningSignature {
                                signature: s.to_string(),
                            });
                        }
                        Block::Thinking
                    }
                    "redacted_thinking" => {
                        if let Some(d) = cb.get("data").and_then(|t| t.as_str()) {
                            out.push(StreamEvent::ReasoningSignature {
                                signature: format!("{REDACTED_PREFIX}{d}"),
                            });
                        }
                        Block::Redacted
                    }
                    "server_tool_use" => {
                        let id = cb.get("id").and_then(|t| t.as_str()).unwrap_or_default().to_string();
                        let input = cb
                            .get("input")
                            .filter(|i| i.as_object().is_some_and(|o| !o.is_empty()))
                            .map(|i| i.to_string())
                            .unwrap_or_default();
                        Block::Server { id, input }
                    }
                    "web_search_tool_result" => {
                        let id = cb.get("tool_use_id").and_then(|t| t.as_str()).unwrap_or_default().to_string();
                        let content = cb.get("content").cloned().unwrap_or(Value::Null);
                        let (sources, error) = match content.as_array() {
                            Some(items) => (
                                items
                                    .iter()
                                    .filter_map(|r| {
                                        let url = r.get("url")?.as_str()?.to_string();
                                        let title = r.get("title").and_then(|t| t.as_str()).unwrap_or_default().to_string();
                                        Some(prism_protocol::WebSource { title, url })
                                    })
                                    .collect(),
                                None,
                            ),
                            None => (
                                Vec::new(),
                                Some(content.get("error_code").and_then(|t| t.as_str()).unwrap_or("error").to_string()),
                            ),
                        };
                        out.push(StreamEvent::WebSearch {
                            id,
                            query: String::new(),
                            done: true,
                            sources,
                            error,
                        });
                        Block::Other
                    }
                    "tool_use" => {
                        let id = cb
                            .get("id")
                            .and_then(|t| t.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let id = if id.is_empty() {
                            format!("toolu_{}", common::short_id())
                        } else {
                            id
                        };
                        let name = cb
                            .get("name")
                            .and_then(|t| t.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let initial_input = cb
                            .get("input")
                            .filter(|i| i.as_object().map(|o| !o.is_empty()).unwrap_or(false))
                            .map(|i| i.to_string());
                        self.any_tool = true;
                        out.push(StreamEvent::ToolCallStart {
                            id: id.clone(),
                            name,
                        });
                        Block::ToolUse {
                            id,
                            got_delta: false,
                            initial_input,
                        }
                    }
                    _ => Block::Other,
                };
                self.blocks.insert(idx, block);
            }
            "content_block_delta" => {
                let idx = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0);
                let delta = v.get("delta").cloned().unwrap_or(Value::Null);
                let s = |k: &str| {
                    delta
                        .get(k)
                        .and_then(|t| t.as_str())
                        .unwrap_or("")
                        .to_string()
                };
                match delta.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "text_delta" => {
                        let t = s("text");
                        if !t.is_empty() {
                            out.push(StreamEvent::TextDelta { text: t });
                        }
                    }
                    "thinking_delta" => {
                        let t = s("thinking");
                        if !t.is_empty() {
                            out.push(StreamEvent::ReasoningDelta { text: t });
                        }
                    }
                    "signature_delta" => {
                        let sig = s("signature");
                        if !sig.is_empty() {
                            out.push(StreamEvent::ReasoningSignature { signature: sig });
                        }
                    }
                    "input_json_delta" => {
                        let pj = s("partial_json");
                        if let Some(Block::Server { input, .. }) = self.blocks.get_mut(&idx) {
                            input.push_str(&pj);
                        } else if let Some(Block::ToolUse { id, got_delta, .. }) =
                            self.blocks.get_mut(&idx)
                        {
                            if !pj.is_empty() {
                                *got_delta = true;
                                out.push(StreamEvent::ToolCallArgsDelta {
                                    id: id.clone(),
                                    delta: pj,
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                let idx = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0);
                let block = self.blocks.remove(&idx);
                if let Some(Block::Server { id, input }) = &block {
                    let args: Value = serde_json::from_str(input).unwrap_or(Value::Null);
                    out.push(StreamEvent::WebSearch {
                        id: id.clone(),
                        query: args.get("query").and_then(|q| q.as_str()).unwrap_or_default().to_string(),
                        done: false,
                        sources: Vec::new(),
                        error: None,
                    });
                }
                if let Some(Block::ToolUse {
                    id,
                    got_delta,
                    initial_input,
                }) = block
                {
                    if !got_delta {
                        if let Some(inp) = initial_input {
                            out.push(StreamEvent::ToolCallArgsDelta {
                                id: id.clone(),
                                delta: inp,
                            });
                        }
                    }
                    out.push(StreamEvent::ToolCallEnd { id });
                }
            }
            "message_delta" => {
                if let Some(sr) = v
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|s| s.as_str())
                {
                    self.stop = Some(map_stop(sr));
                }
                if let Some(u) = v.get("usage") {
                    self.merge_usage(u);
                }
            }
            "message_stop" => self.finished = true,
            _ => {}
        }
        Ok(())
    }

    fn is_finished(&self) -> bool {
        self.finished
    }

    fn finish(&mut self, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        if !self.finished && self.stop.is_none() {
            return Err(ProviderError::Network(
                "stream ended before message_stop".into(),
            ));
        }
        // Close any tool block left open by a truncated stream.
        let mut open: Vec<(u64, String)> = self
            .blocks
            .iter()
            .filter_map(|(i, b)| match b {
                Block::ToolUse { id, .. } => Some((*i, id.clone())),
                _ => None,
            })
            .collect();
        open.sort();
        for (i, id) in open {
            self.blocks.remove(&i);
            out.push(StreamEvent::ToolCallEnd { id });
        }
        if self.saw_usage {
            out.push(StreamEvent::Usage { usage: self.usage });
        }
        let mut stop = self.stop.unwrap_or(StopReason::EndTurn);
        if self.any_tool && stop == StopReason::EndTurn {
            stop = StopReason::ToolUse;
        }
        out.push(StreamEvent::Done { stop_reason: stop });
        Ok(())
    }
}

/// Parse a full recorded SSE body (fixtures / debugging).
pub fn parse_sse(body: &str) -> Result<Vec<StreamEvent>, ProviderError> {
    common::parse_sse_body(body, AnthropicParser::new())
}

pub struct AnthropicProvider {
    id: String,
    base_url: String,
    api_key: Option<String>,
    headers: HeaderMap,
    auth: Option<prism_config::AuthType>,
    client: reqwest::Client,
    meta: reqwest::Client,
    /// Thinking shape learned from a 400 that named the other one, per model.
    learned: std::sync::Mutex<HashMap<String, ThinkingStyle>>,
}

impl AnthropicProvider {
    pub fn new(id: &str, cfg: &ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            id: id.to_string(),
            base_url: cfg.base_url.clone(),
            api_key: api_key.filter(|k| !k.is_empty()),
            headers: common::extra_headers(&cfg.headers),
            auth: cfg.effective_auth(),
            client: common::http_client(),
            meta: common::meta_client(),
            learned: std::sync::Mutex::new(HashMap::new()),
        }
    }

    async fn send_stream(
        &self,
        request: &ModelRequest,
        style: ThinkingStyle,
    ) -> Result<EventStream, ProviderError> {
        let body = build_request_body_with(request, &self.base_url, style);
        stream_with_retry(|| {
            let rb = self
                .request(&self.client, reqwest::Method::POST, "v1/messages")
                .header("accept", "text/event-stream")
                .json(&body);
            async move {
                let resp = send_checked(rb).await?;
                Ok(drive_parser(
                    common::response_events(resp),
                    AnthropicParser::new(),
                ))
            }
        })
        .await
    }

    fn request(
        &self,
        client: &reqwest::Client,
        method: reqwest::Method,
        path: &str,
    ) -> reqwest::RequestBuilder {
        let rb = client
            .request(method, join_url(&self.base_url, path))
            .header("anthropic-version", ANTHROPIC_VERSION)
            .headers(self.headers.clone());
        // Legacy configs (no preset / auth) send both: compatible endpoints differ.
        use prism_config::AuthType;
        common::apply_auth(
            rb,
            self.auth,
            &[AuthType::XApiKey, AuthType::Bearer],
            self.api_key.as_deref(),
        )
    }
}

#[async_trait]
impl Provider for AnthropicProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn stream(&self, request: ModelRequest) -> Result<EventStream, ProviderError> {
        let learned = self
            .learned
            .lock()
            .ok()
            .and_then(|m| m.get(&request.model).copied());
        let style = learned.unwrap_or_else(|| thinking_style(&request.model));
        match self.send_stream(&request, style).await {
            // The endpoint told us the other thinking shape is required: resend once, remember it.
            Err(ProviderError::Http { status: 400, body }) if request.effort.is_some() => {
                match style_from_error(&body, style) {
                    Some(next) => {
                        tracing::info!(provider = %self.id, model = %request.model, ?next, "switching thinking request shape after 400");
                        let res = self.send_stream(&request, next).await;
                        if res.is_ok() {
                            if let Ok(mut m) = self.learned.lock() {
                                m.insert(request.model.clone(), next);
                            }
                        }
                        res
                    }
                    None => Err(ProviderError::Http { status: 400, body }),
                }
            }
            other => other,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError> {
        let rb = self
            .request(&self.meta, reqwest::Method::GET, "v1/models?limit=1000")
            .timeout(common::LIST_TIMEOUT);
        let resp = send_checked(rb).await?;
        let v: Value = resp
            .json()
            .await
            .map_err(|e| ProviderError::Decode(e.to_string()))?;
        let data = v.get("data").and_then(|d| d.as_array()).ok_or_else(|| {
            ProviderError::Decode("the /v1/models response has no model list".into())
        })?;
        Ok(data
            .iter()
            .filter_map(|m| {
                Some(ModelInfo {
                    id: m.get("id")?.as_str()?.to_string(),
                    name: m
                        .get("display_name")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string()),
                    provider_id: Some(self.id.clone()),
                    ..Default::default()
                })
            })
            .collect())
    }
}

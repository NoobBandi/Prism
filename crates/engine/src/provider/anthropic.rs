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
//! ## Sampling parameters
//! The Messages API takes `temperature` (0–1, clamped), `top_p` and `top_k`;
//! everything else (`min_p`, penalties, `seed`) is dropped (it rejects
//! unknown fields). Adaptive-shape models get none (see above), and the
//! budget shape none while thinking is on. Claude models reject
//! `temperature` together with `top_p`: `top_p` is left out when both are set.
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
    convert_messages_for(messages, None, false)
}

/// A hosted tool's call or result (`server_tool_use`, `web_search_tool_result`, …).
fn is_server_block(b: &Value) -> bool {
    let t = b.get("type").and_then(Value::as_str).unwrap_or("");
    t == "server_tool_use" || t.ends_with("_tool_result")
}

/// The response content stored for `host` ([`Part::Native`]) as received,
/// Prism's own [`CONTAINER_BLOCK`] included.
fn native_raw<'a>(m: &'a Message, host: Option<&str>) -> Option<&'a Vec<Value>> {
    let host = host?;
    m.parts.iter().find_map(|p| match p {
        Part::Native { provider, origin, content } if provider == NATIVE && origin == host => content.as_array(),
        _ => None,
    })
}

/// A block Prism adds to the stored copy itself (not sent back as content).
fn is_meta_block(b: &Value) -> bool {
    b.get("type").and_then(Value::as_str) == Some(CONTAINER_BLOCK)
}

/// The content blocks to send back for `host`; `None` when there is no copy
/// (or nothing in it but Prism's own blocks).
fn native_content(m: &Message, host: Option<&str>) -> Option<Vec<Value>> {
    let blocks: Vec<Value> = native_raw(m, host)?.iter().filter(|b| !is_meta_block(b)).cloned().collect();
    (!blocks.is_empty()).then_some(blocks)
}

/// The stored reply has a hosted tool call still waiting for its result (Claude
/// called it together with client tools, so the API holds it until their
/// results come back). The message carrying those results may then hold
/// nothing but `tool_result` blocks.
fn has_pending_server_call(m: &Message, host: Option<&str>) -> bool {
    let Some(blocks) = native_raw(m, host) else { return false };
    blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("server_tool_use")).any(|b| {
        let id = b.get("id").and_then(Value::as_str).unwrap_or("");
        !blocks.iter().any(|r| r.get("tool_use_id").and_then(Value::as_str) == Some(id))
    })
}

/// Prism's own note to the model after tool results (the plan reminder).
fn is_reminder(text: &str) -> bool {
    text.starts_with("<system-reminder>")
}

/// The code-execution container to pass when a request continues the turn of
/// the last assistant message (after `pause_turn`, or with the results of its
/// tool calls): hosted search with dynamic filtering runs in a container, and
/// a paused run can only go on in the same one.
pub fn turn_container(messages: &[Message], host: &str) -> Option<String> {
    let last = messages.iter().rposition(|m| m.role == Role::Assistant)?;
    if messages[last + 1..].iter().any(|m| m.role != Role::Tool) {
        return None;
    }
    native_raw(&messages[last], Some(host))?
        .iter()
        .find(|b| is_meta_block(b))
        .and_then(|b| b.get("id").and_then(Value::as_str))
        .map(str::to_string)
}

/// Like [`convert_messages`], for a request to `host`: an assistant message
/// that host produced goes back exactly as it was received (thinking blocks
/// are bound to everything before them, so rebuilding it from parts — merged
/// text, dropped citations or server-tool blocks — would invalidate them).
/// `server_tools`: the request offers the hosted tools; without them their
/// blocks are left out (a call to a tool the request doesn't have is refused).
pub fn convert_messages_for(messages: &[Message], host: Option<&str>, server_tools: bool) -> (Vec<Value>, Vec<String>) {
    let messages = &*common::portable_call_ids(messages, common::CallIds::CLAUDE, |m| native_content(m, host).is_some());
    let mut extra_system = Vec::new();
    let mut out: Vec<(String, Vec<Value>)> = Vec::new();
    // Set after a reply that waits on a hosted tool: only tool results may follow.
    let mut results_only = false;
    for m in messages {
        if m.role == Role::Assistant {
            results_only = server_tools && has_pending_server_call(m, host);
        }
        let (role, blocks): (&str, Vec<Value>) = match m.role {
            Role::System => {
                let t = m.text();
                if !t.is_empty() {
                    extra_system.push(t);
                }
                continue;
            }
            Role::Assistant if native_content(m, host).is_some() => {
                let mut blocks = native_content(m, host).unwrap_or_default();
                if !server_tools {
                    blocks.retain(|b| !is_server_block(b));
                }
                ("assistant", blocks)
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
                        Part::Text { text } if results_only && is_reminder(text) => {}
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
    let host = host_of(base_url);
    let is_anthropic_cloud = host.ends_with("anthropic.com");
    // Hosted search only on Anthropic's own API (compatible servers reject it).
    let web_search = req.web_search && is_anthropic_cloud;
    let (mut messages, extra_system) = convert_messages_for(&req.messages, Some(&host), web_search);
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

    if !req.tools.is_empty() || web_search {
        let mut tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.parameters}))
            .collect();
        if web_search {
            // Anthropic's hosted search (runs on their side; results stream back).
            tools.push(web_search_tool(&req.model));
        }
        body.insert("tools".into(), Value::Array(tools));
    }
    if web_search {
        if let Some(id) = turn_container(&req.messages, &host) {
            body.insert("container".into(), json!(id));
        }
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
            if !thinking_on {
                apply_sampling(&mut body, req);
            }
        }
    }
    body.insert("max_tokens".into(), json!(max_tokens));
    Value::Object(body)
}

/// `temperature` (clamped to the API's 0–1), `top_p` and `top_k`; Claude
/// models get `top_p` only without `temperature` (they reject both).
fn apply_sampling(body: &mut Map<String, Value>, req: &ModelRequest) {
    if let Some(t) = req.temperature {
        body.insert("temperature".into(), json!(t.clamp(0.0, 1.0)));
    }
    let claude = req.model.to_ascii_lowercase().contains("claude");
    if let Some(p) = req.sampling.top_p {
        if !(claude && req.temperature.is_some()) {
            body.insert("top_p".into(), json!(p));
        }
    }
    if let Some(k) = req.sampling.top_k {
        body.insert("top_k".into(), json!(k));
    }
}

/// [`Part::Native`] provider name for this adapter.
pub const NATIVE: &str = "anthropic";

/// Type of the block Prism adds to a stored reply for its code-execution
/// container (`{"type": CONTAINER_BLOCK, "id": …}`); never sent as content.
pub const CONTAINER_BLOCK: &str = "prism.container";

/// Hosted web search with dynamic filtering: Claude filters the results with
/// code before they reach the context.
pub const WEB_SEARCH_LATEST: &str = "web_search_20260318";
/// Plain hosted web search, for models without programmatic tool calling.
pub const WEB_SEARCH_BASIC: &str = "web_search_20250305";
/// Searches allowed in one turn (every request of an agent turn counts
/// together). Filtered results take little context; plain ones go into it
/// whole, so they get fewer.
pub const SEARCH_MAX_USES: u32 = 20;
pub const SEARCH_MAX_USES_BASIC: u32 = 10;

/// Whether `model` runs hosted search with dynamic filtering (it needs
/// programmatic tool calling): Opus and Sonnet 4.6 and later, Haiku 5.5 and
/// later, Fable and Mythos. Anything else, unknown ids included, gets the
/// plain search.
pub fn dynamic_search(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    let Some(pos) = m.find("claude-") else { return false };
    let parts: Vec<&str> = m[pos + "claude-".len()..].split(['-', '.', '@', ':']).collect();
    let family = parts.first().copied().unwrap_or("");
    if family == "fable" || family == "mythos" {
        return true;
    }
    let num = |s: Option<&&str>| s.filter(|x| !x.is_empty() && x.len() <= 2).and_then(|x| x.parse::<u32>().ok());
    let Some(major) = num(parts.get(1)) else { return false };
    let v = major * 10 + num(parts.get(2)).unwrap_or(0);
    match family {
        "opus" | "sonnet" => v >= 46,
        "haiku" => v >= 55,
        _ => false,
    }
}

/// The hosted web search tool for `model`.
pub fn web_search_tool(model: &str) -> Value {
    if dynamic_search(model) {
        json!({"type": WEB_SEARCH_LATEST, "name": "web_search", "max_uses": SEARCH_MAX_USES})
    } else {
        json!({"type": WEB_SEARCH_BASIC, "name": "web_search", "max_uses": SEARCH_MAX_USES_BASIC})
    }
}

/// Switch the body's hosted search to the plain version. Returns whether it
/// had the filtering one.
pub fn use_basic_search(body: &mut Value) -> bool {
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else { return false };
    let mut changed = false;
    for t in tools.iter_mut().filter(|t| t["type"] == WEB_SEARCH_LATEST) {
        *t = json!({"type": WEB_SEARCH_BASIC, "name": "web_search", "max_uses": SEARCH_MAX_USES_BASIC});
        changed = true;
    }
    if changed {
        // The container only serves the filtering search.
        if let Some(o) = body.as_object_mut() {
            o.remove("container");
        }
    }
    changed
}

/// A 400 saying the hosted search must be called directly (the model has no
/// programmatic tool calling, so no dynamic filtering).
pub fn search_needs_direct(body: &str) -> bool {
    body.contains("allowed_callers")
}

/// A 400 about the code-execution container (expired or unknown).
pub fn container_refused(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    b.contains("container") && !b.contains("allowed_callers")
}

/// The request without the stored container ids (a new container is made).
/// `None` when it had none.
pub fn without_container(req: &ModelRequest) -> Option<ModelRequest> {
    let mut out = req.clone();
    let mut changed = false;
    for m in out.messages.iter_mut().filter(|m| m.role == Role::Assistant) {
        for p in m.parts.iter_mut() {
            if let Part::Native { content: Value::Array(blocks), .. } = p {
                let n = blocks.len();
                blocks.retain(|b| !is_meta_block(b));
                changed |= blocks.len() != n;
            }
        }
    }
    changed.then_some(out)
}

/// Beta that lets a request ask for stale thinking blocks to be dropped.
pub const BINDING_BETA: &str = "thinking-binding-controls-2026-08-01";

/// Ask the API to drop, not reject, thinking blocks that no longer match the
/// conversation before them (`thinking.block_binding.prefix_mismatch_behavior`).
/// Only with adaptive thinking (the only shape that takes it). Returns whether
/// the body changed; the request then needs the [`BINDING_BETA`] header.
pub fn add_block_binding(body: &mut Value, style: ThinkingStyle) -> bool {
    let ThinkingStyle::Adaptive { can_disable, .. } = style else { return false };
    let binding = json!({"prefix_mismatch_behavior": "drop_block"});
    let has_effort = body.get("output_config").is_some();
    match body.get_mut("thinking") {
        Some(t) if t["type"] == "adaptive" => {
            t["block_binding"] = binding;
            true
        }
        Some(_) => false,
        // Effort "off" on a model that always thinks: the field was left out
        // (adaptive by default); spell it out to carry the binding.
        None if !can_disable && has_effort => {
            body["thinking"] = json!({"type": "adaptive", "block_binding": binding});
            true
        }
        None => false,
    }
}

/// A 400 about the binding controls themselves (endpoint or model without them).
pub fn binding_unsupported(body: &str) -> bool {
    !is_signature_error(body) && (body.contains("block_binding") || body.contains(BINDING_BETA))
}

/// A 400 refusing a thinking block from earlier in the conversation (its
/// signature no longer matches what came before it, or can't be read).
pub fn is_signature_error(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    b.contains("signature") && b.contains("thinking")
}

/// The request without any earlier reasoning: thinking parts and the thinking
/// blocks of verbatim copies removed. `None` when there was none to remove.
/// A 400 refusing an earlier hosted-tool result or a citation of one ("Invalid
/// `encrypted_content` in `search_result` block"): like thinking, the encrypted
/// results only stay valid in the conversation as it was when they came, so
/// an updated system prompt or tool list (a new Prism version) can void them.
pub fn is_server_block_error(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    b.contains("encrypted_content")
        || b.contains("encrypted_index")
        || (b.contains("invalid") && (b.contains("search_result") || b.contains("citation")))
}

/// The request without earlier hosted-tool blocks (calls and results) and the
/// citations pointing into them; the replies' text stays. `None` when there
/// was nothing to remove.
pub fn without_server_blocks(req: &ModelRequest) -> Option<ModelRequest> {
    let mut out = req.clone();
    let mut changed = false;
    for m in out.messages.iter_mut().filter(|m| m.role == Role::Assistant) {
        for p in m.parts.iter_mut() {
            let Part::Native { content: Value::Array(blocks), .. } = p else { continue };
            let n = blocks.len();
            blocks.retain(|b| !is_server_block(b));
            changed |= blocks.len() != n;
            for b in blocks.iter_mut() {
                if let Some(o) = b.as_object_mut() {
                    changed |= o.remove("citations").is_some();
                }
            }
        }
        // A copy left with nothing to send is rebuilt from the other parts.
        m.parts.retain(|p| !matches!(p, Part::Native { content: Value::Array(b), .. } if b.iter().all(is_meta_block)));
    }
    changed.then_some(out)
}

/// Which conversation a request belongs to (model + its first message).
fn conversation_key(req: &ModelRequest) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    req.model.hash(&mut h);
    serde_json::to_string(&req.messages.first()).unwrap_or_default().hash(&mut h);
    h.finish()
}

pub fn without_thinking(req: &ModelRequest) -> Option<ModelRequest> {
    let mut out = req.clone();
    let mut changed = false;
    for m in out.messages.iter_mut().filter(|m| m.role == Role::Assistant) {
        let before = m.parts.len();
        m.parts.retain(|p| !matches!(p, Part::Reasoning { .. }));
        changed |= m.parts.len() != before;
        for p in m.parts.iter_mut() {
            if let Part::Native { content: Value::Array(blocks), .. } = p {
                let n = blocks.len();
                blocks.retain(|b| !matches!(b.get("type").and_then(Value::as_str), Some("thinking" | "redacted_thinking")));
                changed |= blocks.len() != n;
            }
        }
        // A copy left with nothing in it is rebuilt from the other parts.
        m.parts.retain(|p| !matches!(p, Part::Native { content: Value::Array(b), .. } if b.iter().all(is_meta_block)));
    }
    changed.then_some(out)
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
    /// Host the stream comes from (stamped on [`StreamEvent::NativeBlock`]).
    origin: String,
    /// Each open block as received so far, plus its raw tool input JSON.
    raw: HashMap<u64, (Value, String)>,
    /// Completed blocks, emitted together once the message is complete.
    native: Vec<(u64, Value)>,
    /// The code-execution container the reply ran in (dynamic filtering).
    container: Option<String>,
}

/// A container id from a `container` field (`{"id": …}` or the bare id).
fn container_id(v: Option<&Value>) -> Option<String> {
    let v = v?;
    v.get("id").and_then(Value::as_str).or_else(|| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string)
}

impl AnthropicParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// A parser that also reports each complete block as received from `origin`.
    pub fn with_origin(origin: impl Into<String>) -> Self {
        Self { origin: origin.into(), ..Self::default() }
    }

    /// Fold a `content_block_delta` into the raw copy of block `idx`.
    fn raw_delta(&mut self, idx: u64, delta: &Value) {
        let Some((block, input)) = self.raw.get_mut(&idx) else { return };
        let s = |k: &str| delta.get(k).and_then(|t| t.as_str()).unwrap_or("");
        let mut append = |field: &str, add: &str| {
            let cur = block.get(field).and_then(|t| t.as_str()).unwrap_or("").to_string();
            block[field] = Value::String(cur + add);
        };
        match delta.get("type").and_then(|t| t.as_str()).unwrap_or("") {
            "text_delta" => append("text", s("text")),
            "thinking_delta" => append("thinking", s("thinking")),
            "signature_delta" => append("signature", s("signature")),
            "input_json_delta" => input.push_str(s("partial_json")),
            "citations_delta" => {
                if let Some(c) = delta.get("citation") {
                    if !block.get("citations").is_some_and(Value::is_array) {
                        block["citations"] = json!([]);
                    }
                    if let Some(a) = block["citations"].as_array_mut() {
                        a.push(c.clone());
                    }
                }
            }
            _ => {}
        }
    }

    /// Close the raw copy of block `idx`.
    fn raw_stop(&mut self, idx: u64) {
        let Some((mut block, input)) = self.raw.remove(&idx) else { return };
        if !input.trim().is_empty() {
            // Same rule as the parts: unparsable (truncated) input goes back as {}.
            block["input"] = serde_json::from_str::<Value>(&input)
                .ok()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
        }
        self.native.push((idx, block));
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
            if let Some(w) = cache_create {
                self.usage.cache_write_tokens = w;
            }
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
        "pause_turn" => StopReason::PauseTurn,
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
                if let Some(c) = container_id(v.get("message").and_then(|m| m.get("container"))) {
                    self.container = Some(c);
                }
                // Thinking blocks the API dropped (block binding): report them.
                let changes = v.get("message").and_then(|m| m.get("input_transformations")).and_then(Value::as_array);
                for t in changes.into_iter().flatten() {
                    if t.get("type").and_then(Value::as_str) == Some("thinking_dropped") {
                        let g = |k: &str| t.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                        out.push(StreamEvent::ThinkingDropped { reason: g("reason"), path: g("path") });
                    }
                }
            }
            "content_block_start" => {
                let idx = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0);
                let cb = v.get("content_block").cloned().unwrap_or(Value::Null);
                self.raw.insert(idx, (cb.clone(), String::new()));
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
                    // Only searches are shown; the code that filters them (dynamic
                    // filtering) stays in the stored copy.
                    "server_tool_use" if cb.get("name").and_then(Value::as_str).is_some_and(|n| n != "web_search") => Block::Other,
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
                            let id = format!("toolu_{}", common::short_id());
                            // The tool result answers the synthesized id: keep the copy in step.
                            if let Some((b, _)) = self.raw.get_mut(&idx) {
                                b["id"] = json!(id);
                            }
                            id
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
                self.raw_delta(idx, &delta);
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
                self.raw_stop(idx);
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
                let c = container_id(v.get("delta").and_then(|d| d.get("container"))).or_else(|| container_id(v.get("container")));
                if let Some(c) = c {
                    self.container = Some(c);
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
        // The verbatim copy only when every block arrived whole (and the caller
        // said where the stream came from: replay goes only to the same host).
        if open.is_empty() && self.raw.is_empty() && !self.origin.is_empty() {
            let mut native = std::mem::take(&mut self.native);
            native.sort_by_key(|(i, _)| *i);
            if let Some(id) = self.container.take() {
                native.push((u64::MAX, json!({"type": CONTAINER_BLOCK, "id": id})));
            }
            for (index, block) in native {
                out.push(StreamEvent::NativeBlock {
                    provider: NATIVE.into(),
                    origin: self.origin.clone(),
                    index,
                    block,
                });
            }
        }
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

/// [`parse_sse`] for a stream from `origin` (also reports the verbatim blocks).
pub fn parse_sse_from(body: &str, origin: &str) -> Result<Vec<StreamEvent>, ProviderError> {
    common::parse_sse_body(body, AnthropicParser::with_origin(origin))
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
    /// Models that refused the thinking block-binding controls.
    no_binding: std::sync::Mutex<std::collections::HashSet<String>>,
    /// Conversations whose earlier hosted-tool results were refused: sent
    /// without them from then on ([`conversation_key`]).
    no_server_replay: std::sync::Mutex<std::collections::HashSet<u64>>,
    /// Models that refused hosted search with dynamic filtering.
    basic_search: std::sync::Mutex<std::collections::HashSet<String>>,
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
            no_binding: std::sync::Mutex::new(Default::default()),
            no_server_replay: std::sync::Mutex::new(Default::default()),
            basic_search: std::sync::Mutex::new(Default::default()),
        }
    }

    async fn send_stream(
        &self,
        request: &ModelRequest,
        style: ThinkingStyle,
    ) -> Result<EventStream, ProviderError> {
        let host = host_of(&self.base_url);
        let mut body = build_request_body_with(request, &self.base_url, style);
        if self.basic_search.lock().map(|s| s.contains(&request.model)).unwrap_or(false) {
            use_basic_search(&mut body);
        }
        // On Anthropic's API, stale thinking is dropped instead of failing the request.
        let refused = self.no_binding.lock().map(|s| s.contains(&request.model)).unwrap_or(false);
        let binding = host.ends_with("anthropic.com") && !refused && add_block_binding(&mut body, style);
        let beta = binding.then(|| self.beta_header(BINDING_BETA));
        stream_with_retry(|| {
            let mut rb = self
                .request(&self.client, reqwest::Method::POST, "v1/messages")
                .header("accept", "text/event-stream")
                .json(&body);
            if let Some(b) = &beta {
                rb = rb.header("anthropic-beta", b);
            }
            let host = host.clone();
            async move {
                let resp = send_checked(rb).await?;
                Ok(drive_parser(
                    common::response_events(resp),
                    AnthropicParser::with_origin(host),
                ))
            }
        })
        .await
    }

    /// `anthropic-beta` value adding `beta` to any the provider's headers set.
    fn beta_header(&self, beta: &str) -> String {
        let mut all: Vec<String> = self
            .headers
            .get_all("anthropic-beta")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(',').map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect();
        if !all.iter().any(|b| b == beta) {
            all.push(beta.to_string());
        }
        all.join(",")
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
        let key = conversation_key(&request);
        let mut request = match self.no_server_replay.lock().map(|s| s.contains(&key)) {
            Ok(true) => without_server_blocks(&request).unwrap_or(request),
            _ => request,
        };
        let first = match self.send_stream(&request, style).await {
            // Hosted search with dynamic filtering refused (no programmatic tool
            // calling on this model): the plain search, remembered.
            Err(ProviderError::Http { status: 400, body }) if search_needs_direct(&body) && request.web_search => {
                let new = self.basic_search.lock().map(|mut s| s.insert(request.model.clone())).unwrap_or(false);
                if new {
                    tracing::warn!(provider = %self.id, model = %request.model, "dynamic web search refused; using the plain search");
                    self.send_stream(&request, style).await
                } else {
                    Err(ProviderError::Http { status: 400, body })
                }
            }
            // The turn's code-execution container is gone: go on in a new one.
            Err(ProviderError::Http { status: 400, body }) if container_refused(&body) => match without_container(&request) {
                Some(fresh) => {
                    tracing::warn!(provider = %self.id, model = %request.model, "container refused; resending without it");
                    self.send_stream(&fresh, style).await
                }
                None => Err(ProviderError::Http { status: 400, body }),
            },
            other => other,
        };
        // Earlier hosted-tool results no longer accepted: without them, for the
        // rest of this conversation.
        let first = match first {
            Err(ProviderError::Http { status: 400, body }) if is_server_block_error(&body) => match without_server_blocks(&request) {
                Some(stripped) => {
                    tracing::warn!(provider = %self.id, model = %request.model, "earlier hosted-tool results refused; resending without them");
                    if let Ok(mut s) = self.no_server_replay.lock() {
                        s.insert(key);
                    }
                    // Later fallbacks start from this one.
                    request = stripped;
                    self.send_stream(&request, style).await
                }
                None => Err(ProviderError::Http { status: 400, body }),
            },
            other => other,
        };
        let first = match first {
            // Model or endpoint without the block-binding controls: resend without, remember it.
            Err(ProviderError::Http { status: 400, body }) if binding_unsupported(&body) => {
                let known = self.no_binding.lock().map(|s| s.contains(&request.model)).unwrap_or(true);
                if known {
                    Err(ProviderError::Http { status: 400, body })
                } else {
                    tracing::warn!(provider = %self.id, model = %request.model, "thinking block binding refused; sending without it");
                    if let Ok(mut s) = self.no_binding.lock() {
                        s.insert(request.model.clone());
                    }
                    self.send_stream(&request, style).await
                }
            }
            other => other,
        };
        // Earlier reasoning refused (a proxy without the binding controls, or a
        // conversation edited before this version): send once more without it.
        let first = match first {
            Err(ProviderError::Http { status: 400, body }) if is_signature_error(&body) => match without_thinking(&request) {
                Some(stripped) => {
                    tracing::warn!(provider = %self.id, model = %request.model, "earlier thinking refused; resending without it");
                    self.send_stream(&stripped, style).await
                }
                None => Err(ProviderError::Http { status: 400, body }),
            },
            other => other,
        };
        match first {
            // The endpoint told us the other thinking shape is required: resend once, remember it.
            Err(ProviderError::Http { status: 400, body }) if request.effort.is_some() => {
                match style_from_error(&body, style) {
                    Some(next) => {
                        tracing::warn!(provider = %self.id, model = %request.model, ?next, "switching thinking request shape after 400");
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

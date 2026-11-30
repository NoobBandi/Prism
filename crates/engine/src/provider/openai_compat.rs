//! OpenAI Chat Completions compatible adapter (OpenAI, DashScope compatible-mode,
//! DeepSeek, OpenRouter, Ollama, LM Studio, vLLM ...).
//!
//! `base_url` includes `/v1`; we append `/chat/completions` and `/models`.
//!
//! ## Effort mapping (decided by host, then model name)
//!
//! | host                         | parameter(s)                                                        |
//! |------------------------------|---------------------------------------------------------------------|
//! | DashScope (`aliyuncs.com`, `dashscope`) | `enable_thinking` (false for `Off`) + `thinking_budget` (Low 1024 / Medium 8192 / High 32768) |
//! | `api.openai.com` (reasoning models only: o1/o3/o4/gpt-5/gpt-oss) | `reasoning_effort` low/medium/high; `Off` → `minimal` (gpt-5) / `none` (gpt-5.x) / omitted (o-series) |
//! | `openrouter.ai`              | `reasoning: {effort}`; `Off` → `reasoning: {enabled: false}`        |
//! | `api.deepseek.com`           | `thinking: {type: enabled|disabled}`                                |
//! | anything else (vLLM, Ollama, LM Studio ...) | `reasoning_effort` only when the model id is clearly an OpenAI-style reasoning model (o1/o3/o4/gpt-5/gpt-oss); otherwise nothing |
//!
//! `effort: None` in the request never sends any reasoning parameter.
//!
//! Reasoning output is read from `delta.reasoning_content` (DashScope/Qwen,
//! DeepSeek, vLLM) and `delta.reasoning` (OpenRouter, Ollama).

use std::collections::BTreeMap;

use async_trait::async_trait;
use prism_config::ProviderConfig;
use prism_protocol::{Effort, Message, ModelInfo, ModelRequest, Part, ReasoningCaps, Role, StopReason, StreamEvent, Usage};
use reqwest::header::HeaderMap;
use serde_json::{json, Map, Value};

use super::common::{
    self, drive_parser, host_of, in_stream_error, join_url, send_checked, short_id, stream_with_retry,
    tool_args_string, SseEvent, SseParser,
};
use super::{EventStream, Provider, ProviderError};

/// Which API flavour a base URL points at (drives effort / token-limit params).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompatHost {
    DashScope,
    OpenAi,
    OpenRouter,
    DeepSeek,
    Other,
}

impl CompatHost {
    pub fn detect(base_url: &str) -> Self {
        let h = host_of(base_url);
        if h.ends_with("aliyuncs.com") || h.contains("dashscope") {
            CompatHost::DashScope
        } else if h == "api.openai.com" {
            CompatHost::OpenAi
        } else if h.ends_with("openrouter.ai") {
            CompatHost::OpenRouter
        } else if h.ends_with("deepseek.com") {
            CompatHost::DeepSeek
        } else {
            CompatHost::Other
        }
    }
}

/// Bare model id without a `vendor/` prefix, lowercased.
fn bare_model(model: &str) -> String {
    model.rsplit('/').next().unwrap_or(model).to_ascii_lowercase()
}

/// OpenAI-style reasoning model (accepts `reasoning_effort`).
fn is_openai_reasoning_model(model: &str) -> bool {
    let m = bare_model(model);
    m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4") || m.starts_with("gpt-5") || m.starts_with("gpt-oss")
}

fn effort_str(e: Effort) -> &'static str {
    e.as_api_str()
}

/// DashScope `thinking_budget` per effort level (used when the model has no
/// graded `reasoning_effort` levels in the catalog).
pub fn dashscope_thinking_budget(e: Effort) -> Option<u32> {
    match e {
        Effort::Off => None,
        Effort::Minimal => Some(512),
        Effort::Low => Some(1024),
        Effort::Medium => Some(8192),
        Effort::High => Some(32768),
        Effort::XHigh => Some(65536),
        Effort::Max => Some(131072),
    }
}

/// The model offers graded effort levels (not just on/off or a budget).
fn has_graded_levels(caps: Option<&ReasoningCaps>) -> bool {
    caps.is_some_and(|c| c.levels.iter().filter(|e| **e != Effort::Off).count() > 1)
}

fn apply_effort(body: &mut Map<String, Value>, host: CompatHost, model: &str, effort: Option<Effort>, caps: Option<&ReasoningCaps>) {
    let Some(effort) = effort else { return };
    match host {
        CompatHost::DashScope => {
            body.insert("enable_thinking".into(), json!(effort != Effort::Off));
            if effort == Effort::Off {
                return;
            }
            // DashScope accepts reasoning_effort none…max (verified); prefer it when
            // the catalog lists graded levels for this model, else a token budget.
            if has_graded_levels(caps) {
                body.insert("reasoning_effort".into(), json!(effort_str(effort)));
            } else {
                let b = dashscope_thinking_budget(effort).map(|b| caps.and_then(|c| c.budget_max).map_or(b, |m| b.min(m)));
                if let Some(b) = b {
                    body.insert("thinking_budget".into(), json!(b));
                }
            }
        }
        CompatHost::OpenRouter => {
            let r = if effort == Effort::Off { json!({"enabled": false}) } else { json!({"effort": effort_str(effort)}) };
            body.insert("reasoning".into(), r);
        }
        CompatHost::DeepSeek => {
            let t = if effort == Effort::Off { "disabled" } else { "enabled" };
            body.insert("thinking".into(), json!({"type": t}));
        }
        CompatHost::OpenAi | CompatHost::Other => {
            if !is_openai_reasoning_model(model) {
                return;
            }
            let m = bare_model(model);
            let v = match effort {
                // Engine already snapped to the catalog's levels when it had them.
                e if caps.is_some_and(|c| c.levels.contains(&e)) => Some(effort_str(e)),
                Effort::Off if m.starts_with("gpt-5.") => Some("none"),
                Effort::Off if m.starts_with("gpt-5") => Some("minimal"),
                Effort::Off => None,
                Effort::Minimal if m.starts_with("gpt-5") && !m.starts_with("gpt-5.") => Some("minimal"),
                Effort::Minimal => Some("low"),
                Effort::XHigh if m.starts_with("gpt-5.") => Some("xhigh"),
                Effort::XHigh | Effort::Max => Some("high"),
                e => Some(effort_str(e)),
            };
            if let Some(v) = v {
                body.insert("reasoning_effort".into(), json!(v));
            }
        }
    }
}

fn data_url(mime: &str, data: &str) -> String {
    format!("data:{mime};base64,{data}")
}

/// Convert neutral messages to Chat Completions `messages`.
pub fn convert_messages(system: Option<&str>, messages: &[Message]) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(s) = system.filter(|s| !s.is_empty()) {
        out.push(json!({"role": "system", "content": s}));
    }
    for m in messages {
        match m.role {
            Role::System => {
                let t = m.text();
                if !t.is_empty() {
                    out.push(json!({"role": "system", "content": t}));
                }
            }
            Role::Assistant => {
                let text = m.text();
                let calls: Vec<Value> = m
                    .tool_calls()
                    .map(|(id, name, args)| {
                        json!({"id": id, "type": "function", "function": {"name": name, "arguments": tool_args_string(args)}})
                    })
                    .collect();
                if text.is_empty() && calls.is_empty() {
                    continue; // e.g. reasoning-only message: nothing to send
                }
                let mut msg = Map::new();
                msg.insert("role".into(), json!("assistant"));
                msg.insert("content".into(), if text.is_empty() { Value::Null } else { json!(text) });
                if !calls.is_empty() {
                    msg.insert("tool_calls".into(), Value::Array(calls));
                }
                out.push(Value::Object(msg));
            }
            Role::User | Role::Tool => {
                // Tool results become one `role:"tool"` message each.
                for p in &m.parts {
                    if let Part::ToolResult { call_id, content, is_error } = p {
                        let content = if *is_error && !content.starts_with("Error") {
                            format!("Error: {content}")
                        } else {
                            content.clone()
                        };
                        out.push(json!({"role": "tool", "tool_call_id": call_id, "content": content}));
                    }
                }
                // Remaining user-visible content (text / images) as a user message.
                let has_image = m.parts.iter().any(|p| matches!(p, Part::Image { .. }));
                if has_image {
                    let content: Vec<Value> = m
                        .parts
                        .iter()
                        .filter_map(|p| match p {
                            Part::Text { text } => Some(json!({"type": "text", "text": text})),
                            Part::Image { mime, data } => {
                                Some(json!({"type": "image_url", "image_url": {"url": data_url(mime, data)}}))
                            }
                            _ => None,
                        })
                        .collect();
                    out.push(json!({"role": "user", "content": content}));
                } else {
                    let t = m.text();
                    if !t.is_empty() {
                        out.push(json!({"role": "user", "content": t}));
                    }
                }
            }
        }
    }
    out
}

/// Build the full streaming request body for `base_url`.
pub fn build_request_body(req: &ModelRequest, base_url: &str) -> Value {
    let host = CompatHost::detect(base_url);
    let mut body = Map::new();
    body.insert("model".into(), json!(req.model));
    body.insert("messages".into(), Value::Array(convert_messages(req.system.as_deref(), &req.messages)));
    body.insert("stream".into(), json!(true));
    body.insert("stream_options".into(), json!({"include_usage": true}));
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.parameters}})
            })
            .collect();
        body.insert("tools".into(), Value::Array(tools));
    }
    if let Some(n) = req.max_output_tokens {
        // OpenAI deprecated `max_tokens` (rejected by reasoning models); others still expect it.
        let key = if host == CompatHost::OpenAi { "max_completion_tokens" } else { "max_tokens" };
        body.insert(key.into(), json!(n));
    }
    if let Some(t) = req.temperature {
        body.insert("temperature".into(), json!(t));
    }
    apply_effort(&mut body, host, &req.model, req.effort, req.reasoning.as_ref());
    Value::Object(body)
}

pub(crate) fn parse_usage(u: &Value) -> Usage {
    let g = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    let mut usage = Usage {
        input_tokens: g(u, "prompt_tokens"),
        output_tokens: g(u, "completion_tokens"),
        cached_input_tokens: 0,
        reasoning_tokens: 0,
    };
    if let Some(d) = u.get("prompt_tokens_details") {
        usage.cached_input_tokens = g(d, "cached_tokens");
    }
    if usage.cached_input_tokens == 0 {
        usage.cached_input_tokens = g(u, "prompt_cache_hit_tokens"); // DeepSeek
    }
    if let Some(d) = u.get("completion_tokens_details") {
        usage.reasoning_tokens = g(d, "reasoning_tokens");
    }
    usage
}

#[derive(Debug, Default)]
struct CallState {
    id: String,
    name: String,
    started: bool,
    ended: bool,
    pending_args: String,
}

/// Streaming parser for Chat Completions chunks.
#[derive(Debug, Default)]
pub struct OpenAiCompatParser {
    calls: BTreeMap<u64, CallState>,
    /// remap of API index → our slot (handles providers reusing index 0 for several calls)
    slot_of: BTreeMap<u64, u64>,
    next_slot: u64,
    finish: Option<StopReason>,
    usage: Option<Usage>,
    saw_done: bool,
    any_tool_call: bool,
}

impl OpenAiCompatParser {
    pub fn new() -> Self {
        Self::default()
    }

    fn end_calls(&mut self, out: &mut Vec<StreamEvent>) {
        for c in self.calls.values_mut() {
            if !c.started && !c.pending_args.is_empty() {
                // Never got a name: surface it anyway so the agent can report an error.
                if c.id.is_empty() {
                    c.id = format!("call_{}", short_id());
                }
                out.push(StreamEvent::ToolCallStart { id: c.id.clone(), name: c.name.clone() });
                out.push(StreamEvent::ToolCallArgsDelta { id: c.id.clone(), delta: std::mem::take(&mut c.pending_args) });
                c.started = true;
            }
            if c.started && !c.ended {
                out.push(StreamEvent::ToolCallEnd { id: c.id.clone() });
                c.ended = true;
            }
        }
    }

    fn on_tool_delta(&mut self, pos: usize, tc: &Value, out: &mut Vec<StreamEvent>) {
        let api_index = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(pos as u64);
        let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let func = tc.get("function");
        let name = func.and_then(|f| f.get("name")).and_then(|v| v.as_str()).unwrap_or("");
        let args = func.and_then(|f| f.get("arguments")).and_then(|v| v.as_str()).unwrap_or("");

        let mut slot = match self.slot_of.get(&api_index) {
            Some(s) => *s,
            None => {
                let s = self.next_slot;
                self.next_slot += 1;
                self.slot_of.insert(api_index, s);
                s
            }
        };
        // A new, different id at an index already in use starts a new call.
        if !id.is_empty() {
            if let Some(c) = self.calls.get(&slot) {
                if !c.id.is_empty() && c.id != id {
                    slot = self.next_slot;
                    self.next_slot += 1;
                    self.slot_of.insert(api_index, slot);
                }
            }
        }
        let c = self.calls.entry(slot).or_default();
        if c.id.is_empty() && !id.is_empty() {
            c.id = id.to_string();
        }
        if c.name.is_empty() && !name.is_empty() {
            c.name = name.to_string();
        }
        if !c.started && !c.name.is_empty() {
            if c.id.is_empty() {
                c.id = format!("call_{}", short_id());
            }
            c.started = true;
            self.any_tool_call = true;
            out.push(StreamEvent::ToolCallStart { id: c.id.clone(), name: c.name.clone() });
            if !c.pending_args.is_empty() {
                out.push(StreamEvent::ToolCallArgsDelta { id: c.id.clone(), delta: std::mem::take(&mut c.pending_args) });
            }
        }
        if !args.is_empty() {
            if c.started {
                out.push(StreamEvent::ToolCallArgsDelta { id: c.id.clone(), delta: args.to_string() });
            } else {
                c.pending_args.push_str(args);
            }
        }
    }
}

fn map_finish(reason: &str) -> StopReason {
    match reason {
        "stop" | "end_turn" | "eos" => StopReason::EndTurn,
        "tool_calls" | "function_call" | "tool_use" => StopReason::ToolUse,
        "length" | "max_tokens" => StopReason::MaxTokens,
        "content_filter" | "sensitive" => StopReason::ContentFilter,
        _ => StopReason::Other,
    }
}

impl SseParser for OpenAiCompatParser {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        let data = ev.data.trim();
        if data.is_empty() {
            return Ok(());
        }
        if data == "[DONE]" {
            self.saw_done = true;
            return Ok(());
        }
        let v: Value = serde_json::from_str(data).map_err(|e| ProviderError::Decode(format!("{e}: {data}")))?;
        if v.get("error").is_some_and(|e| !e.is_null()) {
            return Err(in_stream_error(&v));
        }
        if let Some(choices) = v.get("choices").and_then(|c| c.as_array()) {
            for choice in choices {
                // We only request one choice; ignore others defensively.
                if choice.get("index").and_then(|i| i.as_u64()).unwrap_or(0) != 0 {
                    continue;
                }
                if let Some(delta) = choice.get("delta") {
                    for key in ["reasoning_content", "reasoning"] {
                        if let Some(t) = delta.get(key).and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.push(StreamEvent::ReasoningDelta { text: t.to_string() });
                            }
                        }
                    }
                    if let Some(t) = delta.get("content").and_then(|x| x.as_str()) {
                        if !t.is_empty() {
                            out.push(StreamEvent::TextDelta { text: t.to_string() });
                        }
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(|x| x.as_array()) {
                        for (pos, tc) in tcs.iter().enumerate() {
                            self.on_tool_delta(pos, tc, out);
                        }
                    }
                }
                if let Some(fr) = choice.get("finish_reason").and_then(|x| x.as_str()) {
                    if !fr.is_empty() {
                        self.finish = Some(map_finish(fr));
                        self.end_calls(out);
                    }
                }
            }
        }
        if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
            self.usage = Some(parse_usage(u));
        }
        Ok(())
    }

    fn is_finished(&self) -> bool {
        self.saw_done
    }

    fn finish(&mut self, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        if !self.saw_done && self.finish.is_none() {
            return Err(ProviderError::Network("stream ended before completion".into()));
        }
        self.end_calls(out);
        if let Some(u) = self.usage.take() {
            out.push(StreamEvent::Usage { usage: u });
        }
        let mut stop = self.finish.unwrap_or(StopReason::EndTurn);
        // Some servers (Ollama, older vLLM) report "stop" even when calling tools.
        if self.any_tool_call && stop == StopReason::EndTurn {
            stop = StopReason::ToolUse;
        }
        out.push(StreamEvent::Done { stop_reason: stop });
        Ok(())
    }
}

/// Parse a full recorded SSE body (fixtures / debugging).
pub fn parse_sse(body: &str) -> Result<Vec<StreamEvent>, ProviderError> {
    common::parse_sse_body(body, OpenAiCompatParser::new())
}

/// Parse a `GET /models` response.
pub fn parse_models(provider_id: &str, v: &Value) -> Vec<ModelInfo> {
    let list = v.get("data").or_else(|| v.get("models")).and_then(|d| d.as_array()).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|m| {
            let id = m.get("id").and_then(|x| x.as_str())?.to_string();
            let ctx = ["context_length", "max_model_len", "context_window"]
                .iter()
                .find_map(|k| m.get(*k).and_then(|x| x.as_u64()));
            // OpenRouter-style pricing: USD per token as strings.
            let price = |k: &str| {
                m.get("pricing")
                    .and_then(|p| p.get(k))
                    .and_then(|x| x.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| x.as_f64()))
                    .map(|p| p * 1_000_000.0)
            };
            Some(ModelInfo {
                id,
                name: m.get("name").and_then(|x| x.as_str()).map(|s| s.to_string()),
                provider_id: Some(provider_id.to_string()),
                context_window: ctx,
                input_price_per_mtok: price("prompt"),
                output_price_per_mtok: price("completion"),
                ..Default::default()
            })
        })
        .collect()
}

pub(crate) fn pinned_models(provider_id: &str, pinned: &[String]) -> Vec<ModelInfo> {
    pinned
        .iter()
        .map(|m| ModelInfo { id: m.clone(), provider_id: Some(provider_id.to_string()), ..Default::default() })
        .collect()
}

/// Append pinned models that the endpoint did not report.
pub(crate) fn merge_pinned(provider_id: &str, mut list: Vec<ModelInfo>, pinned: &[String]) -> Vec<ModelInfo> {
    for p in pinned {
        if !list.iter().any(|m| &m.id == p) {
            list.push(ModelInfo { id: p.clone(), provider_id: Some(provider_id.to_string()), ..Default::default() });
        }
    }
    list
}

pub struct OpenAiCompatProvider {
    id: String,
    base_url: String,
    api_key: Option<String>,
    headers: HeaderMap,
    pinned: Vec<String>,
    client: reqwest::Client,
}

impl OpenAiCompatProvider {
    pub fn new(id: &str, cfg: &ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            id: id.to_string(),
            base_url: cfg.base_url.clone(),
            api_key: api_key.filter(|k| !k.is_empty()),
            headers: common::extra_headers(&cfg.headers),
            pinned: cfg.models.clone(),
            client: common::http_client(),
        }
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let mut rb = self.client.request(method, join_url(&self.base_url, path)).headers(self.headers.clone());
        if let Some(k) = &self.api_key {
            rb = rb.bearer_auth(k);
        }
        rb
    }
}

#[async_trait]
impl Provider for OpenAiCompatProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn stream(&self, request: ModelRequest) -> Result<EventStream, ProviderError> {
        let body = build_request_body(&request, &self.base_url);
        stream_with_retry(|| {
            let rb = self.request(reqwest::Method::POST, "chat/completions").header("accept", "text/event-stream").json(&body);
            async move {
                let resp = send_checked(rb).await?;
                Ok(drive_parser(common::response_events(resp), OpenAiCompatParser::new()))
            }
        })
        .await
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError> {
        let res = async {
            let resp = send_checked(self.request(reqwest::Method::GET, "models")).await?;
            let v: Value = resp.json().await.map_err(|e| ProviderError::Decode(e.to_string()))?;
            Ok::<_, ProviderError>(parse_models(&self.id, &v))
        }
        .await;
        match res {
            Ok(list) => Ok(merge_pinned(&self.id, list, &self.pinned)),
            Err(e @ ProviderError::Auth { .. }) => Err(e),
            Err(e) if !self.pinned.is_empty() => {
                tracing::warn!(provider = %self.id, error = %e, "list_models failed; using pinned models");
                Ok(pinned_models(&self.id, &self.pinned))
            }
            Err(e) => Err(e),
        }
    }
}

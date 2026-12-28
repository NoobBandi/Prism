//! OpenAI Chat Completions compatible adapter (OpenAI, DashScope compatible-mode,
//! DeepSeek, OpenRouter, Ollama, LM Studio, vLLM ...).
//!
//! The adapter receives the request base (`…/v1`) and appends
//! `/chat/completions` and `/models`.
//!
//! ## Reasoning parameters (no host sniffing)
//! The request field comes from the preset's `quirks.reasoning_param`
//! ([`CompatOptions`]); whether the model takes one at all comes from its
//! reasoning capabilities (models.dev v2 / server metadata, `ModelRequest.reasoning`):
//!
//! | `reasoning_param` | sent |
//! |---|---|
//! | `reasoning_effort` (default) | `reasoning_effort: <level>` — only when the model's capabilities list reasoning levels |
//! | `reasoning_object` (OpenRouter) | `reasoning: {effort}`; `Off` → `reasoning: {enabled:false}` |
//! | `thinking_type` (DeepSeek, GLM) | `thinking: {type: enabled \| disabled}` |
//! | `enable_thinking` (DashScope, SiliconFlow) | `enable_thinking` + `reasoning_effort` (graded levels) or `thinking_budget` |
//! | `none` | nothing |
//!
//! `effort: None` in the request never sends any reasoning parameter.
//! `max_tokens` vs `max_completion_tokens` comes from the model's
//! `compat.max_tokens_field`, else the preset quirk, else `max_tokens`.
//!
//! ## Reasoning output and round-trip
//! - Reasoning text is read from `delta.reasoning_content`, `delta.reasoning`
//!   and `<think>…</think>` at the start of `content` (local R1-style models).
//! - `reasoning_content` is sent back on assistant messages when the model's
//!   `compat.reasoning_field` or the preset's `reasoning_echo` says so
//!   (DeepSeek thinking mode with tools answers 400 otherwise).
//! - OpenRouter `reasoning_details` are merged per index and stored as a
//!   signature `"openrouter:" + JSON`; sent back verbatim, in order.
//! - Gemini 3 thought signatures (`extra_content.google.thought_signature` on
//!   tool calls or the message) are stored as `"gemini:" + sig` and re-attached
//!   to the following tool call (or the message) when sent back.
//!
//! ## Tool-call streaming
//! Fragments are assembled by `index`, else by `id`, else by position in the
//! chunk; a whole call in one chunk (Ollama) is accepted.
//!
//! ## Sampling parameters
//! Only the ones set are sent, and only those the endpoint takes
//! ([`SamplingRules`], from the preset's `quirks.sampling`):
//!
//! | field | sent to |
//! |---|---|
//! | `temperature`, `top_p` | every endpoint, except OpenAI's reasoning models (o-series, gpt-5…, which reject them) |
//! | `presence_penalty`, `frequency_penalty` | every endpoint, except OpenAI's and xAI's reasoning models and presets that list them in `drop` (Cerebras) |
//! | `seed` | every endpoint (`random_seed` on Mistral) |
//! | `top_k`, `min_p`, `repetition_penalty` | self-hosted servers (vLLM, Ollama, LM Studio …), custom endpoints and presets that list them (OpenRouter, DashScope, Together …); `repeat_penalty` on Ollama, LM Studio and llama.cpp |
//!
//! ## Continuing a cut-off reply
//! vLLM continues the final assistant message (`continue_final_message:
//! true`, `add_generation_prompt: false`); the engine asks for that only when
//! [`Provider::continues_final_message`] says so, else it adds a short user
//! nudge after the partial reply.
//!
//! ## `stream_options`
//! `stream_options.include_usage` is sent unless the preset says otherwise;
//! when an endpoint rejects it with a 400 (some Azure deployments) the request
//! is resent without it and the provider remembers that for the process.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Mutex, OnceLock};

use async_trait::async_trait;
use prism_config::{ProviderConfig, ReasoningParam};
use prism_protocol::{
    Effort, Message, ModelInfo, ModelRequest, Part, ReasoningCaps, Role, StopReason, StreamEvent,
    Usage,
};
use reqwest::header::HeaderMap;
use serde_json::{json, Map, Value};

use super::common::{
    self, drive_parser, in_stream_error, join_url, send_checked, short_id, stream_with_retry,
    tool_args_string, CallIds, SseEvent, SseParser, GEMINI_SIG_PREFIX, OPENROUTER_DETAILS_PREFIX,
};
use super::{EventStream, Provider, ProviderError};

/// Which sampling fields an endpoint takes (see the module notes).
#[derive(Debug, Clone, PartialEq)]
pub struct SamplingRules {
    /// Extra fields it takes: `top_k`, `min_p`, `repetition_penalty`.
    pub extras: Vec<String>,
    /// Standard fields it rejects.
    pub drop: Vec<String>,
    pub seed_field: String,
    pub repetition_field: String,
    /// OpenAI's own API (or Azure OpenAI): reasoning models reject
    /// `temperature`, `top_p` and the penalties.
    pub openai: bool,
    /// xAI: reasoning models reject the penalties.
    pub xai: bool,
}

/// The extra sampling fields self-hosted servers and custom endpoints take.
pub const SAMPLING_EXTRAS: [&str; 3] = ["top_k", "min_p", "repetition_penalty"];

impl Default for SamplingRules {
    /// A custom endpoint: every field, standard names.
    fn default() -> Self {
        Self {
            extras: SAMPLING_EXTRAS.iter().map(|s| s.to_string()).collect(),
            drop: vec![],
            seed_field: "seed".into(),
            repetition_field: "repetition_penalty".into(),
            openai: false,
            xai: false,
        }
    }
}

impl SamplingRules {
    pub fn from_config(cfg: &ProviderConfig) -> Self {
        let q = cfg.effective_quirks().sampling.unwrap_or_default();
        let host = common::host_of(&cfg.base_url);
        let preset = cfg.preset.as_deref().unwrap_or("");
        let generic = cfg.server.is_some() || cfg.preset.is_none();
        let extras = match q.extras {
            Some(list) => list,
            None if generic => Self::default().extras,
            None => vec![],
        };
        Self {
            extras,
            drop: q.drop,
            seed_field: q.seed_field.unwrap_or_else(|| "seed".into()),
            repetition_field: q.repetition_field.unwrap_or_else(|| "repetition_penalty".into()),
            openai: matches!(preset, "openai" | "azure-openai") || host == "api.openai.com" || host.ends_with(".openai.azure.com"),
            xai: preset == "xai" || host == "api.x.ai",
        }
    }

    /// OpenAI's own API only: just the standard fields.
    pub fn openai() -> Self {
        Self { extras: vec![], openai: true, ..Self::default() }
    }
}

/// Per-provider request options (from the preset quirks + config overrides).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CompatOptions {
    pub reasoning_param: Option<ReasoningParam>,
    pub max_tokens_field: Option<String>,
    pub reasoning_echo: Option<String>,
    /// Send `stream_options.include_usage` (default true).
    pub stream_usage: bool,
    pub sampling: SamplingRules,
    /// The server continues a final assistant message (vLLM).
    pub continue_final: bool,
    /// OpenRouter: conversations are named and their prompt cache is marked
    /// (see [`mark_cache`]).
    pub openrouter: bool,
    /// The tool call ids this service takes, when it is known to be picky.
    pub call_ids: Option<CallIds>,
    /// Web tools the server runs itself, by `type` (`[providers.*] web_tools`).
    pub web_tools: Vec<String>,
}

fn call_ids(cfg: &ProviderConfig) -> Option<CallIds> {
    let host = common::host_of(&cfg.base_url);
    if SamplingRules::from_config(cfg).openai {
        Some(CallIds::OPENAI_CHAT)
    } else if cfg.preset.as_deref() == Some("mistral") || host.ends_with("mistral.ai") {
        Some(CallIds::Nine)
    } else {
        None
    }
}

impl CompatOptions {
    /// The rule for this request: on OpenRouter it depends on the model.
    fn call_ids_for(&self, model: &str) -> Option<CallIds> {
        if !self.openrouter {
            return self.call_ids;
        }
        match model.trim_start_matches('~').split_once('/')?.0 {
            "anthropic" => Some(CallIds::CLAUDE),
            "openai" => Some(CallIds::OPENAI_CHAT),
            "mistralai" => Some(CallIds::Nine),
            _ => None,
        }
    }

    pub fn new() -> Self {
        Self {
            stream_usage: true,
            ..Default::default()
        }
    }

    pub fn from_config(cfg: &ProviderConfig) -> Self {
        let q = cfg.effective_quirks();
        Self {
            reasoning_param: q.reasoning_param,
            max_tokens_field: q.max_tokens_field,
            reasoning_echo: q.reasoning_echo,
            stream_usage: q.stream_usage.unwrap_or(true),
            sampling: SamplingRules::from_config(cfg),
            continue_final: cfg.server.as_deref() == Some("vllm") && cfg.location != Some(prism_config::Location::Cloud),
            call_ids: call_ids(cfg),
            web_tools: cfg.web_tools.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect(),
            openrouter: cfg.preset.as_deref() == Some("openrouter") || common::host_of(&cfg.base_url).ends_with("openrouter.ai"),
        }
    }

    pub fn with_sampling(mut self, rules: SamplingRules) -> Self {
        self.sampling = rules;
        self
    }

    pub fn with_param(mut self, p: ReasoningParam) -> Self {
        self.reasoning_param = Some(p);
        self
    }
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

fn apply_effort(
    body: &mut Map<String, Value>,
    opts: &CompatOptions,
    effort: Option<Effort>,
    caps: Option<&ReasoningCaps>,
) {
    let Some(effort) = effort else { return };
    // A model known to have no reasoning controls gets nothing.
    if caps.is_some_and(|c| c.levels.is_empty() && !c.budget) {
        return;
    }
    match opts
        .reasoning_param
        .unwrap_or(ReasoningParam::ReasoningEffort)
    {
        ReasoningParam::None => {}
        ReasoningParam::EnableThinking => {
            body.insert("enable_thinking".into(), json!(effort != Effort::Off));
            if effort == Effort::Off {
                return;
            }
            if has_graded_levels(caps) {
                body.insert("reasoning_effort".into(), json!(effort_str(effort)));
            } else if let Some(b) = dashscope_thinking_budget(effort)
                .map(|b| caps.and_then(|c| c.budget_max).map_or(b, |m| b.min(m)))
            {
                body.insert("thinking_budget".into(), json!(b));
            }
        }
        ReasoningParam::ReasoningObject => {
            let r = if effort == Effort::Off {
                json!({"enabled": false})
            } else {
                json!({"effort": effort_str(effort)})
            };
            body.insert("reasoning".into(), r);
        }
        ReasoningParam::ThinkingType => {
            let t = if effort == Effort::Off {
                "disabled"
            } else {
                "enabled"
            };
            body.insert("thinking".into(), json!({"type": t}));
        }
        ReasoningParam::ReasoningEffort => {
            // Only when the model is known to take a reasoning level; the
            // engine already snapped `effort` to one of its levels.
            let Some(caps) = caps else { return };
            if caps.levels.contains(&effort) {
                body.insert("reasoning_effort".into(), json!(effort_str(effort)));
            }
        }
    }
}

fn data_url(mime: &str, data: &str) -> String {
    format!("data:{mime};base64,{data}")
}

/// Merge OpenRouter `reasoning_details` arrays from several signatures.
fn openrouter_details(m: &Message) -> Vec<Value> {
    let mut out = Vec::new();
    for p in &m.parts {
        if let Part::Reasoning {
            signature: Some(sig),
            ..
        } = p
        {
            if let Some(json_text) = sig.strip_prefix(OPENROUTER_DETAILS_PREFIX) {
                if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(json_text) {
                    out.extend(items);
                }
            }
        }
    }
    out
}

fn reasoning_text(m: &Message) -> String {
    m.parts
        .iter()
        .filter_map(|p| match p {
            Part::Reasoning { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("")
}

/// Convert neutral messages to Chat Completions `messages`. `echo` names the
/// field reasoning text is sent back in (`reasoning_content`), if any.
pub fn convert_messages(
    system: Option<&str>,
    messages: &[Message],
    echo: Option<&str>,
) -> Vec<Value> {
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
                // Tool calls, each with the Gemini thought signature that preceded it.
                let mut calls: Vec<Value> = Vec::new();
                let mut pending_sig: Option<String> = None;
                for p in &m.parts {
                    match p {
                        Part::Reasoning {
                            signature: Some(sig),
                            ..
                        } => {
                            if let Some(s) = sig.strip_prefix(GEMINI_SIG_PREFIX) {
                                pending_sig = Some(s.to_string());
                            }
                        }
                        Part::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            let mut call = json!({"id": id, "type": "function", "function": {"name": name, "arguments": tool_args_string(arguments)}});
                            if let Some(s) = pending_sig.take() {
                                call["extra_content"] = json!({"google": {"thought_signature": s}});
                            }
                            calls.push(call);
                        }
                        _ => {}
                    }
                }
                if text.is_empty() && calls.is_empty() {
                    continue; // e.g. reasoning-only message: nothing to send
                }
                let mut msg = Map::new();
                msg.insert("role".into(), json!("assistant"));
                msg.insert(
                    "content".into(),
                    if text.is_empty() {
                        Value::Null
                    } else {
                        json!(text)
                    },
                );
                if !calls.is_empty() {
                    msg.insert("tool_calls".into(), Value::Array(calls));
                }
                if let Some(s) = pending_sig {
                    msg.insert(
                        "extra_content".into(),
                        json!({"google": {"thought_signature": s}}),
                    );
                }
                if echo == Some("reasoning_content") {
                    let r = reasoning_text(m);
                    if !r.is_empty() {
                        msg.insert("reasoning_content".into(), json!(r));
                    }
                }
                let details = openrouter_details(m);
                if !details.is_empty() {
                    msg.insert("reasoning_details".into(), Value::Array(details));
                }
                out.push(Value::Object(msg));
            }
            Role::User | Role::Tool => {
                // Tool results become one `role:"tool"` message each.
                for p in &m.parts {
                    if let Part::ToolResult {
                        call_id,
                        content,
                        is_error,
                    } = p
                    {
                        let content = if *is_error && !content.starts_with("Error") {
                            format!("Error: {content}")
                        } else {
                            content.clone()
                        };
                        out.push(
                            json!({"role": "tool", "tool_call_id": call_id, "content": content}),
                        );
                    }
                }
                // Remaining user-visible content (text / images) as a user message.
                let has_image = m.parts.iter().any(|p| matches!(p, Part::Image { .. }));
                if has_image {
                    let content: Vec<Value> = m
                        .parts
                        .iter()
                        .filter_map(|p| match p {
                            // Some servers reject empty text parts (image-only messages).
                            Part::Text { text } if !text.is_empty() => Some(json!({"type": "text", "text": text})),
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

/// Build the full streaming request body.
pub fn build_request_body(req: &ModelRequest, opts: &CompatOptions) -> Value {
    let compat = req.compat.clone().unwrap_or_default();
    let echo = compat
        .reasoning_field
        .as_deref()
        .or(opts.reasoning_echo.as_deref());
    let mut body = Map::new();
    body.insert("model".into(), json!(req.model));
    let history = match opts.call_ids_for(&req.model) {
        Some(rule) => common::portable_call_ids(&req.messages, rule, |_| false),
        None => std::borrow::Cow::Borrowed(&req.messages[..]),
    };
    let mut messages = convert_messages(req.system.as_deref(), &history, echo);
    if let (true, Some(id)) = (opts.openrouter, &req.conversation) {
        // Every request of a conversation goes to the same upstream provider,
        // which is where its cache is.
        body.insert("session_id".into(), json!(id.chars().take(256).collect::<String>()));
        if needs_cache_marks(req) {
            mark_cache(&mut messages);
        }
    }
    body.insert("messages".into(), Value::Array(messages));
    body.insert("stream".into(), json!(true));
    if opts.stream_usage {
        body.insert("stream_options".into(), json!({"include_usage": true}));
    }
    if !req.tools.is_empty() {
        // Tools the server runs itself while it answers. Where it also reads
        // pages, Prism's own tool for that stays out: one of the two is enough.
        let hosted: &[String] = if req.web_search { &opts.web_tools } else { &[] };
        let reads_pages = hosted.iter().any(|t| t.contains("fetch"));
        let tools: Vec<Value> = req
            .tools
            .iter()
            .filter(|t| !(reads_pages && t.name == "web_fetch"))
            .map(|t| {
                json!({"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.parameters}})
            })
            .chain(hosted.iter().map(|t| json!({"type": t})))
            .collect();
        body.insert("tools".into(), Value::Array(tools));
    }
    if let Some(n) = req.max_output_tokens {
        let key = compat
            .max_tokens_field
            .as_deref()
            .or(opts.max_tokens_field.as_deref())
            .unwrap_or("max_tokens");
        body.insert(key.into(), json!(n));
    }
    apply_sampling(&mut body, req, &opts.sampling);
    apply_effort(&mut body, opts, req.effort, req.reasoning.as_ref());
    if req.continue_final && opts.continue_final {
        body.insert("continue_final_message".into(), json!(true));
        body.insert("add_generation_prompt".into(), json!(false));
    }
    Value::Object(body)
}

/// OpenRouter models whose prompt cache only works where a request marks it:
/// Claude, and the Qwen models that charge for cache writes. The others cache
/// on their own.
/// https://openrouter.ai/docs/guides/best-practices/prompt-caching.md (checked 2026-12-23)
fn needs_cache_marks(req: &ModelRequest) -> bool {
    match req.model.trim_start_matches('~').split_once('/') {
        Some(("anthropic", _)) => true,
        Some(("qwen", _)) => req.paid_cache_writes,
        _ => false,
    }
}

/// Mark the end of the system prompt and of the conversation, and where the
/// conversation ended one step ago: that is where the last request wrote its
/// cache, and a step with many tool results can put it out of reach of the
/// search back from the end (20 blocks). Text goes in the same shape on every
/// request, marked or not, so that the earlier part stays the same.
fn mark_cache(messages: &mut [Value]) {
    let role = |m: &Value| m["role"].as_str().unwrap_or_default().to_string();
    for m in messages.iter_mut().filter(|m| role(m) != "assistant") {
        if let Some(t) = m["content"].as_str().filter(|t| !t.trim().is_empty()) {
            m["content"] = json!([{"type": "text", "text": t}]);
        }
    }
    let markable = |m: &Value| role(m) != "assistant" && m["content"].as_array().is_some_and(|c| c.iter().any(|b| b["type"] == "text"));
    let system = messages.iter().position(|m| role(m) != "system").unwrap_or(messages.len()).checked_sub(1);
    let end = messages.iter().rposition(markable);
    let before = end
        .and_then(|e| messages[..e].iter().rposition(|m| role(m) == "assistant"))
        .and_then(|a| messages[..a].iter().rposition(markable));
    let mut at: Vec<usize> = [system, before, end].into_iter().flatten().collect();
    at.dedup();
    for i in at {
        let last = messages[i]["content"].as_array_mut().and_then(|c| c.iter_mut().rev().find(|b| b["type"] == "text"));
        if let Some(block) = last {
            block["cache_control"] = json!({"type": "ephemeral"});
        }
    }
}

/// A 400 about the cache marks: an upstream provider that doesn't take them.
fn rejects_cache_marks(e: &ProviderError) -> bool {
    matches!(e, ProviderError::Http { status: 400, body } if body.contains("cache_control"))
}

/// A reasoning model by its id (OpenAI / xAI naming) or its reasoning levels.
fn is_reasoning_model(req: &ModelRequest) -> bool {
    let m = req.model.rsplit('/').next().unwrap_or(&req.model).to_ascii_lowercase();
    let by_id = ["o1", "o3", "o4", "gpt-5", "codex", "grok-4", "grok-3-mini"].iter().any(|p| m.starts_with(p));
    by_id || req.reasoning.as_ref().is_some_and(|c| c.levels.iter().any(|e| *e != Effort::Off) || c.budget)
}

/// The sampling settings this endpoint takes (only those set).
fn apply_sampling(body: &mut Map<String, Value>, req: &ModelRequest, rules: &SamplingRules) {
    let s = &req.sampling;
    let reasoning = is_reasoning_model(req);
    let mut put = |key: &str, v: Value| {
        if !rules.drop.iter().any(|d| d == key) {
            body.insert(key.to_string(), v);
        }
    };
    let no_sampling = rules.openai && reasoning;
    if !no_sampling {
        if let Some(t) = req.temperature {
            put("temperature", json!(t));
        }
        if let Some(v) = s.top_p {
            put("top_p", json!(v));
        }
    }
    if !no_sampling && !(rules.xai && reasoning) {
        if let Some(v) = s.presence_penalty {
            put("presence_penalty", json!(v));
        }
        if let Some(v) = s.frequency_penalty {
            put("frequency_penalty", json!(v));
        }
    }
    if let Some(v) = s.seed {
        put(&rules.seed_field, json!(v));
    }
    let takes = |k: &str| rules.extras.iter().any(|e| e == k);
    if let Some(v) = s.top_k.filter(|_| takes("top_k")) {
        put("top_k", json!(v));
    }
    if let Some(v) = s.min_p.filter(|_| takes("min_p")) {
        put("min_p", json!(v));
    }
    if let Some(v) = s.repetition_penalty.filter(|_| takes("repetition_penalty")) {
        put(&rules.repetition_field, json!(v));
    }
}

pub(crate) fn parse_usage(u: &Value) -> Usage {
    let g = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    let mut usage = Usage {
        input_tokens: g(u, "prompt_tokens"),
        output_tokens: g(u, "completion_tokens"),
        cached_input_tokens: 0,
        reasoning_tokens: 0,
        cache_write_tokens: 0,
    };
    if let Some(d) = u.get("prompt_tokens_details") {
        usage.cached_input_tokens = g(d, "cached_tokens");
        usage.cache_write_tokens = g(d, "cache_write_tokens"); // OpenRouter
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

/// Splits `<think>…</think>` at the start of `content` into reasoning.
#[derive(Debug, Default)]
struct ThinkFilter {
    state: ThinkState,
    buf: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
enum ThinkState {
    /// Nothing decided yet (buffering leading text).
    #[default]
    Start,
    InThink,
    Text,
}

const THINK_OPEN: &str = "<think>";
const THINK_CLOSE: &str = "</think>";

impl ThinkFilter {
    fn feed(&mut self, s: &str, out: &mut Vec<StreamEvent>) {
        match self.state {
            ThinkState::Text => push_text(out, s),
            ThinkState::Start => {
                self.buf.push_str(s);
                let t = self.buf.trim_start();
                if let Some(rest) = t.strip_prefix(THINK_OPEN) {
                    let rest = rest.to_string();
                    self.buf.clear();
                    self.state = ThinkState::InThink;
                    self.feed(&rest, out);
                } else if t.is_empty() || THINK_OPEN.starts_with(t) {
                    // Could still become "<think>".
                } else {
                    self.state = ThinkState::Text;
                    let all = std::mem::take(&mut self.buf);
                    push_text(out, &all);
                }
            }
            ThinkState::InThink => {
                self.buf.push_str(s);
                if let Some(i) = self.buf.find(THINK_CLOSE) {
                    let reasoning = self.buf[..i].to_string();
                    let rest = self.buf[i + THINK_CLOSE.len()..].trim_start().to_string();
                    self.buf.clear();
                    self.state = ThinkState::Text;
                    push_reasoning(out, &reasoning);
                    push_text(out, &rest);
                } else {
                    // Keep a tail that may be the start of "</think>".
                    let mut keep = self.buf.len().saturating_sub(THINK_CLOSE.len() - 1);
                    while !self.buf.is_char_boundary(keep) {
                        keep -= 1;
                    }
                    let emit: String = self.buf.drain(..keep).collect();
                    push_reasoning(out, &emit);
                }
            }
        }
    }

    fn flush(&mut self, out: &mut Vec<StreamEvent>) {
        let rest = std::mem::take(&mut self.buf);
        match self.state {
            ThinkState::InThink => push_reasoning(out, &rest),
            _ => push_text(out, &rest),
        }
    }
}

fn push_text(out: &mut Vec<StreamEvent>, t: &str) {
    if !t.is_empty() {
        out.push(StreamEvent::TextDelta {
            text: t.to_string(),
        });
    }
}

fn push_reasoning(out: &mut Vec<StreamEvent>, t: &str) {
    if !t.is_empty() {
        out.push(StreamEvent::ReasoningDelta {
            text: t.to_string(),
        });
    }
}

/// Streaming parser for Chat Completions chunks.
#[derive(Debug, Default)]
pub struct OpenAiCompatParser {
    calls: BTreeMap<u64, CallState>,
    /// API index → our slot (handles providers reusing index 0 for several calls).
    slot_of: BTreeMap<u64, u64>,
    /// Slots touched by the previous chunk, in order (positional fallback).
    last_chunk_slots: Vec<u64>,
    next_slot: u64,
    finish: Option<StopReason>,
    usage: Option<Usage>,
    saw_done: bool,
    any_tool_call: bool,
    think: ThinkFilter,
    /// OpenRouter `reasoning_details`, merged by index.
    details: Vec<Value>,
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
                out.push(StreamEvent::ToolCallStart {
                    id: c.id.clone(),
                    name: c.name.clone(),
                });
                out.push(StreamEvent::ToolCallArgsDelta {
                    id: c.id.clone(),
                    delta: std::mem::take(&mut c.pending_args),
                });
                c.started = true;
            }
            if c.started && !c.ended {
                out.push(StreamEvent::ToolCallEnd { id: c.id.clone() });
                c.ended = true;
            }
        }
    }

    fn new_slot(&mut self) -> u64 {
        let s = self.next_slot;
        self.next_slot += 1;
        s
    }

    /// Which call a fragment belongs to: by `index`, else by `id`, else by
    /// its position within the chunk (matching the previous chunk's calls).
    fn slot_for(&mut self, pos: usize, index: Option<u64>, id: &str) -> u64 {
        if let Some(api_index) = index {
            let mut slot = match self.slot_of.get(&api_index) {
                Some(s) => *s,
                None => {
                    let s = self.new_slot();
                    self.slot_of.insert(api_index, s);
                    s
                }
            };
            // A new, different id at an index already in use starts a new call.
            if !id.is_empty() {
                if let Some(c) = self.calls.get(&slot) {
                    if !c.id.is_empty() && c.id != id {
                        slot = self.new_slot();
                        self.slot_of.insert(api_index, slot);
                    }
                }
            }
            return slot;
        }
        if !id.is_empty() {
            if let Some((s, _)) = self.calls.iter().find(|(_, c)| c.id == id) {
                return *s;
            }
            return self.new_slot();
        }
        match self.last_chunk_slots.get(pos) {
            Some(s) => *s,
            None => self
                .calls
                .keys()
                .next_back()
                .copied()
                .filter(|s| !self.calls[s].ended)
                .unwrap_or_else(|| self.new_slot()),
        }
    }

    fn on_tool_delta(&mut self, slot: u64, tc: &Value, out: &mut Vec<StreamEvent>) {
        let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let func = tc.get("function");
        let name = func
            .and_then(|f| f.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        // Some servers send the arguments as an object instead of a string.
        let args = match func.and_then(|f| f.get("arguments")) {
            Some(Value::String(s)) => s.clone(),
            Some(v @ Value::Object(_)) => v.to_string(),
            _ => String::new(),
        };
        if let Some(sig) = tc
            .pointer("/extra_content/google/thought_signature")
            .and_then(|v| v.as_str())
        {
            out.push(StreamEvent::ReasoningSignature {
                signature: format!("{GEMINI_SIG_PREFIX}{sig}"),
            });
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
            out.push(StreamEvent::ToolCallStart {
                id: c.id.clone(),
                name: c.name.clone(),
            });
            if !c.pending_args.is_empty() {
                out.push(StreamEvent::ToolCallArgsDelta {
                    id: c.id.clone(),
                    delta: std::mem::take(&mut c.pending_args),
                });
            }
        }
        if !args.is_empty() {
            if c.started {
                out.push(StreamEvent::ToolCallArgsDelta {
                    id: c.id.clone(),
                    delta: args,
                });
            } else {
                c.pending_args.push_str(&args);
            }
        }
    }

    /// Merge streamed `reasoning_details` fragments (by `index`, else append).
    fn merge_details(&mut self, items: &[Value]) {
        for item in items {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let idx = obj.get("index").and_then(|i| i.as_u64());
            let existing = idx.and_then(|i| {
                self.details.iter_mut().find(|d| {
                    d.get("index").and_then(|x| x.as_u64()) == Some(i)
                        && d.get("type") == obj.get("type")
                })
            });
            match existing {
                Some(Value::Object(d)) => {
                    for (k, v) in obj {
                        match (k.as_str(), v, d.get_mut(k)) {
                            (
                                "text" | "summary" | "data",
                                Value::String(add),
                                Some(Value::String(cur)),
                            ) => cur.push_str(add),
                            (_, Value::Null, _) => {}
                            _ => {
                                d.insert(k.clone(), v.clone());
                            }
                        }
                    }
                }
                _ => self.details.push(item.clone()),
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
        let v: Value = serde_json::from_str(data)
            .map_err(|e| ProviderError::Decode(format!("{e}: {data}")))?;
        if v.get("error").is_some_and(|e| !e.is_null()) {
            return Err(in_stream_error(&v));
        }
        if let Some(choices) = v.get("choices").and_then(|c| c.as_array()) {
            for choice in choices {
                // We only request one choice; ignore others defensively.
                if choice.get("index").and_then(|i| i.as_u64()).unwrap_or(0) != 0 {
                    continue;
                }
                // Some servers (Ollama non-stream fallbacks) send `message` instead of `delta`.
                if let Some(delta) = choice.get("delta").or_else(|| choice.get("message")) {
                    // Some servers (vLLM while it renames the field) send the
                    // same text in both `reasoning_content` and `reasoning`:
                    // take the first one present, or every token shows twice.
                    let reasoning = ["reasoning_content", "reasoning"]
                        .into_iter()
                        .find_map(|key| delta.get(key).and_then(|x| x.as_str()).filter(|t| !t.is_empty()));
                    let saw_reasoning_text = reasoning.is_some();
                    if let Some(t) = reasoning {
                        out.push(StreamEvent::ReasoningDelta { text: t.to_string() });
                    }
                    if let Some(items) = delta.get("reasoning_details").and_then(|x| x.as_array()) {
                        if !saw_reasoning_text {
                            for it in items {
                                if let Some(t) = it
                                    .get("text")
                                    .or_else(|| it.get("summary"))
                                    .and_then(|x| x.as_str())
                                {
                                    push_reasoning(out, t);
                                }
                            }
                        }
                        self.merge_details(items);
                    }
                    if let Some(sig) = delta
                        .pointer("/extra_content/google/thought_signature")
                        .and_then(|v| v.as_str())
                    {
                        out.push(StreamEvent::ReasoningSignature {
                            signature: format!("{GEMINI_SIG_PREFIX}{sig}"),
                        });
                    }
                    if let Some(t) = delta.get("content").and_then(|x| x.as_str()) {
                        if !t.is_empty() {
                            self.think.feed(t, out);
                        }
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(|x| x.as_array()) {
                        let mut touched = Vec::with_capacity(tcs.len());
                        for (pos, tc) in tcs.iter().enumerate() {
                            let index = tc.get("index").and_then(|i| i.as_u64());
                            let id = tc
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let slot = self.slot_for(pos, index, &id);
                            touched.push(slot);
                            self.on_tool_delta(slot, tc, out);
                        }
                        self.last_chunk_slots = touched;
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
            return Err(ProviderError::Network(
                "stream ended before completion".into(),
            ));
        }
        self.think.flush(out);
        if !self.details.is_empty() {
            let json = Value::Array(std::mem::take(&mut self.details)).to_string();
            out.push(StreamEvent::ReasoningSignature {
                signature: format!("{OPENROUTER_DETAILS_PREFIX}{json}"),
            });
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

/// `reasoning` of a model as OpenRouter and servers like it list it:
/// `{ supported_efforts, mandatory, default_effort }`. `None`: it says nothing
/// about levels.
fn listed_reasoning(r: &Value) -> Option<ReasoningCaps> {
    let level = |v: &Value| v.as_str().and_then(Effort::from_api_str);
    let mut levels: Vec<Effort> = r.get("supported_efforts")?.as_array()?.iter().filter_map(level).collect();
    if levels.is_empty() {
        return None;
    }
    if r.get("mandatory").and_then(Value::as_bool) == Some(false) {
        levels.push(Effort::Off);
    }
    levels.sort();
    levels.dedup();
    Some(ReasoningCaps { levels, default: r.get("default_effort").and_then(level), ..Default::default() })
}

/// Parse a `GET /models` response.
pub fn parse_models(provider_id: &str, v: &Value) -> Vec<ModelInfo> {
    let list = v
        .get("data")
        .or_else(|| v.get("models"))
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();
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
                    .and_then(|x| {
                        x.as_str()
                            .and_then(|s| s.parse::<f64>().ok())
                            .or_else(|| x.as_f64())
                    })
                    .map(|p| p * 1_000_000.0)
            };
            let reasoning = m.get("reasoning").and_then(listed_reasoning);
            Some(ModelInfo {
                id,
                supports_reasoning: reasoning.is_some().then_some(true),
                reasoning,
                name: m
                    .get("name")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string()),
                provider_id: Some(provider_id.to_string()),
                context_window: ctx,
                context_source: ctx.map(|_| "server".to_string()),
                input_price_per_mtok: price("prompt"),
                output_price_per_mtok: price("completion"),
                cache_read_price_per_mtok: price("input_cache_read"),
                cache_write_price_per_mtok: price("input_cache_write"),
                ..Default::default()
            })
        })
        .collect()
}

/// Providers (`id@base`) whose endpoint rejected `stream_options`.
fn no_stream_usage() -> &'static Mutex<HashSet<String>> {
    static CELL: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    CELL.get_or_init(Default::default)
}

/// A 400 complaining about `stream_options` / `include_usage`.
pub fn rejects_stream_options(err: &ProviderError) -> bool {
    match err {
        ProviderError::Http {
            status: 400 | 422,
            body,
        } => {
            let b = body.to_ascii_lowercase();
            b.contains("stream_options") || b.contains("include_usage")
        }
        _ => false,
    }
}

pub struct OpenAiCompatProvider {
    id: String,
    base_url: String,
    api_key: Option<String>,
    auth: Option<prism_config::AuthType>,
    headers: HeaderMap,
    opts: CompatOptions,
    client: reqwest::Client,
    meta: reqwest::Client,
}

impl OpenAiCompatProvider {
    /// `cfg.base_url` is the request base (see `build_provider`).
    pub fn new(id: &str, cfg: &ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            id: id.to_string(),
            base_url: cfg.base_url.clone(),
            api_key: api_key.filter(|k| !k.is_empty()),
            auth: cfg.effective_auth(),
            headers: common::extra_headers(&cfg.headers),
            opts: CompatOptions::from_config(cfg),
            client: common::http_client(),
            meta: common::meta_client(),
        }
    }

    fn usage_key(&self) -> String {
        format!("{}@{}", self.id, self.base_url)
    }

    /// The options requests are built with.
    pub fn options(&self) -> &CompatOptions {
        &self.opts
    }

    fn request(
        &self,
        client: &reqwest::Client,
        method: reqwest::Method,
        path: &str,
    ) -> reqwest::RequestBuilder {
        let rb = client
            .request(method, join_url(&self.base_url, path))
            .headers(self.headers.clone());
        common::apply_auth(
            rb,
            self.auth,
            &[prism_config::AuthType::Bearer],
            self.api_key.as_deref(),
        )
    }

    async fn send(&self, body: &Value) -> Result<EventStream, ProviderError> {
        stream_with_retry(|| {
            let rb = self
                .request(&self.client, reqwest::Method::POST, "chat/completions")
                .header("accept", "text/event-stream")
                .json(body);
            async move {
                let resp = send_checked(rb).await?;
                Ok(drive_parser(
                    common::response_events(resp),
                    OpenAiCompatParser::new(),
                ))
            }
        })
        .await
    }
}

#[async_trait]
impl Provider for OpenAiCompatProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn continues_final_message(&self) -> bool {
        self.opts.continue_final
    }

    async fn stream(&self, request: ModelRequest) -> Result<EventStream, ProviderError> {
        let mut opts = self.opts.clone();
        let key = self.usage_key();
        if no_stream_usage()
            .lock()
            .map(|s| s.contains(&key))
            .unwrap_or(false)
        {
            opts.stream_usage = false;
        }
        let body = build_request_body(&request, &opts);
        match self.send(&body).await {
            Err(e) if opts.stream_usage && rejects_stream_options(&e) => {
                tracing::warn!(provider = %self.id, "endpoint rejected stream_options; resending without it");
                if let Ok(mut s) = no_stream_usage().lock() {
                    s.insert(key);
                }
                let mut body = body;
                if let Some(o) = body.as_object_mut() {
                    o.remove("stream_options");
                }
                self.send(&body).await
            }
            Err(e) if opts.openrouter && request.conversation.is_some() && rejects_cache_marks(&e) => {
                tracing::warn!(provider = %self.id, model = %request.model, "cache marks refused; resending without them");
                self.send(&build_request_body(&ModelRequest { conversation: None, ..request }, &opts)).await
            }
            other => other,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError> {
        let rb = self
            .request(&self.meta, reqwest::Method::GET, "models")
            .timeout(common::LIST_TIMEOUT);
        let resp = send_checked(rb).await?;
        let v: Value = resp
            .json()
            .await
            .map_err(|e| ProviderError::Decode(e.to_string()))?;
        if v.get("data")
            .or_else(|| v.get("models"))
            .and_then(|d| d.as_array())
            .is_none()
        {
            return Err(ProviderError::Decode(
                "the /models response has no model list".into(),
            ));
        }
        Ok(parse_models(&self.id, &v))
    }
}

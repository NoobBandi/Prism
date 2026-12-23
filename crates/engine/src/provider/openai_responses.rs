//! OpenAI Responses API adapter (`POST {base_url}/responses`, streaming).
//!
//! Stateless usage: `store: false`, the full history is sent each time. For
//! reasoning models we request `reasoning.encrypted_content` and a reasoning
//! summary; the encrypted reasoning is surfaced as a `ReasoningSignature` whose
//! value is a JSON object `{"encrypted_content": ..., "id": ...}` and echoed back
//! as a `reasoning` input item (without `id`, which is invalid when not stored).
//!
//! ## Effort mapping
//! Only for reasoning models (o1/o3/o4/gpt-5/gpt-oss): `reasoning: {effort, summary:"auto"}`
//! with Low/Medium/High → low/medium/high, Off → `minimal` (gpt-5) / `none`
//! (gpt-5.x) / omitted (o-series). Non-reasoning models get no reasoning params.
//!
//! ## Sampling parameters
//! `temperature` and `top_p` for models that aren't reasoning models (those
//! reject them); the Responses API has no `top_k`, `min_p`, penalties or
//! `seed`, so those are dropped. The ChatGPT-plan route takes none.
//!
//! No live key was available: tested against hand-written fixtures only.

use std::collections::HashMap;

use async_trait::async_trait;
use prism_config::ProviderConfig;
use prism_protocol::{
    Effort, ErrorCode, Message, ModelInfo, ModelRequest, Part, Role, StopReason, StreamEvent, Usage,
};
use std::sync::Arc;
use reqwest::header::HeaderMap;
use serde_json::{json, Map, Value};

use super::common::{
    self, drive_parser, in_stream_error, join_url, send_checked, stream_with_retry,
    tool_args_string, SseEvent, SseParser,
};
use super::openai_compat::parse_models;
use super::{EventStream, Provider, ProviderError};

fn bare_model(model: &str) -> String {
    model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase()
}

fn is_reasoning_model(model: &str) -> bool {
    let m = bare_model(model);
    m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.starts_with("gpt-5")
        || m.starts_with("gpt-oss")
}

fn data_url(mime: &str, data: &str) -> String {
    format!("data:{mime};base64,{data}")
}

/// Convert neutral messages into Responses `input` items (+ system texts).
pub fn convert_input(messages: &[Message]) -> (Vec<Value>, Vec<String>) {
    let messages = &*super::common::portable_call_ids(messages, super::common::CallIds::OPENAI_RESPONSES, |_| false);
    let mut system = Vec::new();
    let mut items = Vec::new();
    for m in messages {
        match m.role {
            Role::System => {
                let t = m.text();
                if !t.is_empty() {
                    system.push(t);
                }
            }
            Role::Assistant => {
                for p in &m.parts {
                    match p {
                        Part::Reasoning {
                            text,
                            signature: Some(sig),
                        } => {
                            let Ok(meta) = serde_json::from_str::<Value>(sig) else {
                                continue;
                            };
                            let Some(enc) = meta.get("encrypted_content").and_then(|e| e.as_str())
                            else {
                                continue;
                            };
                            let summary: Vec<Value> = if text.is_empty() {
                                vec![]
                            } else {
                                vec![json!({"type": "summary_text", "text": text})]
                            };
                            items.push(json!({"type": "reasoning", "summary": summary, "encrypted_content": enc}));
                        }
                        Part::Text { text } if !text.is_empty() => items.push(json!({
                            "type": "message", "role": "assistant",
                            "content": [{"type": "output_text", "text": text}]
                        })),
                        Part::ToolCall {
                            id,
                            name,
                            arguments,
                        } => items.push(json!({
                            "type": "function_call", "call_id": id, "name": name,
                            "arguments": tool_args_string(arguments)
                        })),
                        _ => {}
                    }
                }
            }
            Role::User | Role::Tool => {
                let mut content = Vec::new();
                for p in &m.parts {
                    match p {
                        Part::ToolResult {
                            call_id,
                            content: out,
                            is_error,
                        } => {
                            let output = if *is_error && !out.starts_with("Error") {
                                format!("Error: {out}")
                            } else {
                                out.clone()
                            };
                            items.push(json!({"type": "function_call_output", "call_id": call_id, "output": output}));
                        }
                        Part::Text { text } if !text.is_empty() => {
                            content.push(json!({"type": "input_text", "text": text}))
                        }
                        Part::Image { mime, data } => content.push(
                            json!({"type": "input_image", "image_url": data_url(mime, data)}),
                        ),
                        _ => {}
                    }
                }
                if !content.is_empty() {
                    items.push(json!({"type": "message", "role": "user", "content": content}));
                }
            }
        }
    }
    (items, system)
}

/// Build the streaming `/responses` request body.
pub fn build_request_body(req: &ModelRequest) -> Value {
    let (input, extra_system) = convert_input(&req.messages);
    let mut system: Vec<String> = req
        .system
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect();
    system.extend(extra_system);
    let mut body = Map::new();
    body.insert("model".into(), json!(req.model));
    body.insert("input".into(), Value::Array(input));
    body.insert("stream".into(), json!(true));
    body.insert("store".into(), json!(false));
    if !system.is_empty() {
        body.insert("instructions".into(), json!(system.join("\n\n")));
    }
    if !req.tools.is_empty() || req.web_search {
        let mut tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| json!({"type": "function", "name": t.name, "description": t.description, "parameters": t.parameters, "strict": false}))
            .collect();
        if req.web_search {
            // OpenAI's hosted web search (runs on their side).
            tools.push(json!({"type": "web_search"}));
        }
        body.insert("tools".into(), Value::Array(tools));
    }
    if let Some(n) = req.max_output_tokens {
        body.insert("max_output_tokens".into(), json!(n));
    }
    if !is_reasoning_model(&req.model) {
        if let Some(t) = req.temperature {
            body.insert("temperature".into(), json!(t));
        }
        if let Some(p) = req.sampling.top_p {
            body.insert("top_p".into(), json!(p));
        }
    }
    let caps = req.reasoning.as_ref();
    let catalog_levels = caps.is_some_and(|c| !c.levels.is_empty());
    if is_reasoning_model(&req.model) {
        let m = bare_model(&req.model);
        let mut reasoning = json!({"summary": "auto"});
        let effort = match req.effort {
            None => None,
            // Engine already snapped to the catalog's levels when it had them.
            Some(e) if caps.is_some_and(|c| c.levels.contains(&e)) => Some(e.as_api_str()),
            Some(Effort::Off) if m.starts_with("gpt-5.") => Some("none"),
            Some(Effort::Off) if m.starts_with("gpt-5") => Some("minimal"),
            Some(Effort::Off) => None,
            Some(Effort::Minimal) if m.starts_with("gpt-5") && !m.starts_with("gpt-5.") => {
                Some("minimal")
            }
            Some(Effort::Minimal) => Some("low"),
            Some(Effort::XHigh) if m.starts_with("gpt-5.") => Some("xhigh"),
            Some(Effort::XHigh | Effort::Max) => Some("high"),
            Some(e) => Some(e.as_api_str()),
        };
        if let Some(e) = effort {
            reasoning["effort"] = json!(e);
        }
        body.insert("reasoning".into(), reasoning);
        body.insert("include".into(), json!(["reasoning.encrypted_content"]));
    } else if catalog_levels {
        // Other reasoning models behind a Responses endpoint (e.g. DashScope's
        // /compatible-mode/v1/responses, which accepts none…max — verified):
        // send the level the engine snapped to the model's catalog levels.
        if let Some(e) = req.effort {
            body.insert("reasoning".into(), json!({"effort": e.as_api_str()}));
        }
    }
    if req.web_search {
        // Ask for the pages the hosted search looked at (shown in the tool row).
        let inc = body.entry("include").or_insert_with(|| json!([]));
        if let Some(a) = inc.as_array_mut() {
            a.push(json!("web_search_call.action.sources"));
        }
    }
    Value::Object(body)
}

/// Namespace Prism's function tools are grouped under on the ChatGPT-plan route.
pub const PLAN_NAMESPACE: &str = "prism";

/// Fields the ChatGPT-plan route rejects.
const PLAN_UNSUPPORTED: &[&str] = &[
    "background",
    "conversation",
    "max_output_tokens",
    "max_tool_calls",
    "metadata",
    "moderation",
    "multi_agent",
    "prompt",
    "prompt_cache_retention",
    "safety_identifier",
    "temperature",
    "top_logprobs",
    "top_p",
    "truncation",
    "user",
    "previous_response_id",
];

/// The request body for the ChatGPT-plan route (Sign in with ChatGPT):
/// `store:false` + `stream:true`, no unsupported fields, function tools
/// grouped in a namespace (echoed on `function_call` history items).
pub fn plan_request_body(req: &ModelRequest) -> Value {
    let mut body = build_request_body(req);
    let Some(o) = body.as_object_mut() else { return body };
    for k in PLAN_UNSUPPORTED {
        o.remove(*k);
    }
    o.insert("store".into(), json!(false));
    o.insert("stream".into(), json!(true));
    if let Some(Value::Array(tools)) = o.remove("tools") {
        let (funcs, other): (Vec<Value>, Vec<Value>) =
            tools.into_iter().partition(|t| t["type"] == "function");
        let mut out = Vec::new();
        if !funcs.is_empty() {
            out.push(json!({
                "type": "namespace",
                "name": PLAN_NAMESPACE,
                "description": "Prism's tools on the user's computer: read, search and edit files in the project, run commands, read web pages.",
                "tools": funcs,
            }));
        }
        out.extend(other);
        o.insert("tools".into(), Value::Array(out));
    }
    if let Some(Value::Array(input)) = o.get_mut("input") {
        for it in input.iter_mut() {
            if it["type"] == "function_call" {
                it["namespace"] = json!(PLAN_NAMESPACE);
            }
        }
    }
    body
}

/// `GET /models` on the ChatGPT-plan route: `{"models": [{slug, display_name,
/// visibility}]}`; only `visibility == "list"` entries, in server order.
pub fn parse_plan_models(provider_id: &str, v: &Value) -> Vec<ModelInfo> {
    let Some(list) = v.get("models").and_then(Value::as_array) else {
        return parse_models(provider_id, v);
    };
    list.iter()
        .filter(|m| m.get("visibility").and_then(Value::as_str).is_none_or(|x| x == "list"))
        .filter_map(|m| {
            let id = m.get("slug").or_else(|| m.get("id")).and_then(Value::as_str)?.to_string();
            Some(ModelInfo {
                id,
                name: m.get("display_name").and_then(Value::as_str).map(str::to_string),
                provider_id: Some(provider_id.to_string()),
                supports_tools: Some(true),
                ..Default::default()
            })
        })
        .collect()
}

/// ChatGPT-plan errors → plain-language codes (never retried: the plan
/// doesn't fall back to another billing path).
pub fn classify_plan_error(err: ProviderError) -> ProviderError {
    let (status, body) = match &err {
        ProviderError::Http { status, body } | ProviderError::Auth { status, body } => (*status, body.clone()),
        ProviderError::RateLimited { body, .. } => (429, body.clone()),
        _ => return err,
    };
    let b = body.to_ascii_lowercase();
    let code = if b.contains("subscription_sharing_usage_limit_exceeded") {
        ErrorCode::PlanUsageLimit
    } else if b.contains("subscription_sharing_usage_unavailable") || b.contains("subscription_sharing_user_unavailable") {
        // Temporary: keep it retryable.
        return ProviderError::Http { status: 503, body };
    } else if b.contains("subscription_sharing_invalid_user") || status == 401 {
        ErrorCode::SignInRequired
    } else if b.contains("subscription_sharing_") || b.contains("chatpass_v2_") || status == 403 {
        ErrorCode::PlanUnavailable
    } else {
        return err;
    };
    ProviderError::Coded { code, status: Some(status), body }
}

fn auth_error(e: crate::chatgpt::AuthError) -> ProviderError {
    use crate::chatgpt::AuthError as A;
    match e {
        A::Network(m) => ProviderError::Network(m),
        A::PlanNotEnabled => ProviderError::Coded { code: ErrorCode::PlanUnavailable, status: None, body: e.to_string() },
        other => ProviderError::Coded { code: ErrorCode::SignInRequired, status: None, body: other.to_string() },
    }
}

#[derive(Debug, Default)]
struct Call {
    call_id: String,
    got_delta: bool,
    ended: bool,
}

/// Streaming parser for Responses API events.
#[derive(Debug, Default)]
pub struct ResponsesParser {
    /// item_id → call
    calls: HashMap<String, Call>,
    usage: Option<Usage>,
    stop: Option<StopReason>,
    finished: bool,
    any_tool: bool,
}

impl ResponsesParser {
    pub fn new() -> Self {
        Self::default()
    }
}

fn parse_usage(u: &Value) -> Usage {
    let g = |v: Option<&Value>, k: &str| {
        v.and_then(|v| v.get(k))
            .and_then(|x| x.as_u64())
            .unwrap_or(0)
    };
    Usage {
        input_tokens: g(Some(u), "input_tokens"),
        output_tokens: g(Some(u), "output_tokens"),
        cached_input_tokens: g(u.get("input_tokens_details"), "cached_tokens"),
        reasoning_tokens: g(u.get("output_tokens_details"), "reasoning_tokens"),
        cache_write_tokens: 0,
    }
}

impl SseParser for ResponsesParser {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        let data = ev.data.trim();
        if data.is_empty() || data == "[DONE]" {
            return Ok(());
        }
        let v: Value = serde_json::from_str(data)
            .map_err(|e| ProviderError::Decode(format!("{e}: {data}")))?;
        let ty = v
            .get("type")
            .and_then(|t| t.as_str())
            .unwrap_or(ev.event.as_str());
        let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
        match ty {
            "error" => return Err(in_stream_error(&v)),
            "response.failed" => {
                let err = v
                    .get("response")
                    .and_then(|r| r.get("error"))
                    .cloned()
                    .unwrap_or(Value::Null);
                return Err(in_stream_error(&json!({"error": err})));
            }
            "response.output_text.delta" | "response.refusal.delta" => {
                let d = s("delta");
                if !d.is_empty() {
                    out.push(StreamEvent::TextDelta { text: d });
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                let d = s("delta");
                if !d.is_empty() {
                    out.push(StreamEvent::ReasoningDelta { text: d });
                }
            }
            "response.reasoning_summary_part.added" => {
                if v.get("summary_index").and_then(|i| i.as_u64()).unwrap_or(0) > 0 {
                    out.push(StreamEvent::ReasoningDelta {
                        text: "\n\n".into(),
                    });
                }
            }
            "response.output_item.added" => {
                let item = v.get("item").cloned().unwrap_or(Value::Null);
                if item.get("type").and_then(|t| t.as_str()) == Some("web_search_call") {
                    out.push(web_search_event(&item, false));
                }
                if item.get("type").and_then(|t| t.as_str()) == Some("function_call") {
                    let item_id = item
                        .get("id")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let call_id = item
                        .get("call_id")
                        .and_then(|x| x.as_str())
                        .filter(|x| !x.is_empty())
                        .map(|x| x.to_string())
                        .unwrap_or_else(|| format!("call_{}", common::short_id()));
                    let name = item
                        .get("name")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    self.any_tool = true;
                    out.push(StreamEvent::ToolCallStart {
                        id: call_id.clone(),
                        name,
                    });
                    let args = item.get("arguments").and_then(|x| x.as_str()).unwrap_or("");
                    let got_delta = !args.is_empty();
                    if got_delta {
                        out.push(StreamEvent::ToolCallArgsDelta {
                            id: call_id.clone(),
                            delta: args.to_string(),
                        });
                    }
                    self.calls.insert(
                        item_id,
                        Call {
                            call_id,
                            got_delta,
                            ended: false,
                        },
                    );
                }
            }
            "response.function_call_arguments.delta" => {
                let d = s("delta");
                if let Some(c) = self.calls.get_mut(&s("item_id")) {
                    if !d.is_empty() {
                        c.got_delta = true;
                        out.push(StreamEvent::ToolCallArgsDelta {
                            id: c.call_id.clone(),
                            delta: d,
                        });
                    }
                }
            }
            "response.output_item.done" => {
                let item = v.get("item").cloned().unwrap_or(Value::Null);
                match item.get("type").and_then(|t| t.as_str()) {
                    Some("function_call") => {
                        let item_id = item.get("id").and_then(|x| x.as_str()).unwrap_or("");
                        if let Some(c) = self.calls.get_mut(item_id) {
                            if !c.got_delta {
                                if let Some(a) = item
                                    .get("arguments")
                                    .and_then(|x| x.as_str())
                                    .filter(|a| !a.is_empty())
                                {
                                    out.push(StreamEvent::ToolCallArgsDelta {
                                        id: c.call_id.clone(),
                                        delta: a.to_string(),
                                    });
                                }
                            }
                            if !c.ended {
                                c.ended = true;
                                out.push(StreamEvent::ToolCallEnd {
                                    id: c.call_id.clone(),
                                });
                            }
                        }
                    }
                    Some("web_search_call") => out.push(web_search_event(&item, true)),
                    Some("reasoning") => {
                        if let Some(enc) = item
                            .get("encrypted_content")
                            .and_then(|x| x.as_str())
                            .filter(|e| !e.is_empty())
                        {
                            let meta = json!({"encrypted_content": enc, "id": item.get("id").cloned().unwrap_or(Value::Null)});
                            out.push(StreamEvent::ReasoningSignature {
                                signature: meta.to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
            "response.completed" | "response.incomplete" | "response.done" => {
                let resp = v.get("response").cloned().unwrap_or(Value::Null);
                if let Some(u) = resp.get("usage").filter(|u| u.is_object()) {
                    self.usage = Some(parse_usage(u));
                }
                let status = resp
                    .get("status")
                    .and_then(|x| x.as_str())
                    .unwrap_or("completed");
                self.stop = Some(if status == "incomplete" || ty == "response.incomplete" {
                    match resp
                        .get("incomplete_details")
                        .and_then(|d| d.get("reason"))
                        .and_then(|r| r.as_str())
                    {
                        Some("max_output_tokens") => StopReason::MaxTokens,
                        Some("content_filter") => StopReason::ContentFilter,
                        _ => StopReason::Other,
                    }
                } else {
                    StopReason::EndTurn
                });
                self.finished = true;
            }
            _ => {}
        }
        Ok(())
    }

    fn is_finished(&self) -> bool {
        self.finished
    }

    fn finish(&mut self, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        let Some(mut stop) = self.stop else {
            return Err(ProviderError::Network(
                "stream ended before response.completed".into(),
            ));
        };
        let mut open: Vec<String> = self
            .calls
            .values()
            .filter(|c| !c.ended)
            .map(|c| c.call_id.clone())
            .collect();
        open.sort();
        for id in open {
            out.push(StreamEvent::ToolCallEnd { id });
        }
        if let Some(u) = self.usage.take() {
            out.push(StreamEvent::Usage { usage: u });
        }
        if self.any_tool && stop == StopReason::EndTurn {
            stop = StopReason::ToolUse;
        }
        out.push(StreamEvent::Done { stop_reason: stop });
        Ok(())
    }
}

/// Parse a full recorded SSE body (fixtures / debugging).
pub fn parse_sse(body: &str) -> Result<Vec<StreamEvent>, ProviderError> {
    common::parse_sse_body(body, ResponsesParser::new())
}

pub struct OpenAiResponsesProvider {
    id: String,
    base_url: String,
    api_key: Option<String>,
    headers: HeaderMap,
    auth: Option<prism_config::AuthType>,
    client: reqwest::Client,
    meta: reqwest::Client,
    /// Sign in with ChatGPT: bearer tokens from the user's plan.
    plan: Option<Arc<crate::chatgpt::ChatGptAuth>>,
}

impl OpenAiResponsesProvider {
    pub fn new(id: &str, cfg: &ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            id: id.to_string(),
            base_url: cfg.base_url.clone(),
            api_key: api_key.filter(|k| !k.is_empty()),
            headers: common::extra_headers(&cfg.headers),
            auth: cfg.effective_auth(),
            client: common::http_client(),
            meta: common::meta_client(),
            plan: None,
        }
    }

    /// The ChatGPT-plan route (always `https://api.openai.com/v1`).
    pub fn with_chatgpt(id: &str, cfg: &ProviderConfig, auth: Arc<crate::chatgpt::ChatGptAuth>) -> Self {
        let mut p = Self::new(id, cfg, None);
        p.base_url = crate::chatgpt::RESOURCE.to_string();
        p.auth = Some(prism_config::AuthType::Bearer);
        p.plan = Some(auth);
        p
    }

    /// Current bearer for the plan route (refreshed when needed).
    async fn plan_token(&self) -> Result<Option<String>, ProviderError> {
        match &self.plan {
            Some(a) => a.access_token().await.map(Some).map_err(auth_error),
            None => Ok(None),
        }
    }

    fn request(
        &self,
        client: &reqwest::Client,
        method: reqwest::Method,
        path: &str,
        token: Option<&str>,
    ) -> reqwest::RequestBuilder {
        let rb = client
            .request(method, join_url(&self.base_url, path))
            .headers(self.headers.clone());
        common::apply_auth(
            rb,
            self.auth,
            &[prism_config::AuthType::Bearer],
            token.or(self.api_key.as_deref()),
        )
    }
}

#[async_trait]
impl Provider for OpenAiResponsesProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn stream(&self, mut request: ModelRequest) -> Result<EventStream, ProviderError> {
        // Hosted search only on OpenAI's own API (compatible servers reject it).
        request.web_search &= common::host_of(&self.base_url).ends_with("openai.com");
        let plan = self.plan.is_some();
        let body = if plan { plan_request_body(&request) } else { build_request_body(&request) };
        let token = self.plan_token().await?;
        stream_with_retry(|| {
            let rb = self
                .request(&self.client, reqwest::Method::POST, "responses", token.as_deref())
                .header("accept", "text/event-stream")
                .json(&body);
            async move {
                let resp = send_checked(rb)
                    .await
                    .map_err(|e| if plan { classify_plan_error(e) } else { e })?;
                Ok(drive_parser(
                    common::response_events(resp),
                    ResponsesParser::new(),
                ))
            }
        })
        .await
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError> {
        let token = self.plan_token().await?;
        let rb = self
            .request(&self.meta, reqwest::Method::GET, "models", token.as_deref())
            .timeout(common::LIST_TIMEOUT);
        let plan = self.plan.is_some();
        let resp = send_checked(rb)
            .await
            .map_err(|e| if plan { classify_plan_error(e) } else { e })?;
        let v: Value = resp
            .json()
            .await
            .map_err(|e| ProviderError::Decode(e.to_string()))?;
        Ok(if plan { parse_plan_models(&self.id, &v) } else { parse_models(&self.id, &v) })
    }
}

/// A `web_search_call` output item → [`StreamEvent::WebSearch`].
fn web_search_event(item: &Value, done: bool) -> StreamEvent {
    let action = item.get("action").cloned().unwrap_or(Value::Null);
    let str_of = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
    let mut query = str_of(&action, "query");
    if query.is_empty() {
        // `open_page` / `find` actions carry a URL instead of a query.
        query = str_of(&action, "url");
    }
    let sources = action
        .get("sources")
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|s| {
                    Some(prism_protocol::WebSource { url: s.get("url")?.as_str()?.to_string(), title: str_of(s, "title") })
                })
                .collect()
        })
        .unwrap_or_default();
    let failed = done && item.get("status").and_then(|x| x.as_str()) == Some("failed");
    StreamEvent::WebSearch {
        id: str_of(item, "id"),
        query,
        done,
        sources,
        error: failed.then(|| "failed".to_string()),
    }
}

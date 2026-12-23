//! Google Gemini `generateContent` adapter (streaming via `?alt=sse`).
//!
//! `base_url` e.g. `https://generativelanguage.googleapis.com/v1beta`; we append
//! `/models/{model}:streamGenerateContent?alt=sse` and `/models`. Auth via
//! `x-goog-api-key`.
//!
//! ## Effort mapping
//! * Gemini 3 (`gemini-3*`): `thinkingConfig.thinkingLevel` — Off/Low → `"low"`,
//!   Medium → model default (omitted), High → `"high"`.
//! * Others (2.5 ...): `thinkingConfig.thinkingBudget` — Off → 0 (128 for `*pro*`,
//!   which cannot disable thinking), Low 1024, Medium 8192, High 24576.
//! * `includeThoughts: true` unless Off, so thought summaries stream as `ReasoningDelta`.
//!
//! ## Thought signatures
//! Parts carrying `thoughtSignature` produce a `ReasoningSignature` with value
//! `"gemini:" + signature` (emitted before the part's content). When sending
//! history back, signatures found on an assistant message's `Part::Reasoning`
//! are re-attached in order to its `functionCall` parts (Gemini 3 requires this
//! for function calling), or to its first text part when it has no calls.
//!
//! ## Sampling parameters
//! `generationConfig` takes `temperature`, `topP`, `topK` and `seed` (an
//! int32: larger seeds are folded into its range). `min_p`, the repetition
//! penalty and the presence / frequency penalties are dropped (several
//! Gemini models answer 400 "Penalty is not enabled" to the latter).
//!
//! No live key was available: tested against hand-written fixtures only.

use std::collections::HashMap;

use async_trait::async_trait;
use prism_config::ProviderConfig;
use prism_protocol::{
    Effort, Message, ModelInfo, ModelRequest, Part, ReasoningCaps, Role, StopReason, StreamEvent,
    Usage,
};
use reqwest::header::HeaderMap;
use serde_json::{json, Map, Value};

use super::common::{
    self, drive_parser, in_stream_error, join_url, send_checked, stream_with_retry, SseEvent,
    SseParser,
};
use super::{EventStream, Provider, ProviderError};

pub const SIGNATURE_PREFIX: &str = "gemini:";

fn bare_model(model: &str) -> &str {
    model.strip_prefix("models/").unwrap_or(model)
}

/// Keys of Gemini's OpenAPI-subset `Schema` object we pass through.
const SCHEMA_KEYS: &[&str] = &[
    "type",
    "format",
    "title",
    "description",
    "nullable",
    "enum",
    "items",
    "properties",
    "required",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "anyOf",
    "minLength",
    "maxLength",
    "pattern",
    "default",
    "example",
    "propertyOrdering",
    "minProperties",
    "maxProperties",
];

/// Reduce a JSON Schema to the subset Gemini accepts (unknown keys are rejected).
pub fn sanitize_schema(v: &Value) -> Value {
    let Some(obj) = v.as_object() else {
        return v.clone();
    };
    let mut out = Map::new();
    for (k, val) in obj {
        if !SCHEMA_KEYS.contains(&k.as_str()) {
            continue;
        }
        match k.as_str() {
            "properties" => {
                let props = val
                    .as_object()
                    .map(|p| {
                        p.iter()
                            .map(|(name, s)| (name.clone(), sanitize_schema(s)))
                            .collect::<Map<_, _>>()
                    })
                    .unwrap_or_default();
                out.insert(k.clone(), Value::Object(props));
            }
            "items" => {
                out.insert(k.clone(), sanitize_schema(val));
            }
            "anyOf" => {
                let arr = val
                    .as_array()
                    .map(|a| a.iter().map(sanitize_schema).collect())
                    .unwrap_or_default();
                out.insert(k.clone(), Value::Array(arr));
            }
            "type" => {
                // JSON Schema `["string","null"]` → `type: string, nullable: true`.
                if let Some(arr) = val.as_array() {
                    let non_null: Vec<&Value> =
                        arr.iter().filter(|t| t.as_str() != Some("null")).collect();
                    if non_null.len() < arr.len() {
                        out.insert("nullable".into(), json!(true));
                    }
                    if let Some(t) = non_null.first() {
                        out.insert(k.clone(), (*t).clone());
                    }
                } else {
                    out.insert(k.clone(), val.clone());
                }
            }
            _ => {
                out.insert(k.clone(), val.clone());
            }
        }
    }
    Value::Object(out)
}

/// Gemini 3 answers 400 when a step of the current turn has a tool call and no
/// signature, as after a switch to it in the middle of a turn. This value
/// stands for calls it didn't make itself.
/// https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
fn sign_foreign_calls(contents: &mut [Value]) {
    // A turn starts where the person says something. Prism's own reminders come
    // after tool results, and those may share a message with the next prompt.
    let said = |c: &Value| {
        c["parts"].as_array().is_some_and(|p| p.iter().any(|p| p.get("functionResponse").is_none() && !p["text"].as_str().is_some_and(|t| t.starts_with("<system-reminder>"))))
    };
    let turn = contents.iter().rposition(|c| c["role"] == "user" && said(c)).unwrap_or(0);
    for c in contents[turn..].iter_mut().filter(|c| c["role"] == "model") {
        let Some(parts) = c["parts"].as_array_mut() else { continue };
        if parts.iter().any(|p| p.get("thoughtSignature").is_some()) {
            continue;
        }
        if let Some(call) = parts.iter_mut().find(|p| p.get("functionCall").is_some()) {
            call["thoughtSignature"] = json!("skip_thought_signature_validator");
        }
    }
}

/// Convert neutral messages to Gemini `contents` (+ system texts from `Role::System`).
pub fn convert_messages(messages: &[Message]) -> (Vec<Value>, Vec<String>) {
    // call_id → function name (functionResponse needs the name).
    let mut names: HashMap<&str, &str> = HashMap::new();
    for m in messages {
        for (id, name, _) in m.tool_calls() {
            names.insert(id, name);
        }
    }
    let mut system = Vec::new();
    let mut out: Vec<(&'static str, Vec<Value>)> = Vec::new();
    for m in messages {
        let (role, parts): (&'static str, Vec<Value>) = match m.role {
            Role::System => {
                let t = m.text();
                if !t.is_empty() {
                    system.push(t);
                }
                continue;
            }
            Role::Assistant => {
                let mut sigs: Vec<String> = m
                    .parts
                    .iter()
                    .filter_map(|p| match p {
                        Part::Reasoning {
                            signature: Some(s), ..
                        } => s.strip_prefix(SIGNATURE_PREFIX).map(|s| s.to_string()),
                        _ => None,
                    })
                    .collect();
                sigs.reverse(); // pop() in order
                let has_calls = m.tool_calls().next().is_some();
                let mut parts = Vec::new();
                for p in &m.parts {
                    match p {
                        Part::Text { text } if !text.is_empty() => {
                            let mut part = json!({"text": text});
                            if !has_calls {
                                if let Some(s) = sigs.pop() {
                                    part["thoughtSignature"] = json!(s);
                                }
                            }
                            parts.push(part);
                        }
                        Part::ToolCall {
                            name, arguments, ..
                        } => {
                            let args = if arguments.is_object() && arguments.get("_raw").is_none() {
                                arguments.clone()
                            } else {
                                json!({})
                            };
                            let mut part = json!({"functionCall": {"name": name, "args": args}});
                            if let Some(s) = sigs.pop() {
                                part["thoughtSignature"] = json!(s);
                            }
                            parts.push(part);
                        }
                        _ => {}
                    }
                }
                ("model", parts)
            }
            Role::User | Role::Tool => {
                let mut parts = Vec::new();
                for p in &m.parts {
                    match p {
                        Part::ToolResult {
                            call_id,
                            content,
                            is_error,
                        } => {
                            let name = names.get(call_id.as_str()).copied().unwrap_or("unknown");
                            let response = if *is_error {
                                json!({"error": content})
                            } else {
                                json!({"content": content})
                            };
                            parts.push(
                                json!({"functionResponse": {"name": name, "response": response}}),
                            );
                        }
                        Part::Text { text } if !text.is_empty() => {
                            parts.push(json!({"text": text}))
                        }
                        Part::Image { mime, data } => {
                            parts.push(json!({"inlineData": {"mimeType": mime, "data": data}}))
                        }
                        _ => {}
                    }
                }
                ("user", parts)
            }
        };
        if parts.is_empty() {
            continue;
        }
        match out.last_mut() {
            Some((r, p)) if *r == role => p.extend(parts),
            _ => out.push((role, parts)),
        }
    }
    let contents = out
        .into_iter()
        .map(|(role, parts)| json!({"role": role, "parts": parts}))
        .collect();
    (contents, system)
}

fn thinking_config(model: &str, effort: Effort, caps: Option<&ReasoningCaps>) -> Value {
    let m = bare_model(model).to_ascii_lowercase();
    let include = effort != Effort::Off;
    if m.starts_with("gemini-3") {
        let offered = |e: Effort| caps.is_some_and(|c| c.levels.contains(&e));
        let level = match effort {
            Effort::Minimal | Effort::Medium if offered(effort) => Some(effort.as_api_str()),
            Effort::Off if offered(Effort::Minimal) => Some("minimal"),
            Effort::Off | Effort::Minimal | Effort::Low => Some("low"),
            Effort::Medium => None,
            Effort::High | Effort::XHigh | Effort::Max => Some("high"),
        };
        let mut c = json!({"includeThoughts": include});
        if let Some(l) = level {
            c["thinkingLevel"] = json!(l);
        }
        return c;
    }
    let budget = match effort {
        Effort::Off if m.contains("pro") => 128,
        Effort::Off => 0,
        Effort::Minimal => 512,
        Effort::Low => 1024,
        Effort::Medium => 8192,
        Effort::High => 24576,
        Effort::XHigh | Effort::Max if m.contains("pro") => 32768,
        Effort::XHigh | Effort::Max => 24576,
    };
    json!({"includeThoughts": include, "thinkingBudget": budget})
}

/// Build the `streamGenerateContent` request body.
pub fn build_request_body(req: &ModelRequest) -> Value {
    let (mut contents, extra_system) = convert_messages(&req.messages);
    if req.model.rsplit('/').next().unwrap_or_default().starts_with("gemini-3") {
        sign_foreign_calls(&mut contents);
    }
    let mut system: Vec<String> = req
        .system
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect();
    system.extend(extra_system);
    let mut body = Map::new();
    body.insert("contents".into(), Value::Array(contents));
    if !system.is_empty() {
        body.insert(
            "systemInstruction".into(),
            json!({"parts": [{"text": system.join("\n\n")}]}),
        );
    }
    if !req.tools.is_empty() {
        let decls: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut d = json!({"name": t.name, "description": t.description});
                let params = sanitize_schema(&t.parameters);
                // Gemini rejects an object schema with empty `properties`.
                let empty_obj = params
                    .get("properties")
                    .and_then(|p| p.as_object())
                    .map(|p| p.is_empty())
                    .unwrap_or(true);
                if !empty_obj {
                    d["parameters"] = params;
                }
                d
            })
            .collect();
        body.insert("tools".into(), json!([{"functionDeclarations": decls}]));
    }
    let mut gen = Map::new();
    if let Some(n) = req.max_output_tokens {
        gen.insert("maxOutputTokens".into(), json!(n));
    }
    if let Some(t) = req.temperature {
        gen.insert("temperature".into(), json!(t));
    }
    if let Some(p) = req.sampling.top_p {
        gen.insert("topP".into(), json!(p));
    }
    if let Some(k) = req.sampling.top_k {
        gen.insert("topK".into(), json!(k));
    }
    if let Some(seed) = req.sampling.seed {
        gen.insert("seed".into(), json!(seed % (i32::MAX as u64 + 1)));
    }
    if let Some(e) = req.effort {
        gen.insert(
            "thinkingConfig".into(),
            thinking_config(&req.model, e, req.reasoning.as_ref()),
        );
    }
    if !gen.is_empty() {
        body.insert("generationConfig".into(), Value::Object(gen));
    }
    Value::Object(body)
}

/// Streaming parser for Gemini SSE chunks (each a `GenerateContentResponse`).
#[derive(Debug, Default)]
pub struct GeminiParser {
    stop: Option<StopReason>,
    usage: Option<Usage>,
    any_tool: bool,
}

impl GeminiParser {
    pub fn new() -> Self {
        Self::default()
    }
}

fn map_finish(s: &str) -> StopReason {
    match s {
        "STOP" => StopReason::EndTurn,
        "MAX_TOKENS" => StopReason::MaxTokens,
        "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII" | "IMAGE_SAFETY" => {
            StopReason::ContentFilter
        }
        _ => StopReason::Other,
    }
}

impl SseParser for GeminiParser {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        let data = ev.data.trim();
        if data.is_empty() {
            return Ok(());
        }
        let v: Value = serde_json::from_str(data)
            .map_err(|e| ProviderError::Decode(format!("{e}: {data}")))?;
        if v.get("error").is_some() {
            return Err(in_stream_error(&v));
        }
        if let Some(c) = v
            .get("candidates")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
        {
            if let Some(parts) = c
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(|p| p.as_array())
            {
                for p in parts {
                    if let Some(sig) = p
                        .get("thoughtSignature")
                        .and_then(|s| s.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        out.push(StreamEvent::ReasoningSignature {
                            signature: format!("{SIGNATURE_PREFIX}{sig}"),
                        });
                    }
                    if let Some(fc) = p.get("functionCall") {
                        let id = fc
                            .get("id")
                            .and_then(|s| s.as_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| format!("call_{}", common::short_id()));
                        let name = fc
                            .get("name")
                            .and_then(|s| s.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                        self.any_tool = true;
                        out.push(StreamEvent::ToolCallStart {
                            id: id.clone(),
                            name,
                        });
                        out.push(StreamEvent::ToolCallArgsDelta {
                            id: id.clone(),
                            delta: args.to_string(),
                        });
                        out.push(StreamEvent::ToolCallEnd { id });
                    } else if let Some(t) = p
                        .get("text")
                        .and_then(|t| t.as_str())
                        .filter(|t| !t.is_empty())
                    {
                        if p.get("thought").and_then(|b| b.as_bool()).unwrap_or(false) {
                            out.push(StreamEvent::ReasoningDelta {
                                text: t.to_string(),
                            });
                        } else {
                            out.push(StreamEvent::TextDelta {
                                text: t.to_string(),
                            });
                        }
                    }
                }
            }
            if let Some(fr) = c.get("finishReason").and_then(|s| s.as_str()) {
                self.stop = Some(map_finish(fr));
            }
        } else if v
            .get("promptFeedback")
            .and_then(|f| f.get("blockReason"))
            .is_some()
        {
            self.stop = Some(StopReason::ContentFilter);
        }
        if let Some(u) = v.get("usageMetadata") {
            let g = |k: &str| u.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
            let thoughts = g("thoughtsTokenCount");
            self.usage = Some(Usage {
                input_tokens: g("promptTokenCount"),
                output_tokens: g("candidatesTokenCount") + thoughts,
                cached_input_tokens: g("cachedContentTokenCount"),
                reasoning_tokens: thoughts,
                cache_write_tokens: 0,
            });
        }
        Ok(())
    }

    fn is_finished(&self) -> bool {
        false // read to EOF: usage may follow the finishReason chunk
    }

    fn finish(&mut self, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError> {
        let Some(mut stop) = self.stop else {
            return Err(ProviderError::Network(
                "stream ended without finishReason".into(),
            ));
        };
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
    common::parse_sse_body(body, GeminiParser::new())
}

pub struct GeminiProvider {
    id: String,
    base_url: String,
    api_key: Option<String>,
    headers: HeaderMap,
    auth: Option<prism_config::AuthType>,
    client: reqwest::Client,
    meta: reqwest::Client,
}

impl GeminiProvider {
    pub fn new(id: &str, cfg: &ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            id: id.to_string(),
            base_url: cfg.base_url.clone(),
            api_key: api_key.filter(|k| !k.is_empty()),
            headers: common::extra_headers(&cfg.headers),
            auth: cfg.effective_auth(),
            client: common::http_client(),
            meta: common::meta_client(),
        }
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
            &[prism_config::AuthType::XGoogApiKey],
            self.api_key.as_deref(),
        )
    }
}

#[async_trait]
impl Provider for GeminiProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn stream(&self, request: ModelRequest) -> Result<EventStream, ProviderError> {
        let body = build_request_body(&request);
        let path = format!(
            "models/{}:streamGenerateContent?alt=sse",
            bare_model(&request.model)
        );
        stream_with_retry(|| {
            let rb = self
                .request(&self.client, reqwest::Method::POST, &path)
                .json(&body);
            async move {
                let resp = send_checked(rb).await?;
                Ok(drive_parser(
                    common::response_events(resp),
                    GeminiParser::new(),
                ))
            }
        })
        .await
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError> {
        let res = async {
            let rb = self
                .request(&self.meta, reqwest::Method::GET, "models?pageSize=1000")
                .timeout(common::LIST_TIMEOUT);
            let resp = send_checked(rb).await?;
            let v: Value = resp
                .json()
                .await
                .map_err(|e| ProviderError::Decode(e.to_string()))?;
            let list = v
                .get("models")
                .and_then(|m| m.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|m| {
                            let id = bare_model(m.get("name")?.as_str()?).to_string();
                            let chats = m
                                .get("supportedGenerationMethods")
                                .and_then(|s| s.as_array())
                                .map(|s| s.iter().any(|x| x.as_str() == Some("generateContent")))
                                .unwrap_or(true);
                            // Picture and video models needn't answer that way.
                            let makes = crate::images::makes(crate::images::host::Api::Gemini, &id);
                            if !chats && !makes {
                                return None;
                            }
                            Some(ModelInfo {
                                id,
                                name: m
                                    .get("displayName")
                                    .and_then(|x| x.as_str())
                                    .map(|s| s.to_string()),
                                provider_id: Some(self.id.clone()),
                                context_window: m.get("inputTokenLimit").and_then(|x| x.as_u64()),
                                max_output_tokens: m
                                    .get("outputTokenLimit")
                                    .and_then(|x| x.as_u64()),
                                supports_tools: Some(true),
                                supports_reasoning: m.get("thinking").and_then(|x| x.as_bool()),
                                outputs_image: makes.then_some(true),
                                ..Default::default()
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            Ok::<_, ProviderError>(list)
        }
        .await;
        res
    }
}

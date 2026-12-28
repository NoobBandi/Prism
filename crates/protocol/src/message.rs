//! Model-neutral conversation format. Provider adapters translate to/from this.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
    /// Carries `Part::ToolResult` parts answering the previous assistant tool calls.
    Tool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Part {
    Text {
        text: String,
    },
    Image {
        /// e.g. "image/png"
        mime: String,
        /// base64 (no data: prefix)
        data: String,
    },
    /// Model reasoning / thinking. `signature` is provider-specific opaque data
    /// (Anthropic thinking signature) that must be echoed back verbatim.
    Reasoning {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    ToolCall {
        id: String,
        name: String,
        /// Parsed JSON arguments. If the model produced invalid JSON the adapter
        /// stores `{"_raw": "<string>"}` so nothing is lost.
        arguments: serde_json::Value,
    },
    ToolResult {
        call_id: String,
        content: String,
        #[serde(default)]
        is_error: bool,
    },
    /// The provider's own copy of an assistant message, sent back to that
    /// provider verbatim instead of being rebuilt from the other parts (which
    /// still carry the text, reasoning and tool calls for everything else).
    /// Anthropic: the response's `content` array, in order — thinking blocks
    /// are bound to everything before them, so it must come back unchanged.
    Native {
        /// Adapter family, e.g. "anthropic".
        provider: String,
        /// Host that produced it; replayed only to the same host.
        origin: String,
        content: serde_json::Value,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub parts: Vec<Part>,
    /// An assistant reply's numbers (time to first token, speed, tokens,
    /// automatic continuations), kept so the conversation still shows them
    /// when reopened. Never sent to a model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats: Option<ReplyStats>,
}

/// What one assistant reply (one model response, with its automatic
/// continuations merged in) took. Times are milliseconds from the moment the
/// request was sent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ReplyStats {
    /// Request sent → the first streamed delta of any kind (reasoning included).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_token_ms: Option<u64>,
    /// Request sent → the first delta of visible text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_text_ms: Option<u64>,
    /// Request sent → the reply finished (continuations included).
    pub total_ms: u64,
    /// Prompt tokens of the (first) request.
    #[serde(default)]
    pub input_tokens: u64,
    /// Tokens the model produced (continuations included).
    #[serde(default)]
    pub output_tokens: u64,
    /// Decode speed: output tokens over the time after the first token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_per_sec: Option<f64>,
    /// Tool calls the reply made.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub tool_calls: u32,
    /// Times the reply was cut off by the output limit and continued automatically.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub continuations: u32,
}

fn is_zero_u32(n: &u32) -> bool {
    *n == 0
}

impl ReplyStats {
    /// Decode speed from the output tokens and the time after the first
    /// token. `None` when there is too little to measure (under 50 ms, or no
    /// output).
    pub fn decode_rate(output_tokens: u64, first_token_ms: Option<u64>, total_ms: u64) -> Option<f64> {
        let decode_ms = total_ms.saturating_sub(first_token_ms.unwrap_or(0));
        if output_tokens == 0 || decode_ms < 50 {
            return None;
        }
        Some(output_tokens as f64 * 1000.0 / decode_ms as f64)
    }
}

impl Message {
    /// A message with these parts and no stats.
    pub fn new(role: Role, parts: Vec<Part>) -> Self {
        Self { role, parts, stats: None }
    }
    pub fn user_text(text: impl Into<String>) -> Self {
        Self::new(Role::User, vec![Part::Text { text: text.into() }])
    }
    pub fn system_text(text: impl Into<String>) -> Self {
        Self::new(Role::System, vec![Part::Text { text: text.into() }])
    }
    pub fn assistant_text(text: impl Into<String>) -> Self {
        Self::new(Role::Assistant, vec![Part::Text { text: text.into() }])
    }
    /// Concatenated text of all `Part::Text` parts.
    pub fn text(&self) -> String {
        self.parts
            .iter()
            .filter_map(|p| match p {
                Part::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }
    pub fn tool_calls(&self) -> impl Iterator<Item = (&str, &str, &serde_json::Value)> {
        self.parts.iter().filter_map(|p| match p {
            Part::ToolCall {
                id,
                name,
                arguments,
            } => Some((id.as_str(), name.as_str(), arguments)),
            _ => None,
        })
    }
}

/// Unified reasoning effort, the union of what providers expose. Adapters map it
/// to provider parameters (OpenAI/DashScope `reasoning_effort`, Anthropic
/// `output_config.effort` or `thinking.budget_tokens`, Gemini `thinkingLevel` /
/// `thinkingBudget` ...). The engine first snaps it to a level the model supports
/// ([`Effort::nearest`] over [`ReasoningCaps::levels`]).
/// `None` in a request means "provider default / no explicit reasoning".
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Default,
)]
#[serde(rename_all = "snake_case")]
pub enum Effort {
    /// Explicitly disable reasoning where the provider allows it.
    #[serde(alias = "none")]
    Off,
    Minimal,
    Low,
    #[default]
    Medium,
    High,
    #[serde(rename = "xhigh", alias = "x_high")]
    XHigh,
    Max,
}

impl Effort {
    /// Every level, weakest first.
    pub const ALL: [Effort; 7] = [
        Effort::Off,
        Effort::Minimal,
        Effort::Low,
        Effort::Medium,
        Effort::High,
        Effort::XHigh,
        Effort::Max,
    ];

    /// Wire string used by effort-style APIs (`none` for [`Effort::Off`]).
    pub fn as_api_str(self) -> &'static str {
        match self {
            Effort::Off => "none",
            Effort::Minimal => "minimal",
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::XHigh => "xhigh",
            Effort::Max => "max",
        }
    }

    /// Parse a provider/catalog level name.
    pub fn from_api_str(s: &str) -> Option<Effort> {
        Some(match s.trim().to_ascii_lowercase().as_str() {
            "none" | "off" | "disabled" => Effort::Off,
            "minimal" | "min" => Effort::Minimal,
            "low" => Effort::Low,
            "medium" | "med" => Effort::Medium,
            "high" => Effort::High,
            "xhigh" | "x-high" | "x_high" | "extra_high" => Effort::XHigh,
            "max" | "maximum" => Effort::Max,
            _ => return None,
        })
    }

    /// The supported level closest to `self`: itself if offered; otherwise the
    /// strongest level below it (never silently switching thinking off), else
    /// the weakest level above it. `None` when `levels` is empty.
    pub fn nearest(self, levels: &[Effort]) -> Option<Effort> {
        if levels.contains(&self) {
            return Some(self);
        }
        let on: Vec<Effort> = levels
            .iter()
            .copied()
            .filter(|e| *e != Effort::Off)
            .collect();
        if self == Effort::Off {
            return on.iter().min().copied().or_else(|| levels.first().copied());
        }
        on.iter()
            .filter(|e| **e < self)
            .max()
            .copied()
            .or_else(|| on.iter().filter(|e| **e > self).min().copied())
            .or_else(|| levels.first().copied())
    }

    /// Default thinking-token budget for budget-style APIs (`None` = off).
    pub fn budget_tokens(self) -> Option<u32> {
        match self {
            Effort::Off => None,
            Effort::Minimal => Some(1024),
            Effort::Low => Some(2048),
            Effort::Medium => Some(8192),
            Effort::High => Some(16384),
            Effort::XHigh => Some(32768),
            Effort::Max => Some(65536),
        }
    }
}

/// What reasoning controls a model accepts (from the model catalog, or the
/// engine's built-in rules when the catalog has nothing).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ReasoningCaps {
    /// Selectable levels, weakest first. Contains [`Effort::Off`] when thinking
    /// can be switched off. Exactly `[Off, x]` means a plain on/off toggle.
    #[serde(default)]
    pub levels: Vec<Effort>,
    /// The API takes an explicit thinking-token budget (bounds when known).
    #[serde(default)]
    pub budget: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_min: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_max: Option<u32>,
    /// Level the provider uses when none is sent, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Effort>,
}

impl ReasoningCaps {
    /// Plain on/off switch (no graded levels).
    pub fn is_toggle(&self) -> bool {
        self.levels.len() == 2 && self.levels[0] == Effort::Off
    }

    /// Thinking-token budget for `effort`, clamped to the model's bounds.
    pub fn budget_for(&self, effort: Effort) -> Option<u32> {
        let b = effort.budget_tokens()?;
        let b = self.budget_max.map_or(b, |m| b.min(m));
        Some(self.budget_min.map_or(b, |m| b.max(m)))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    /// JSON Schema object for the arguments.
    pub parameters: serde_json::Value,
}

/// Sampling settings of a model (Settings › Providers › a model's 取樣參數).
/// Every field is optional: unset means the model's or the server's default,
/// and is never sent. Adapters send only what their API takes (see each
/// adapter's notes) and drop the rest, so a setting never causes a 400.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Sampling {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_k: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_p: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repetition_penalty: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_penalty: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frequency_penalty: Option<f64>,
    /// Output tokens per reply (the engine clamps it to the model's limit and
    /// the context left; requests carry it as `max_output_tokens`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,
}

impl Sampling {
    pub fn is_empty(&self) -> bool {
        *self == Sampling::default()
    }
}

/// A single request to a model, already in neutral form.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ModelRequest {
    pub model: String,
    /// System prompt (adapters place it where each API expects).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    pub messages: Vec<Message>,
    #[serde(default)]
    pub tools: Vec<ToolSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    /// The other sampling settings (top_p, top_k, min_p, penalties, seed).
    /// `temperature` and `max_output_tokens` above carry those two; the
    /// engine leaves them unset here.
    #[serde(default, skip_serializing_if = "Sampling::is_empty")]
    pub sampling: Sampling,
    /// The last message is a partial assistant reply to continue as it is
    /// (a server that continues the final message, e.g. vLLM
    /// `continue_final_message`). Adapters that can't ignore it; the engine
    /// only sets it for providers that say they can (the engine's
    /// `Provider::continues_final_message`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub continue_final: bool,
    /// The model's reasoning controls (set by the engine; adapters use it to pick
    /// the parameter shape and clamp budgets). `effort` is already snapped to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ReasoningCaps>,
    /// Per-model wire quirks from the catalog (models.dev v2 `compatibility`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compat: Option<ModelCompat>,
    /// Ask the provider to search the web itself (its hosted search tool:
    /// OpenAI Responses `web_search`, Anthropic `web_search`). Adapters that
    /// have no such tool ignore it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub web_search: bool,
    /// The conversation this request is a step of (a random id). Unset for
    /// one-off requests (summaries, titles): nothing comes back to their cache.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<String>,
    /// Writing to this model's prompt cache has a price of its own, so the
    /// cache may only work when a request marks what to keep.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paid_cache_writes: bool,
}

/// Per-model request quirks (models.dev v2 `api.*.compatibility`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ModelCompat {
    /// Field carrying reasoning text in Chat Completions messages
    /// (`reasoning_content` or `reasoning_details`); it must be sent back
    /// on assistant messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_field: Option<String>,
    /// `max_tokens` or `max_completion_tokens`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens_field: Option<String>,
}

impl ModelCompat {
    pub fn is_empty(&self) -> bool {
        self.reasoning_field.is_none() && self.max_tokens_field.is_none()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Portion of input served from cache (if reported).
    #[serde(default)]
    pub cached_input_tokens: u64,
    /// Portion of output that was reasoning (if reported).
    #[serde(default)]
    pub reasoning_tokens: u64,
    /// Portion of input written to the prompt cache (Anthropic bills it above
    /// the input price; others don't report it).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub cache_write_tokens: u64,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

impl Usage {
    pub fn total(&self) -> u64 {
        self.input_tokens + self.output_tokens
    }
    pub fn add(&mut self, other: &Usage) {
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cached_input_tokens += other.cached_input_tokens;
        self.reasoning_tokens += other.reasoning_tokens;
        self.cache_write_tokens += other.cache_write_tokens;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    ToolUse,
    MaxTokens,
    ContentFilter,
    /// The provider paused a long turn of its own tools (Anthropic
    /// `pause_turn`): send the message back as it is to let it continue.
    PauseTurn,
    Other,
}

/// Streaming event emitted by a provider adapter. Tool-call events are keyed by
/// `id` (adapters synthesize an id when the API only gives an index).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StreamEvent {
    TextDelta {
        text: String,
    },
    ReasoningDelta {
        text: String,
    },
    /// Opaque reasoning signature to attach to the current reasoning part.
    ReasoningSignature {
        signature: String,
    },
    ToolCallStart {
        id: String,
        name: String,
    },
    ToolCallArgsDelta {
        id: String,
        delta: String,
    },
    ToolCallEnd {
        id: String,
    },
    Usage {
        usage: Usage,
    },
    Done {
        stop_reason: StopReason,
    },
    /// One complete content block as the provider sent it (see [`Part::Native`]).
    NativeBlock {
        provider: String,
        origin: String,
        index: u64,
        block: serde_json::Value,
    },
    /// The provider dropped an earlier reasoning block it could no longer use
    /// (Anthropic `input_transformations`): `reason` such as
    /// `prefix_binding_mismatch`, `path` such as `messages.49.content.1`.
    ThinkingDropped {
        reason: String,
        #[serde(default)]
        path: String,
    },
    /// The provider's own web search (not a tool Prism runs): `done: false`
    /// when it starts, `done: true` with what it found.
    WebSearch {
        id: String,
        #[serde(default)]
        query: String,
        done: bool,
        #[serde(default)]
        sources: Vec<WebSource>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

/// A page a hosted web search returned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct WebSource {
    #[serde(default)]
    pub title: String,
    pub url: String,
}

/// What a model is for. Only `Chat` ones can hold a conversation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelKind {
    Chat,
    Image,
    Video,
    /// Text to speech.
    Speech,
    /// Speech to text.
    Transcription,
    Music,
    Embedding,
    Rerank,
    /// Talks live over a connection of its own.
    Realtime,
}

/// Static/dynamic information about a model (from the API and/or Models.dev).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ModelInfo {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    /// What it is for; `None`: nobody says, taken for a chat model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ModelKind>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
    #[serde(default)]
    pub supports_tools: Option<bool>,
    #[serde(default)]
    pub supports_reasoning: Option<bool>,
    #[serde(default)]
    pub supports_images: Option<bool>,
    /// USD per 1M tokens.
    #[serde(default)]
    pub input_price_per_mtok: Option<f64>,
    #[serde(default)]
    pub output_price_per_mtok: Option<f64>,
    /// USD per 1M input tokens read from the prompt cache.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_price_per_mtok: Option<f64>,
    /// USD per 1M input tokens written to the prompt cache.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_price_per_mtok: Option<f64>,
    /// Reasoning controls the model accepts (levels, toggle, budget).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ReasoningCaps>,
    /// The model produces images (an image-generation model, not a chat model).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs_image: Option<bool>,
    /// Training / maximum context of the model when the server runs it with a
    /// smaller configured window (`context_window` is what is actually usable).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_max: Option<u64>,
    /// Where `context_window` came from: `loaded` (running instance), `configured`
    /// (server/model setting), `server_default` (the server's default, model not
    /// loaded), `server` (reported by the endpoint), `catalog` (models.dev),
    /// `override` (user setting), `default` (Prism's fallback guess).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_source: Option<String>,
    /// Self-hosted: the model is currently loaded in memory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loaded: Option<bool>,
    /// `false` when capabilities are guessed (unknown model, no server metadata):
    /// the UI shows an "unverified" dot. `true` when confirmed by catalog,
    /// server metadata, a user override or a successful tool probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified: Option<bool>,
    /// Per-model wire quirks (not shown in the UI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compat: Option<ModelCompat>,
}

impl ModelInfo {
    /// Not known to be for something other than conversations.
    pub fn chats(&self) -> bool {
        matches!(self.kind, None | Some(ModelKind::Chat))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Unset sampling fields are never written; a request without any has no
    /// `sampling` key, and `continue_final` only appears when set.
    #[test]
    fn sampling_serializes_only_what_is_set() {
        assert_eq!(serde_json::to_string(&Sampling::default()).unwrap(), "{}");
        let s = Sampling { top_k: Some(20), min_p: Some(0.05), ..Default::default() };
        assert_eq!(serde_json::to_string(&s).unwrap(), r#"{"top_k":20,"min_p":0.05}"#);
        let r = ModelRequest { model: "m".into(), ..Default::default() };
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("sampling") && !json.contains("continue_final"), "{json}");
        let r = ModelRequest { model: "m".into(), sampling: s.clone(), continue_final: true, ..Default::default() };
        let back: ModelRequest = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
        assert_eq!(back.sampling, s);
        assert!(back.continue_final);
    }

    #[test]
    fn decode_rate_needs_output_and_time() {
        assert_eq!(ReplyStats::decode_rate(100, Some(500), 1_500), Some(100.0));
        assert_eq!(ReplyStats::decode_rate(0, Some(500), 1_500), None);
        assert_eq!(ReplyStats::decode_rate(10, Some(1_000), 1_020), None);
    }
}

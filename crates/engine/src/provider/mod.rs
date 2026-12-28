//! Provider adapter layer. Every adapter turns a neutral [`ModelRequest`] into a
//! stream of neutral [`StreamEvent`]s. Adding a model API never touches the agent loop.

use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use futures::Stream;
use prism_config::{ProviderConfig, ProviderKind};
use prism_protocol::{ErrorCode, ModelInfo, ModelRequest, ProviderErrorInfo, StreamEvent};

pub mod anthropic;
pub mod catalog;
pub mod common;
pub mod gemini;
pub mod kinds;
pub mod local;
pub mod openai_compat;
pub mod openai_responses;

pub use catalog::ModelCatalog;

pub type EventStream =
    Pin<Box<dyn Stream<Item = Result<StreamEvent, ProviderError>> + Send + 'static>>;

#[derive(Debug, Clone, thiserror::Error)]
pub enum ProviderError {
    #[error("authentication failed ({status}): {body}")]
    Auth { status: u16, body: String },
    #[error("rate limited (retry after {retry_after_secs:?}s): {body}")]
    RateLimited {
        retry_after_secs: Option<u64>,
        body: String,
    },
    #[error("context length exceeded: {0}")]
    ContextLengthExceeded(String),
    #[error("http {status}: {body}")]
    Http { status: u16, body: String },
    #[error("network error: {0}")]
    Network(String),
    #[error("decode error: {0}")]
    Decode(String),
    #[error("{0}")]
    Other(String),
    /// An error that already knows its plain-language code (never retried).
    #[error("{body}")]
    Coded {
        code: ErrorCode,
        status: Option<u16>,
        body: String,
    },
}

impl ProviderError {
    /// Whether retrying the same request may succeed.
    pub fn is_retryable(&self) -> bool {
        match self {
            ProviderError::RateLimited { .. } => true,
            // A refused connection or unknown host will not fix itself in a second.
            ProviderError::Network(m) => !matches!(
                network_code(m),
                ErrorCode::ConnectionRefused | ErrorCode::DnsFailed | ErrorCode::TlsFailed
            ),
            ProviderError::Http { status, .. } => *status >= 500,
            _ => false,
        }
    }

    /// Plain-language form (code + short message + raw detail). Callers add
    /// provider context with [`contextualize`].
    pub fn info(&self) -> ProviderErrorInfo {
        let detail = self.to_string();
        let base = |code: ErrorCode| ProviderErrorInfo::new(code).with_detail(detail.clone());
        match self {
            ProviderError::Auth { status, .. } => base(ErrorCode::AuthFailed).with_status(*status),
            ProviderError::RateLimited {
                retry_after_secs, ..
            } => {
                let mut i = base(ErrorCode::RateLimited).with_status(429);
                i.retry_after_secs = *retry_after_secs;
                i
            }
            ProviderError::ContextLengthExceeded(_) => base(ErrorCode::ContextLengthExceeded),
            ProviderError::Http { status, body } => {
                let code = if mentions_missing_model(body) {
                    ErrorCode::ModelNotFound
                } else {
                    match status {
                        404 | 405 => ErrorCode::NotFound,
                        500..=599 => ErrorCode::ServerError,
                        _ => ErrorCode::BadRequest,
                    }
                };
                base(code).with_status(*status)
            }
            ProviderError::Network(m) => base(network_code(m)),
            ProviderError::Decode(_) => base(ErrorCode::BadResponse),
            ProviderError::Other(_) => base(ErrorCode::Other),
            ProviderError::Coded { code, status, .. } => {
                let i = base(*code);
                match status {
                    Some(s) => i.with_status(*s),
                    None => i,
                }
            }
        }
    }
}

/// Classify a transport error message (see `common::map_reqwest_error`).
pub fn network_code(msg: &str) -> ErrorCode {
    let m = msg.to_ascii_lowercase();
    if m.contains("connection refused")
        || m.contains("os error 61")
        || m.contains("os error 111")
        || m.contains("os error 10061")
    {
        ErrorCode::ConnectionRefused
    } else if m.contains("dns error")
        || m.contains("failed to lookup")
        || m.contains("nodename nor servname")
        || m.contains("name or service not known")
        || m.contains("no such host")
    {
        ErrorCode::DnsFailed
    } else if m.contains("timed out") || m.contains("timeout") || m.contains("deadline") {
        ErrorCode::Timeout
    } else if m.contains("certificate")
        || m.contains("tls")
        || m.contains("ssl")
        || m.contains("handshake")
        || m.contains("invalidcontenttype")
        || m.contains("corrupt message")
    {
        ErrorCode::TlsFailed
    } else {
        ErrorCode::Network
    }
}

fn mentions_missing_model(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    (b.contains("model")
        && (b.contains("not found")
            || b.contains("does not exist")
            || b.contains("not exist")
            || b.contains("unknown model")
            || b.contains("no such model")
            || b.contains("invalid model")))
        || b.contains("model_not_found")
}

/// Add provider context to an error: id, self-hosted location/server, key URL
/// (auth errors) and a corrected base URL suggestion (404).
pub fn contextualize(
    mut info: ProviderErrorInfo,
    provider_id: &str,
    cfg: Option<&ProviderConfig>,
) -> ProviderErrorInfo {
    info.provider = Some(provider_id.to_string());
    let Some(cfg) = cfg else { return info };
    info.location = cfg.location.map(|l| l.as_str().to_string());
    info.server = cfg.server.clone();
    if info.code == ErrorCode::AuthFailed {
        info.key_url = cfg.key_url();
    }
    if info.code == ErrorCode::NotFound {
        info.suggested_url = suggest_base_url(cfg);
    }
    info
}

/// For a 404: toggle a trailing `/v1` (the most common mistake).
pub fn suggest_base_url(cfg: &ProviderConfig) -> Option<String> {
    if cfg.server.is_some() || cfg.kind == ProviderKind::Gemini {
        return None;
    }
    let base = cfg.base_url.trim_end_matches('/');
    let u = prism_config::endpoint::parse_loose(base).ok()?;
    if u.path.is_empty() {
        // The root already implies the standard path; nothing simple to suggest.
        return None;
    }
    if let Some(stripped) = base.strip_suffix("/v1") {
        Some(stripped.to_string())
    } else {
        Some(format!("{base}/v1"))
    }
}

#[async_trait]
pub trait Provider: Send + Sync {
    /// Provider id from config (e.g. "qwen").
    fn id(&self) -> &str;
    /// Start a streaming completion. Dropping the stream cancels the request.
    /// Implementations retry transient failures (429/5xx/network) that happen
    /// *before* the first event is produced.
    async fn stream(&self, request: ModelRequest) -> Result<EventStream, ProviderError>;
    /// The server continues a final (partial) assistant message as it is
    /// (`ModelRequest::continue_final`). Otherwise the engine continues a
    /// cut-off reply by adding a short user message after it.
    fn continues_final_message(&self) -> bool {
        false
    }
    /// Models available from this endpoint. Never falls back to configured
    /// models: a failed listing is an error (issue #5).
    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError>;
}

/// Build a provider adapter from config. The adapter receives the request
/// base (implied `/v1` etc. added, see `prism_config::endpoint`).
pub fn build_provider(
    id: &str,
    cfg: &ProviderConfig,
    api_key: Option<String>,
) -> Arc<dyn Provider> {
    let mut cfg = cfg.clone();
    cfg.base_url = cfg.request_base();
    match cfg.kind {
        ProviderKind::OpenaiCompat => {
            Arc::new(openai_compat::OpenAiCompatProvider::new(id, &cfg, api_key))
        }
        ProviderKind::Anthropic => Arc::new(anthropic::AnthropicProvider::new(id, &cfg, api_key)),
        ProviderKind::Gemini => Arc::new(gemini::GeminiProvider::new(id, &cfg, api_key)),
        ProviderKind::OpenaiResponses => Arc::new(openai_responses::OpenAiResponsesProvider::new(
            id, &cfg, api_key,
        )),
    }
}

/// The JSON body the adapter for `cfg` would send for `req` (tests, and
/// the mock bridge's request preview). Mirrors each adapter's `stream`
/// (without the retries that change a body after an error).
pub fn request_body(cfg: &ProviderConfig, req: &ModelRequest) -> serde_json::Value {
    let mut cfg = cfg.clone();
    cfg.base_url = cfg.request_base();
    match cfg.kind {
        ProviderKind::OpenaiCompat => {
            openai_compat::build_request_body(req, &openai_compat::CompatOptions::from_config(&cfg))
        }
        ProviderKind::Anthropic => anthropic::build_request_body(req, &cfg.base_url),
        ProviderKind::Gemini => gemini::build_request_body(req),
        ProviderKind::OpenaiResponses if cfg.auth == Some(prism_config::AuthType::Chatgpt) => {
            openai_responses::plan_request_body(req)
        }
        ProviderKind::OpenaiResponses => openai_responses::build_request_body(req),
    }
}

/// A provider that uses the user's ChatGPT plan (Sign in with ChatGPT).
pub fn build_chatgpt_provider(
    id: &str,
    cfg: &ProviderConfig,
    auth: Arc<crate::chatgpt::ChatGptAuth>,
) -> Arc<dyn Provider> {
    let mut cfg = cfg.clone();
    cfg.base_url = cfg.request_base();
    Arc::new(openai_responses::OpenAiResponsesProvider::with_chatgpt(id, &cfg, auth))
}

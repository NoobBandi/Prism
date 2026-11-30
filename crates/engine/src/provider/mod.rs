//! Provider adapter layer. Every adapter turns a neutral [`ModelRequest`] into a
//! stream of neutral [`StreamEvent`]s. Adding a model API never touches the agent loop.

use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use futures::Stream;
use prism_config::{ProviderConfig, ProviderKind};
use prism_protocol::{ModelInfo, ModelRequest, StreamEvent};

pub mod anthropic;
pub mod catalog;
pub mod common;
pub mod gemini;
pub mod openai_compat;
pub mod openai_responses;

pub use catalog::ModelCatalog;

pub type EventStream = Pin<Box<dyn Stream<Item = Result<StreamEvent, ProviderError>> + Send + 'static>>;

#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    #[error("authentication failed ({status}): {body}")]
    Auth { status: u16, body: String },
    #[error("rate limited (retry after {retry_after_secs:?}s): {body}")]
    RateLimited { retry_after_secs: Option<u64>, body: String },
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
}

impl ProviderError {
    /// Whether retrying the same request may succeed.
    pub fn is_retryable(&self) -> bool {
        match self {
            ProviderError::RateLimited { .. } | ProviderError::Network(_) => true,
            ProviderError::Http { status, .. } => *status >= 500,
            _ => false,
        }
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
    /// Models available from this endpoint (best effort).
    async fn list_models(&self) -> Result<Vec<ModelInfo>, ProviderError>;
}

/// Build a provider adapter from config.
pub fn build_provider(id: &str, cfg: &ProviderConfig, api_key: Option<String>) -> Arc<dyn Provider> {
    match cfg.kind {
        ProviderKind::OpenaiCompat => Arc::new(openai_compat::OpenAiCompatProvider::new(id, cfg, api_key)),
        ProviderKind::Anthropic => Arc::new(anthropic::AnthropicProvider::new(id, cfg, api_key)),
        ProviderKind::Gemini => Arc::new(gemini::GeminiProvider::new(id, cfg, api_key)),
        ProviderKind::OpenaiResponses => Arc::new(openai_responses::OpenAiResponsesProvider::new(id, cfg, api_key)),
    }
}

//! Plain-language provider errors.
//!
//! Every provider / config failure that reaches a front-end carries a stable
//! [`ErrorCode`] the UI localises, a short English `message` (fallback text,
//! CLI output) and the raw `detail` (shown under "details"). Extra fields give
//! the UI what it needs for the "next step" line (retry time, suggested URL,
//! key URL, available models ...).

use serde::{Deserialize, Serialize};

/// Stable error codes (snake_case on the wire). Never renamed; new codes may be added.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// 401/403: key wrong or lacking permission.
    AuthFailed,
    /// The server is up but wants a key (401/403 while no key was sent).
    NeedsKey,
    /// No key configured for a provider that requires one.
    MissingKey,
    /// 404 on the API path: base URL / `/v1` is probably wrong.
    NotFound,
    /// The provider does not serve the requested model.
    ModelNotFound,
    /// 429.
    RateLimited,
    /// TCP connection refused: server not running or not listening on this interface.
    ConnectionRefused,
    /// No response in time (server busy / loading a model).
    Timeout,
    /// Host name did not resolve.
    DnsFailed,
    /// TLS handshake / certificate problem (often http vs https mix-up).
    TlsFailed,
    /// Other network failure.
    Network,
    /// 5xx.
    ServerError,
    /// Other 4xx (bad parameters).
    BadRequest,
    /// The prompt does not fit the model's context window.
    ContextLengthExceeded,
    /// The response was not what the API should return (wrong server type / path).
    BadResponse,
    /// The URL / host could not be parsed.
    InvalidUrl,
    /// Config validation failed (see `detail` / `field`).
    InvalidConfig,
    /// Provider id not in config.
    UnknownProvider,
    /// The provider of a running conversation was deleted.
    ProviderDeleted,
    /// OS keyring read/write failed.
    KeyringFailed,
    /// Feature not available for this provider (e.g. image generation).
    Unsupported,
    /// ChatGPT plan: the plan's or Prism's usage limit was reached
    /// (`subscription_sharing_usage_limit_exceeded`). Manage usage in ChatGPT.
    PlanUsageLimit,
    /// ChatGPT plan use isn't available for this account, workspace, model
    /// or request (eligibility, policy, unsupported capability).
    PlanUnavailable,
    /// The ChatGPT sign-in ended (revoked, expired, disconnected): sign in again.
    SignInRequired,
    /// The account has no credit or quota left (402, Anthropic's "credit
    /// balance is too low", OpenAI's `insufficient_quota`): add credit with
    /// the provider. Retrying doesn't help.
    InsufficientCredit,
    /// Anything else.
    Other,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::AuthFailed => "auth_failed",
            ErrorCode::NeedsKey => "needs_key",
            ErrorCode::MissingKey => "missing_key",
            ErrorCode::NotFound => "not_found",
            ErrorCode::ModelNotFound => "model_not_found",
            ErrorCode::RateLimited => "rate_limited",
            ErrorCode::ConnectionRefused => "connection_refused",
            ErrorCode::Timeout => "timeout",
            ErrorCode::DnsFailed => "dns_failed",
            ErrorCode::TlsFailed => "tls_failed",
            ErrorCode::Network => "network",
            ErrorCode::ServerError => "server_error",
            ErrorCode::BadRequest => "bad_request",
            ErrorCode::ContextLengthExceeded => "context_length_exceeded",
            ErrorCode::BadResponse => "bad_response",
            ErrorCode::InvalidUrl => "invalid_url",
            ErrorCode::InvalidConfig => "invalid_config",
            ErrorCode::UnknownProvider => "unknown_provider",
            ErrorCode::ProviderDeleted => "provider_deleted",
            ErrorCode::KeyringFailed => "keyring_failed",
            ErrorCode::Unsupported => "unsupported",
            ErrorCode::PlanUsageLimit => "plan_usage_limit",
            ErrorCode::PlanUnavailable => "plan_unavailable",
            ErrorCode::SignInRequired => "sign_in_required",
            ErrorCode::InsufficientCredit => "insufficient_credit",
            ErrorCode::Other => "other",
        }
    }

    /// Default short English message for the code.
    pub fn default_message(self) -> &'static str {
        match self {
            ErrorCode::AuthFailed => "The API key is wrong or lacks permission.",
            ErrorCode::NeedsKey => "The server is running but needs an API key.",
            ErrorCode::MissingKey => "No API key is set for this provider.",
            ErrorCode::NotFound => "The URL path is wrong (check the base URL and /v1).",
            ErrorCode::ModelNotFound => "This provider does not have that model.",
            ErrorCode::RateLimited => "Rate limited by the provider. Try again later.",
            ErrorCode::ConnectionRefused => "Could not connect: the server is not running or does not accept outside connections.",
            ErrorCode::Timeout => "The server did not respond in time; it may still be loading a model.",
            ErrorCode::DnsFailed => "The host name could not be found.",
            ErrorCode::TlsFailed => "Secure connection failed (http/https mismatch or bad certificate).",
            ErrorCode::Network => "Network error.",
            ErrorCode::ServerError => "The provider had an internal error.",
            ErrorCode::BadRequest => "The provider rejected the request.",
            ErrorCode::ContextLengthExceeded => "The conversation is too long for this model.",
            ErrorCode::BadResponse => "The server answered with something unexpected; is this the right server type and URL?",
            ErrorCode::InvalidUrl => "The address is not a valid URL.",
            ErrorCode::InvalidConfig => "The settings are not valid.",
            ErrorCode::UnknownProvider => "This provider does not exist.",
            ErrorCode::ProviderDeleted => "This conversation's provider was deleted.",
            ErrorCode::KeyringFailed => "Could not access the system keychain.",
            ErrorCode::Unsupported => "Not supported by this provider.",
            ErrorCode::PlanUsageLimit => "ChatGPT plan usage limit reached. Review it in ChatGPT settings → Usage.",
            ErrorCode::PlanUnavailable => "ChatGPT plan use isn't available for this account or request.",
            ErrorCode::SignInRequired => "Sign in with ChatGPT again.",
            ErrorCode::InsufficientCredit => "The account has no credit or quota left. Add credit in the provider's billing settings.",
            ErrorCode::Other => "Something went wrong.",
        }
    }
}

impl std::fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A plain-language error for the UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderErrorInfo {
    pub code: ErrorCode,
    /// Short English sentence (UI localises by `code` instead).
    pub message: String,
    /// Raw error (HTTP body, transport error ...), for "details".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// HTTP status when there was one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    /// 429: seconds until retry, when the server said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    /// 404: a corrected base URL worth trying.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_url: Option<String>,
    /// Where to get a key (auth errors on preset providers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_url: Option<String>,
    /// Provider id the error is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Self-hosted location (`local`/`lan`/`cloud`) so the UI picks the right help text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    /// Self-hosted server type (`ollama`, `lmstudio` ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// Config field the error is about (validation errors), e.g. `base_url`, `default`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// `model_not_found`: models the provider does offer (may be truncated).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
}

impl ProviderErrorInfo {
    pub fn new(code: ErrorCode) -> Self {
        Self {
            code,
            message: code.default_message().to_string(),
            detail: None,
            status: None,
            retry_after_secs: None,
            suggested_url: None,
            key_url: None,
            provider: None,
            location: None,
            server: None,
            field: None,
            models: None,
        }
    }

    pub fn with_message(mut self, m: impl Into<String>) -> Self {
        self.message = m.into();
        self
    }
    pub fn with_detail(mut self, d: impl Into<String>) -> Self {
        let d = d.into();
        self.detail = (!d.is_empty()).then_some(d);
        self
    }
    pub fn with_status(mut self, s: u16) -> Self {
        self.status = Some(s);
        self
    }
    pub fn with_field(mut self, f: impl Into<String>) -> Self {
        self.field = Some(f.into());
        self
    }
    pub fn with_provider(mut self, p: impl Into<String>) -> Self {
        self.provider = Some(p.into());
        self
    }

    /// JSON text used as the bridge `err` string of commands that fail with a
    /// structured error (`JSON.parse(err)` on the UI side).
    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| self.message.clone())
    }
}

impl std::fmt::Display for ProviderErrorInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            Some(d) if !d.is_empty() => write!(f, "{} ({})", self.message, d),
            _ => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for ProviderErrorInfo {}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [ErrorCode; 26] = [
        ErrorCode::AuthFailed,
        ErrorCode::NeedsKey,
        ErrorCode::MissingKey,
        ErrorCode::NotFound,
        ErrorCode::ModelNotFound,
        ErrorCode::RateLimited,
        ErrorCode::ConnectionRefused,
        ErrorCode::Timeout,
        ErrorCode::DnsFailed,
        ErrorCode::TlsFailed,
        ErrorCode::Network,
        ErrorCode::ServerError,
        ErrorCode::BadRequest,
        ErrorCode::ContextLengthExceeded,
        ErrorCode::BadResponse,
        ErrorCode::InvalidUrl,
        ErrorCode::InvalidConfig,
        ErrorCode::UnknownProvider,
        ErrorCode::ProviderDeleted,
        ErrorCode::KeyringFailed,
        ErrorCode::Unsupported,
        ErrorCode::PlanUsageLimit,
        ErrorCode::PlanUnavailable,
        ErrorCode::SignInRequired,
        ErrorCode::InsufficientCredit,
        ErrorCode::Other,
    ];

    /// The UI looks its words up by the code: both ways of writing it agree.
    #[test]
    fn a_code_is_written_the_same_everywhere() {
        for c in ALL {
            assert_eq!(serde_json::to_string(&c).unwrap(), format!("\"{}\"", c.as_str()));
            assert_eq!(serde_json::from_str::<ErrorCode>(&format!("\"{c}\"")).unwrap(), c);
            assert!(c.default_message().ends_with('.') || c.default_message().ends_with('?'), "{c}");
        }
    }

    #[test]
    fn only_what_is_known_is_sent() {
        let e = ProviderErrorInfo::new(ErrorCode::Timeout).with_detail("");
        let v: serde_json::Value = serde_json::from_str(&e.to_json_string()).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 2, "{v}");
        assert_eq!(v["code"], "timeout");
        let e = e.with_status(504).with_provider("p").with_field("base_url").with_message("Slow.").with_detail("upstream");
        assert_eq!(serde_json::from_str::<ProviderErrorInfo>(&e.to_json_string()).unwrap(), e);
        assert_eq!(e.to_string(), "Slow. (upstream)");
    }
}

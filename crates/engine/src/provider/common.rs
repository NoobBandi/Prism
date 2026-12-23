//! Shared plumbing for provider adapters: HTTP client, error mapping, retries,
//! SSE decoding and small helpers.
//!
//! Never log API keys: request headers are never logged; only URLs, status codes
//! and (truncated) response bodies are.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::time::Duration;

use futures::{Stream, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};

use super::{EventStream, ProviderError};
use prism_protocol::{ErrorCode, Message, Part, Role, StreamEvent};

/// Max retries (in addition to the first attempt) for retryable failures that
/// happen before the first stream event.
pub(crate) const MAX_RETRIES: u32 = 3;
const BASE_BACKOFF_MS: u64 = 500;
const MAX_BACKOFF_SECS: u64 = 30;

/// A decoded server-sent event (only the fields adapters care about).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    /// Event type (`"message"` when the server sent no `event:` line).
    pub event: String,
    pub data: String,
}

/// Timeout for model listing / model metadata requests (issue #10: a local
/// server busy loading a model must not spin forever).
pub const LIST_TIMEOUT: Duration = Duration::from_secs(12);
/// Overall timeout of every non-streaming request made with [`meta_client`].
pub const META_CLIENT_TIMEOUT: Duration = Duration::from_secs(30);

/// Build the shared HTTP client for streaming completions (connect timeout
/// plus a per-chunk idle timeout in [`response_events`]; no overall timeout
/// because answers can stream for minutes).
pub(crate) fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(90))
        .user_agent(concat!("prism/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Client for metadata requests (`/models`, native server APIs, probes):
/// short connect timeout and an overall request timeout.
pub fn meta_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(META_CLIENT_TIMEOUT)
        .pool_idle_timeout(Duration::from_secs(30))
        .user_agent(concat!("prism/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Attach the API key the way the provider expects. `auth: None` (legacy
/// config without preset) uses `fallback`; `AuthType::None` still sends a key
/// the user entered (as Bearer), and never sends anything without one.
pub(crate) fn apply_auth(
    mut rb: reqwest::RequestBuilder,
    auth: Option<prism_config::AuthType>,
    fallback: &[prism_config::AuthType],
    key: Option<&str>,
) -> reqwest::RequestBuilder {
    use prism_config::AuthType;
    let Some(k) = key.filter(|k| !k.is_empty()) else {
        return rb;
    };
    let styles: Vec<AuthType> = match auth {
        Some(AuthType::None) => vec![AuthType::Bearer],
        Some(a) => vec![a],
        None => fallback.to_vec(),
    };
    for s in styles {
        rb = match s {
            AuthType::Bearer | AuthType::None | AuthType::Chatgpt => rb.bearer_auth(k),
            AuthType::XApiKey => rb.header("x-api-key", k),
            AuthType::ApiKey => rb.header("api-key", k),
            AuthType::XGoogApiKey => rb.header("x-goog-api-key", k),
        };
    }
    rb
}

/// Join a base URL and a path, tolerating trailing/leading slashes.
pub(crate) fn join_url(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

/// Lowercased host of a URL (best effort, no `url` crate dependency).
pub(crate) fn host_of(base_url: &str) -> String {
    let s = base_url.split("://").nth(1).unwrap_or(base_url);
    let host = s.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit('@').next().unwrap_or(host);
    // strip port (ignore IPv6 brackets edge cases)
    let host = if host.starts_with('[') {
        host
    } else {
        host.split(':').next().unwrap_or(host)
    };
    host.to_ascii_lowercase()
}

/// Convert user-configured extra headers into a `HeaderMap` (invalid entries skipped).
pub(crate) fn extra_headers(headers: &BTreeMap<String, String>) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            map.insert(name, val);
        } else {
            tracing::warn!(header = %k, "ignoring invalid extra header");
        }
    }
    map
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

/// Whether an error body talks about exceeding the context window.
pub(crate) fn mentions_context_length(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    [
        "context length",
        "context_length",
        "context window",
        "maximum context",
        "too long",
        "too many tokens",
        "prompt is too long",
        "input is too long",
        "exceeds the maximum",
        "max_tokens_exceeded",
        "reduce the length",
        "range of input length",
    ]
    .iter()
    .any(|needle| b.contains(needle))
}

/// Whether an error body says the account is out of credit or quota (not
/// a temporary rate limit and not a bad request: retrying won't help).
pub fn mentions_no_credit(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    [
        "credit balance is too low",
        "insufficient_quota",
        "exceeded your current quota",
        "insufficient balance",
        "insufficient_balance",
        "insufficient credit",
        "insufficient_credit",
        "not enough credits",
        "arrearage",
    ]
    .iter()
    .any(|n| b.contains(n))
        || body.contains("余额不足")
        || body.contains("餘額不足")
}

/// Map a non-success HTTP status (+ body, + Retry-After) to a [`ProviderError`].
pub fn map_http_error(status: u16, body: &str, retry_after: Option<u64>) -> ProviderError {
    let body = truncate(body, 4000);
    if status == 402 || (matches!(status, 400 | 403 | 429) && mentions_no_credit(&body)) {
        return ProviderError::Coded { code: ErrorCode::InsufficientCredit, status: Some(status), body: format!("http {status}: {body}") };
    }
    match status {
        401 | 403 => ProviderError::Auth { status, body },
        429 => ProviderError::RateLimited {
            retry_after_secs: retry_after,
            body,
        },
        400 | 413 | 422 if mentions_context_length(&body) => {
            ProviderError::ContextLengthExceeded(body)
        }
        _ => ProviderError::Http { status, body },
    }
}

fn parse_retry_after(headers: &HeaderMap) -> Option<u64> {
    let v = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    v.trim()
        .parse::<f64>()
        .ok()
        .map(|s| s.ceil().max(0.0) as u64)
}

pub(crate) fn map_reqwest_error(e: reqwest::Error) -> ProviderError {
    // reqwest errors may include the URL but never headers. Its Display hides
    // the cause ("error sending request"), so append the source chain:
    // "Connection refused", "dns error", "certificate" … drive the
    // plain-language error code.
    let mut msg = e.to_string();
    let mut src = std::error::Error::source(&e);
    while let Some(s) = src {
        let t = s.to_string();
        if !msg.contains(&t) {
            msg.push_str(": ");
            msg.push_str(&t);
        }
        src = s.source();
    }
    if e.is_timeout() && !msg.to_ascii_lowercase().contains("timed out") {
        msg.push_str(" (timed out)");
    }
    ProviderError::Network(msg)
}

/// Send a request and turn non-2xx responses into errors.
pub(crate) async fn send_checked(
    req: reqwest::RequestBuilder,
) -> Result<reqwest::Response, ProviderError> {
    let resp = req.send().await.map_err(map_reqwest_error)?;
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let retry_after = parse_retry_after(resp.headers());
    let body = resp.text().await.unwrap_or_default();
    tracing::debug!(status = status.as_u16(), body = %truncate(&body, 500), "provider http error");
    Err(map_http_error(status.as_u16(), &body, retry_after))
}

fn backoff(attempt: u32, err: &ProviderError) -> Duration {
    if let ProviderError::RateLimited {
        retry_after_secs: Some(s),
        ..
    } = err
    {
        return Duration::from_secs((*s).min(MAX_BACKOFF_SECS));
    }
    let ms = BASE_BACKOFF_MS.saturating_mul(1u64 << attempt.min(6));
    Duration::from_millis(ms.min(MAX_BACKOFF_SECS * 1000))
}

/// Run `make` (which performs the request and returns the event stream) with
/// retries. The first event is awaited inside the retry loop, so transient
/// failures that occur before any output are retried transparently; once an
/// event has been produced, errors are passed through to the consumer.
pub(crate) async fn stream_with_retry<F, Fut>(make: F) -> Result<EventStream, ProviderError>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<EventStream, ProviderError>>,
{
    let mut attempt = 0u32;
    loop {
        let err = match make().await {
            Ok(mut stream) => match stream.next().await {
                Some(Ok(first)) => {
                    let head = futures::stream::once(async move { Ok(first) });
                    return Ok(Box::pin(head.chain(stream)));
                }
                Some(Err(e)) => e,
                None => return Err(ProviderError::Decode("empty response stream".into())),
            },
            Err(e) => e,
        };
        if attempt >= MAX_RETRIES || !err.is_retryable() {
            return Err(err);
        }
        let wait = backoff(attempt, &err);
        tracing::warn!(attempt = attempt + 1, wait_ms = wait.as_millis() as u64, error = %err, "retrying provider request");
        tokio::time::sleep(wait).await;
        attempt += 1;
    }
}

/// Decode a byte stream into SSE events. Handles `data:` with or without the
/// space after the colon (DashScope's Anthropic endpoint omits it), CRLF line
/// endings, comments, and a final event that lacks the trailing blank line.
pub fn sse_events<S, B, E>(bytes: S) -> impl Stream<Item = Result<SseEvent, ProviderError>> + Send
where
    S: Stream<Item = Result<B, E>> + Send + 'static,
    B: AsRef<[u8]> + Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    use eventsource_stream::Eventsource;
    // Append a blank line so a final unterminated event is still dispatched.
    let bytes = bytes
        .map(|r| r.map(|b| b.as_ref().to_vec()))
        .chain(futures::stream::once(async { Ok(b"\n\n".to_vec()) }));
    bytes.eventsource().map(|r| match r {
        Ok(ev) => Ok(SseEvent {
            event: ev.event,
            data: ev.data,
        }),
        Err(eventsource_stream::EventStreamError::Transport(e)) => {
            Err(ProviderError::Network(e.to_string()))
        }
        Err(e) => Err(ProviderError::Decode(e.to_string())),
    })
}

/// Max silence between two chunks of a streaming response before we give up.
pub(crate) const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

/// SSE events of an HTTP response body, with an idle timeout between chunks.
pub(crate) fn response_events(
    resp: reqwest::Response,
) -> impl Stream<Item = Result<SseEvent, ProviderError>> + Send {
    let body = Box::pin(resp.bytes_stream());
    let timed = futures::stream::unfold(body, |mut body| async move {
        match tokio::time::timeout(STREAM_IDLE_TIMEOUT, body.next()).await {
            Ok(Some(Ok(b))) => Some((Ok(b), body)),
            Ok(Some(Err(e))) => Some((Err(e.to_string()), body)),
            Ok(None) => None,
            Err(_) => Some((
                Err(format!("no data for {}s", STREAM_IDLE_TIMEOUT.as_secs())),
                body,
            )),
        }
    });
    sse_events(timed)
}

/// A stateful SSE → [`StreamEvent`] translator. One per response.
pub trait SseParser: Send + 'static {
    /// Handle one SSE event. Return `Err` for in-stream API errors.
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError>;
    /// Whether the parser has seen the provider's terminal event (stop reading).
    fn is_finished(&self) -> bool;
    /// Called once at end of input: flush pending tool calls, usage and `Done`.
    /// Returns `Err` when the stream ended prematurely (no terminal event).
    fn finish(&mut self, out: &mut Vec<StreamEvent>) -> Result<(), ProviderError>;
}

/// Drive a parser over an SSE event stream producing neutral events.
pub(crate) fn drive_parser<S, P>(sse: S, parser: P) -> EventStream
where
    S: Stream<Item = Result<SseEvent, ProviderError>> + Send + 'static,
    P: SseParser,
{
    let st = (Box::pin(sse), parser, false);
    let s = futures::stream::unfold(st, |(mut sse, mut parser, done)| async move {
        if done {
            return None;
        }
        let mut out = Vec::new();
        loop {
            if parser.is_finished() {
                return Some((finish_batch(&mut parser, out), (sse, parser, true)));
            }
            match sse.next().await {
                Some(Ok(ev)) => {
                    if let Err(e) = parser.on_event(&ev, &mut out) {
                        // Emit what we have, then the error, then stop.
                        let mut items: Vec<Result<StreamEvent, ProviderError>> =
                            out.into_iter().map(Ok).collect();
                        items.push(Err(e));
                        return Some((Err(items), (sse, parser, true)));
                    }
                    if !out.is_empty() {
                        return Some((Ok(out), (sse, parser, false)));
                    }
                }
                Some(Err(e)) => {
                    let mut items: Vec<Result<StreamEvent, ProviderError>> =
                        out.into_iter().map(Ok).collect();
                    items.push(Err(e));
                    return Some((Err(items), (sse, parser, true)));
                }
                None => {
                    return Some((finish_batch(&mut parser, out), (sse, parser, true)));
                }
            }
        }
    });
    Box::pin(s.flat_map(|batch| {
        let items: Vec<Result<StreamEvent, ProviderError>> = match batch {
            Ok(evs) => evs.into_iter().map(Ok).collect(),
            Err(items) => items,
        };
        futures::stream::iter(items)
    }))
}

type Batch = Result<Vec<StreamEvent>, Vec<Result<StreamEvent, ProviderError>>>;

fn finish_batch<P: SseParser>(parser: &mut P, mut out: Vec<StreamEvent>) -> Batch {
    match parser.finish(&mut out) {
        Ok(()) => Ok(out),
        Err(e) => {
            let mut items: Vec<Result<StreamEvent, ProviderError>> =
                out.into_iter().map(Ok).collect();
            items.push(Err(e));
            Err(items)
        }
    }
}

/// Parse a complete SSE body (e.g. a recorded fixture) with `parser`.
/// Returns all events up to the first error.
pub fn parse_sse_body<P: SseParser>(
    body: &str,
    parser: P,
) -> Result<Vec<StreamEvent>, ProviderError> {
    let bytes = body.as_bytes().to_vec();
    // Feed in small uneven chunks to exercise chunk-boundary handling.
    let chunks: Vec<Result<Vec<u8>, std::convert::Infallible>> =
        bytes.chunks(37).map(|c| Ok(c.to_vec())).collect();
    let sse = sse_events(futures::stream::iter(chunks));
    let stream = drive_parser(sse, parser);
    futures::executor::block_on(async move {
        let mut out = Vec::new();
        futures::pin_mut!(stream);
        while let Some(item) = stream.next().await {
            out.push(item?);
        }
        Ok(out)
    })
}

/// Parse tool-call argument JSON; invalid JSON is preserved as `{"_raw": "..."}`.
pub fn parse_tool_args(raw: &str) -> serde_json::Value {
    if raw.trim().is_empty() {
        return serde_json::json!({});
    }
    serde_json::from_str(raw).unwrap_or_else(|_| serde_json::json!({ "_raw": raw }))
}

/// Serialize tool-call arguments back to a JSON string for APIs that want strings.
pub fn tool_args_string(args: &serde_json::Value) -> String {
    if let Some(raw) = args.get("_raw").and_then(|v| v.as_str()) {
        if args.as_object().map(|o| o.len() == 1).unwrap_or(false) {
            return raw.to_string();
        }
    }
    if args.is_null() {
        return "{}".into();
    }
    serde_json::to_string(args).unwrap_or_else(|_| "{}".into())
}

/// Map an in-stream error object (`{"error": {...}}` or `{"type":"error","error":{...}}`)
/// to a [`ProviderError`]. Status-like codes are honoured when present.
pub(crate) fn in_stream_error(v: &serde_json::Value) -> ProviderError {
    let err = v.get("error").unwrap_or(v);
    let msg = err
        .get("message")
        .and_then(|m| m.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| err.to_string());
    let code = err.get("code").and_then(|c| {
        c.as_u64()
            .or_else(|| c.as_str().and_then(|s| s.parse().ok()))
    });
    let kind = err.get("type").and_then(|t| t.as_str()).unwrap_or("");
    let status = match (code, kind) {
        (Some(c), _) if (400..600).contains(&c) => c as u16,
        (_, "rate_limit_error") => 429,
        (_, "overloaded_error") => 529,
        (_, "api_error") => 500,
        (_, "authentication_error") => 401,
        (_, "permission_error") => 403,
        (_, "invalid_request_error") => 400,
        _ => 0,
    };
    if status == 0 {
        if mentions_no_credit(&err.to_string()) {
            return ProviderError::Coded { code: ErrorCode::InsufficientCredit, status: None, body: truncate(&err.to_string(), 4000) };
        }
        if mentions_context_length(&msg) {
            return ProviderError::ContextLengthExceeded(msg);
        }
        return ProviderError::Other(format!(
            "provider stream error: {}",
            truncate(&err.to_string(), 4000)
        ));
    }
    map_http_error(status, &msg, None)
}

/// Signature prefixes produced by the Chat Completions adapter (Gemini thought
/// signatures, OpenRouter `reasoning_details`); other adapters must not send
/// them as their own signatures.
pub const GEMINI_SIG_PREFIX: &str = "gemini:";
pub const OPENROUTER_DETAILS_PREFIX: &str = "openrouter:";

pub fn is_foreign_signature(sig: &str) -> bool {
    // The Responses API's are stored as JSON.
    sig.starts_with(GEMINI_SIG_PREFIX) || sig.starts_with(OPENROUTER_DETAILS_PREFIX) || sig.starts_with('{')
}

/// Which tool call ids a service takes. After a switch of models the history
/// carries ids another service made up (Kimi's are `functions.read_file:0`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallIds {
    /// `^[a-zA-Z0-9_-]+$` (Claude), at most this long (OpenAI: 40).
    UpTo(usize),
    /// Exactly nine letters and digits (Mistral).
    Nine,
}

impl CallIds {
    pub const CLAUDE: Self = Self::UpTo(64);
    pub const OPENAI_CHAT: Self = Self::UpTo(40);
    pub const OPENAI_RESPONSES: Self = Self::UpTo(64);

    fn takes(self, id: &str) -> bool {
        match self {
            Self::UpTo(n) => !id.is_empty() && id.len() <= n && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
            Self::Nine => id.len() == 9 && id.bytes().all(|b| b.is_ascii_alphanumeric()),
        }
    }

    /// An id this service takes, always the same for the same `id` and `nth`.
    fn make(self, id: &str, nth: usize) -> String {
        // FNV-1a: must not change between runs, the ids are part of the cached prompt.
        let mut h = format!("{id}#{nth}").bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3));
        match self {
            Self::Nine => (0..9)
                .map(|_| {
                    let c = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[(h % 62) as usize];
                    h /= 62;
                    c as char
                })
                .collect(),
            Self::UpTo(n) => {
                let word: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).take(n - 17).collect();
                format!("{word}_{h:016x}")
            }
        }
    }
}

/// The history with every tool call id in a form the service takes and used
/// once; results follow their calls. Messages that are `verbatim` (sent back
/// as the service wrote them) keep theirs.
pub fn portable_call_ids<'a>(messages: &'a [Message], rule: CallIds, verbatim: impl Fn(&Message) -> bool) -> Cow<'a, [Message]> {
    // How often each id was called so far, and what its last call is named now.
    let mut seen: HashMap<String, (usize, String)> = HashMap::new();
    let mut out = Cow::Borrowed(messages);
    for (i, m) in messages.iter().enumerate() {
        let keep = m.role == Role::Assistant && verbatim(m);
        for (j, p) in m.parts.iter().enumerate() {
            let (id, now) = match p {
                Part::ToolCall { id, .. } => {
                    let nth = seen.get(id).map_or(0, |(n, _)| n + 1);
                    let now = if keep || (nth == 0 && rule.takes(id)) { id.clone() } else { rule.make(id, nth) };
                    seen.insert(id.clone(), (nth, now.clone()));
                    (id, now)
                }
                Part::ToolResult { call_id, .. } => match seen.get(call_id) {
                    Some((_, now)) => (call_id, now.clone()),
                    None if rule.takes(call_id) => continue,
                    None => (call_id, rule.make(call_id, 0)),
                },
                _ => continue,
            };
            if *id != now {
                match &mut out.to_mut()[i].parts[j] {
                    Part::ToolCall { id, .. } => *id = now,
                    Part::ToolResult { call_id, .. } => *call_id = now,
                    _ => {}
                }
            }
        }
    }
    out
}

/// Short random suffix for synthesized ids.
pub(crate) fn short_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_parsing() {
        assert_eq!(
            host_of("https://Token-Plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
            "token-plan.ap-southeast-1.maas.aliyuncs.com"
        );
        assert_eq!(host_of("http://localhost:11434/v1"), "localhost");
        assert_eq!(host_of("api.openai.com/v1"), "api.openai.com");
    }

    #[test]
    fn join() {
        assert_eq!(join_url("http://x/v1/", "/models"), "http://x/v1/models");
    }

    #[test]
    fn error_mapping() {
        assert!(matches!(
            map_http_error(401, "bad key", None),
            ProviderError::Auth { status: 401, .. }
        ));
        assert!(matches!(
            map_http_error(403, "", None),
            ProviderError::Auth { status: 403, .. }
        ));
        assert!(matches!(
            map_http_error(429, "slow down", Some(7)),
            ProviderError::RateLimited {
                retry_after_secs: Some(7),
                ..
            }
        ));
        assert!(matches!(
            map_http_error(
                400,
                "This model's maximum context length is 8192 tokens",
                None
            ),
            ProviderError::ContextLengthExceeded(_)
        ));
        assert!(matches!(
            map_http_error(400, "Range of input length should be [1, 98304]", None),
            ProviderError::ContextLengthExceeded(_)
        ));
        assert!(matches!(
            map_http_error(400, "bad param", None),
            ProviderError::Http { status: 400, .. }
        ));
        let e = map_http_error(503, "overloaded", None);
        assert!(e.is_retryable());
    }

    /// Out of credit is its own error (a real conversation showed Anthropic's
    /// "credit balance is too low" as "The provider rejected the request"),
    /// and is not retried like a rate limit.
    #[test]
    fn no_credit_is_its_own_error() {
        let anthropic = r#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}"#;
        let openai = r#"{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}"#;
        for (status, body) in [(400, anthropic), (429, openai), (402, "Insufficient Balance")] {
            let e = map_http_error(status, body, None);
            assert_eq!(e.info().code, ErrorCode::InsufficientCredit, "{status} {body}");
            assert_eq!(e.info().status, Some(status));
            assert!(!e.is_retryable());
        }
        let v: serde_json::Value = serde_json::from_str(openai).unwrap();
        assert_eq!(in_stream_error(&v).info().code, ErrorCode::InsufficientCredit);
        let v: serde_json::Value = serde_json::from_str(anthropic).unwrap();
        assert_eq!(in_stream_error(&v).info().code, ErrorCode::InsufficientCredit);
        // A plain rate limit stays one.
        assert!(matches!(map_http_error(429, "slow down", None), ProviderError::RateLimited { .. }));
    }

    #[test]
    fn sse_no_space_and_unterminated() {
        let body =
            "event:ping\ndata:{\"a\":1}\n\nevent: x\r\ndata: {\"b\":2}\r\n\r\n: comment\ndata:last";
        let chunks: Vec<Result<Vec<u8>, std::convert::Infallible>> =
            vec![Ok(body.as_bytes().to_vec())];
        let evs: Vec<_> = futures::executor::block_on(
            sse_events(futures::stream::iter(chunks)).collect::<Vec<_>>(),
        )
        .into_iter()
        .map(|r| r.unwrap())
        .collect();
        assert_eq!(
            evs,
            vec![
                SseEvent {
                    event: "ping".into(),
                    data: "{\"a\":1}".into()
                },
                SseEvent {
                    event: "x".into(),
                    data: "{\"b\":2}".into()
                },
                SseEvent {
                    event: "message".into(),
                    data: "last".into()
                },
            ]
        );
    }

    #[test]
    fn args_roundtrip() {
        assert_eq!(parse_tool_args("{\"a\":1}"), serde_json::json!({"a":1}));
        assert_eq!(parse_tool_args(""), serde_json::json!({}));
        let bad = parse_tool_args("{\"a\":");
        assert_eq!(bad, serde_json::json!({"_raw":"{\"a\":"}));
        assert_eq!(tool_args_string(&bad), "{\"a\":");
    }

    #[tokio::test]
    async fn retry_then_success() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::Arc;
        let calls = Arc::new(AtomicU32::new(0));
        let c = calls.clone();
        let s = stream_with_retry(move || {
            let c = c.clone();
            async move {
                let n = c.fetch_add(1, Ordering::SeqCst);
                if n < 2 {
                    Err(ProviderError::Http {
                        status: 503,
                        body: "x".into(),
                    })
                } else {
                    let ev: EventStream =
                        Box::pin(futures::stream::iter(vec![Ok(StreamEvent::TextDelta {
                            text: "hi".into(),
                        })]));
                    Ok(ev)
                }
            }
        })
        .await
        .unwrap();
        let evs: Vec<_> = s.collect().await;
        assert_eq!(evs.len(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn no_retry_on_auth() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::Arc;
        let calls = Arc::new(AtomicU32::new(0));
        let c = calls.clone();
        let r = stream_with_retry(move || {
            let c = c.clone();
            async move {
                c.fetch_add(1, Ordering::SeqCst);
                Err::<EventStream, _>(ProviderError::Auth {
                    status: 401,
                    body: "x".into(),
                })
            }
        })
        .await;
        assert!(matches!(r, Err(ProviderError::Auth { .. })));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}

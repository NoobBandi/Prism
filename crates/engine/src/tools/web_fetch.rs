//! `web_fetch`: read one public web page over http(s) and return its main text
//! as Markdown-ish plain text.
//!
//! Safety: only `http`/`https` URLs without userinfo; the host is resolved and
//! refused when any address is loopback / private / link-local / CGNAT /
//! multicast / otherwise non-public (SSRF guard). The resolved address is
//! pinned for the connection so DNS cannot rebind between the check and the
//! connect. Redirects are followed manually (max 5) with the same checks on
//! every hop.

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use prism_protocol::ApprovalKind;
use reqwest::header::ACCEPT;
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::util::parse_args;
use super::{Tool, ToolContext, ToolError, ToolOutput};

/// `max_chars` default and bounds.
pub const DEFAULT_MAX_CHARS: usize = 40_000;
pub const MIN_MAX_CHARS: usize = 1_000;
pub const MAX_MAX_CHARS: usize = 200_000;
/// Response bodies larger than this are cut.
pub const MAX_BODY_BYTES: usize = 5 * 1024 * 1024;
/// HTML past this size is not converted (protects the parser).
pub const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
/// Manual redirects.
pub const MAX_REDIRECTS: usize = 5;
pub const CONNECT_TIMEOUT_SECS: u64 = 10;
pub const REQUEST_TIMEOUT_SECS: u64 = 30;
/// Longest URL shown in the approval dialog.
const MAX_DESC_URL_CHARS: usize = 200;

pub struct WebFetch;

#[derive(Deserialize)]
struct Args {
    url: String,
    #[serde(default)]
    max_chars: Option<usize>,
}

#[async_trait]
impl Tool for WebFetch {
    fn name(&self) -> &str {
        "web_fetch"
    }
    fn description(&self) -> &str {
        "Fetch one public web page over http(s) and return its main text as Markdown-ish plain \
         text (headings, lists, links as `[text](url)`, fenced code). Use it to read documentation, \
         articles, API references or any URL the user mentions. Only public internet addresses are \
         allowed: localhost, private, link-local and cloud-metadata addresses are refused, and files \
         on disk cannot be read with this tool. It does not run JavaScript and refuses non-text \
         responses such as PDFs and images. `max_chars` (default 40000) caps the returned text. \
         Don't guess deep links (made-up paths usually don't exist): when you don't know the exact \
         URL, fetch a search page such as https://html.duckduckgo.com/html/?q=your+terms or the \
         site's front page, and follow the links it gives."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Absolute http(s) URL of the page to read."},
                "max_chars": {"type": "integer", "minimum": MIN_MAX_CHARS, "maximum": MAX_MAX_CHARS,
                              "description": "Maximum characters of page text to return (default 40000)."}
            },
            "required": ["url"],
            "additionalProperties": false
        })
    }
    /// Reaches the network, so the user approves every call
    /// ("approve for session" then allows all fetches in the conversation).
    fn is_read_only(&self) -> bool {
        false
    }
    /// It asks for approval (it reaches the network) but never touches files.
    fn changes_files(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, _ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let a: Args = parse_args(args)?;
        Ok(ApprovalKind::Other { description: format!("fetch {}", clip_chars(&a.url, MAX_DESC_URL_CHARS)) })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let a: Args = parse_args(&args)?;
        let max_chars = clamp_max_chars(a.max_chars);
        let url = parse_url(&a.url)?;
        let out = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            r = fetch_page(url, max_chars, &SystemResolver, &ctx.cancel) => match r {
                Ok(o) => o,
                Err(e @ FetchError::Message(_)) => ToolOutput::err(e.message()),
                Err(FetchError::Error(e)) => return Err(e),
            },
        };
        Ok(out)
    }
}

/// A fetch failure. `Message` is returned as `ToolOutput::err` so the model
/// reads the exact text; `Error` is a tool-level error (bad arguments, cancel).
#[derive(Debug)]
enum FetchError {
    Message(String),
    Error(ToolError),
}

impl From<ToolError> for FetchError {
    fn from(e: ToolError) -> Self {
        FetchError::Error(e)
    }
}

impl FetchError {
    /// Text shown to the model for this failure.
    fn message(&self) -> String {
        match self {
            FetchError::Message(m) => m.clone(),
            FetchError::Error(e) => e.to_string(),
        }
    }
}

/// `max_chars` default and bounds (values outside the range are clamped).
fn clamp_max_chars(v: Option<usize>) -> usize {
    v.unwrap_or(DEFAULT_MAX_CHARS).clamp(MIN_MAX_CHARS, MAX_MAX_CHARS)
}

/// Parse and syntactically validate the URL: scheme must be http/https and no
/// userinfo is allowed (it could leak credentials to another host).
fn parse_url(raw: &str) -> Result<Url, ToolError> {
    let trimmed = raw.trim();
    let url = Url::parse(trimmed)
        .map_err(|e| ToolError::InvalidArgs(format!("not a valid URL: {trimmed}: {e}")))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(ToolError::Failed(format!(
            "web_fetch only reads http(s) URLs; {trimmed} uses the {} scheme.",
            url.scheme()
        )));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ToolError::Failed(
            "web_fetch does not accept URLs containing a user name or password.".to_string(),
        ));
    }
    Ok(url)
}

fn clip_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

/// Names that never point at a public host.
fn forbidden_hostname(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal")
}

/// Addresses that must never be fetched: loopback, private, link-local, CGNAT,
/// multicast, broadcast, unspecified, IPv6 unique-local, and IPv4-mapped (or
/// compatible) IPv6 forms of all of those.
pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.is_broadcast()
                // CGNAT 100.64.0.0/10 and the "this network" 0.0.0.0/8 block.
                || (o[0] == 100 && o[1] & 0xC0 == 64)
                || o[0] == 0
                // IETF protocol assignments 192.0.0.0/24, benchmarking
                // 198.18.0.0/15, reserved 240.0.0.0/4.
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || (o[0] == 198 && o[1] & 0xFE == 18)
                || o[0] >= 240
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            if v6.is_loopback() || v6.is_unspecified() {
                return true;
            }
            // Multicast ff00::/8, link-local fe80::/10, site-local fec0::/10,
            // unique-local fc00::/7.
            if s[0] & 0xFF00 == 0xFF00
                || s[0] & 0xFFC0 == 0xFE80
                || s[0] & 0xFFC0 == 0xFEC0
                || s[0] & 0xFE00 == 0xFC00
            {
                return true;
            }
            // Tunnels that carry an IPv4 address: Teredo 2001::/32 (refused
            // outright), 6to4 2002::/16, NAT64 64:ff9b::/96 and 64:ff9b:1::/48.
            if s[0] == 0x2001 && s[1] == 0 {
                return true;
            }
            let v4 = |hi: u16, lo: u16| Ipv4Addr::new((hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8);
            if s[0] == 0x2002 {
                return is_forbidden_ip(IpAddr::V4(v4(s[1], s[2])));
            }
            if s[0] == 0x0064 && s[1] == 0xFF9B && (s[2..6].iter().all(|x| *x == 0) || s[2] == 1) {
                return is_forbidden_ip(IpAddr::V4(v4(s[6], s[7])));
            }
            // IPv4-compatible (::a.b.c.d) and IPv4-mapped (::ffff:a.b.c.d).
            if s[..5].iter().all(|x| *x == 0) {
                let v4 = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
                return is_forbidden_ip(IpAddr::V4(v4));
            }
            false
        }
    }
}

fn ssrf_error(host: &str) -> FetchError {
    FetchError::Message(format!(
        "web_fetch only reads public internet addresses; {host} is a local or private address."
    ))
}

/// DNS lookup, injectable so the redirect/SSRF logic is testable without a
/// network (a fake resolver can simulate DNS rebinding).
#[async_trait]
pub trait HostResolver: Send + Sync {
    async fn lookup(&self, host: &str, port: u16) -> io::Result<Vec<IpAddr>>;
}

pub struct SystemResolver;

#[async_trait]
impl HostResolver for SystemResolver {
    async fn lookup(&self, host: &str, port: u16) -> io::Result<Vec<IpAddr>> {
        let addrs = tokio::net::lookup_host((host, port)).await?;
        Ok(addrs.map(|a| a.ip()).collect())
    }
}

/// Host text of a URL, with the brackets stripped from IPv6 literals.
fn host_of(url: &Url) -> Result<String, FetchError> {
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| FetchError::Message(format!("web_fetch: URL has no host: {url}")))?;
    Ok(host.to_string())
}

fn host_is_ip_literal(host: &str) -> Option<IpAddr> {
    let h = host.strip_prefix('[').unwrap_or(host);
    let h = h.strip_suffix(']').unwrap_or(h);
    h.parse::<IpAddr>().ok()
}

/// Check one hop: scheme, host name and every resolved address. Returns the
/// client pinned to the checked address.
async fn checked_client(url: &Url, resolver: &dyn HostResolver) -> Result<Client, FetchError> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(FetchError::Message(format!(
            "web_fetch only reads http(s) URLs; {url} uses the {} scheme.",
            url.scheme()
        )));
    }
    // Checked on every hop: a redirect must not introduce credentials.
    if !url.username().is_empty() || url.password().is_some() {
        return Err(FetchError::Message(
            "web_fetch does not accept URLs containing a user name or password.".to_string(),
        ));
    }
    let host = host_of(url)?;
    if forbidden_hostname(&host) {
        return Err(ssrf_error(&host));
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let literal = host_is_ip_literal(&host);
    let addrs = match literal {
        Some(ip) => vec![ip],
        None => resolver
            .lookup(&host, port)
            .await
            .map_err(|e| FetchError::Message(format!("could not resolve {host}: {e}")))?,
    };
    if addrs.is_empty() {
        return Err(FetchError::Message(format!(
            "could not resolve {host}: no addresses"
        )));
    }
    if addrs.iter().any(|a| is_forbidden_ip(*a)) {
        return Err(ssrf_error(&host));
    }
    let mut b = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        // A proxy would resolve the host itself and bypass the pinned address.
        .no_proxy()
        .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .user_agent(user_agent());
    if literal.is_none() {
        // Pin the connection to the address we vetted (no DNS rebinding).
        if let Some(ip) = addrs.first() {
            b = b.resolve(&host, SocketAddr::new(*ip, port));
        }
    }
    b.build().map_err(|e| FetchError::Message(format!("web_fetch: {e}")))
}

fn user_agent() -> String {
    format!("Prism/{}", env!("CARGO_PKG_VERSION"))
}

const ACCEPT_VALUE: &str = "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5";

// ---------------------------------------------------------------------------
// Fetch loop
// ---------------------------------------------------------------------------

/// What to do with a text body.
#[derive(Debug, PartialEq, Eq)]
enum PageKind {
    Html,
    Plain,
    /// Not a text response: carries the MIME type.
    NotText(String),
}

struct Fetched {
    url: Url,
    status: u16,
    reason: String,
    is_html: bool,
    text: String,
    /// The body was cut at [`MAX_BODY_BYTES`].
    body_truncated: bool,
}

/// GET `url`, following at most [`MAX_REDIRECTS`] redirects by hand so the
/// SSRF and scheme checks run on every hop.
async fn fetch_page(
    url: Url,
    max_chars: usize,
    resolver: &dyn HostResolver,
    cancel: &CancellationToken,
) -> Result<ToolOutput, FetchError> {
    let page = fetch_raw(url, resolver, cancel).await?;
    let title = if page.is_html { extract_title(&page.text) } else { None };
    let mut notes = Vec::new();
    let text = if page.is_html {
        let (t, capped) = html_to_text(&page.text, Some(&page.url));
        if capped {
            notes.push(format!("page HTML beyond {} MB was not read", MAX_HTML_BYTES / (1024 * 1024)));
        }
        t
    } else {
        page.text.clone()
    };
    if page.body_truncated {
        notes.push(format!(
            "response body truncated at {} MB",
            MAX_BODY_BYTES / (1024 * 1024)
        ));
    }
    if page.status >= 400 {
        return Ok(ToolOutput::err(http_error_message(
            page.status,
            &page.reason,
            &page.url,
            &text,
        )));
    }
    let text = if text.trim().is_empty() {
        "(no readable text found in this page)".to_string()
    } else {
        text
    };
    Ok(ToolOutput::ok(render_page(
        &page.url,
        title.as_deref(),
        &text,
        max_chars,
        &notes,
    )))
}

/// GET `url` for a Keep working check: its status and readable text (at most
/// `max_chars`), under web_fetch's own rules (http(s) only, no private or
/// local addresses on any hop, the redirect limit). Err: why it couldn't.
pub async fn fetch_status(url: &str, max_chars: usize, cancel: &CancellationToken) -> Result<(u16, String), String> {
    let url = parse_url(url).map_err(|e| e.to_string())?;
    let page = match fetch_raw(url, &SystemResolver, cancel).await {
        Ok(p) => p,
        Err(FetchError::Message(m)) => return Err(m),
        Err(FetchError::Error(e)) => return Err(e.to_string()),
    };
    let text = if page.is_html { html_to_text(&page.text, Some(&page.url)).0 } else { page.text };
    Ok((page.status, text.chars().take(max_chars).collect()))
}

/// Error text for a failed HTTP status: status line, the first 500
/// characters of the extracted text, and what to do next.
fn http_error_message(status: u16, reason: &str, url: &Url, text: &str) -> String {
    let snippet: String = text.trim().chars().take(500).collect();
    let next = match status {
        // Most 404s in real conversations were guessed URLs, tried one after another.
        404 | 410 => "This address doesn't exist. Don't guess another URL: search for the page \
            (https://html.duckduckgo.com/html/?q=your+terms) or open the site's front page and follow its links.",
        429 => "The site is limiting requests: don't retry it right away; wait, or use another source.",
        401 | 403 => "The site refuses this request (it may need a login or block automated readers): use another source.",
        _ => "",
    };
    if next.is_empty() {
        format!("HTTP {status} {reason} from {url}\n{snippet}")
    } else {
        format!("HTTP {status} {reason} from {url}\n{snippet}\n\n{next}")
    }
}

/// Follows `url` to where it leads, every hop checked. The answer's body is not read yet.
async fn reach(
    mut url: Url,
    accept: &'static str,
    resolver: &dyn HostResolver,
    cancel: &CancellationToken,
) -> Result<(Url, reqwest::Response), FetchError> {
    for hop in 0..=MAX_REDIRECTS {
        if cancel.is_cancelled() {
            return Err(FetchError::Error(ToolError::Cancelled));
        }
        let client = checked_client(&url, resolver).await?;
        let resp = client
            .get(url.clone())
            .header(ACCEPT, accept)
            .send()
            .await
            .map_err(|e| FetchError::Message(describe_request_error(&url, &e)))?;
        let location = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        match location {
            Some(loc) if resp.status().is_redirection() => {
                let next = redirect_target(&url, &loc).map_err(FetchError::Message)?;
                if hop == MAX_REDIRECTS {
                    return Err(FetchError::Message(format!(
                        "web_fetch followed {} redirects and stopped; the last URL was {next}.",
                        MAX_REDIRECTS
                    )));
                }
                url = next;
            }
            _ => return Ok((url, resp)),
        }
    }
    Err(FetchError::Message(format!(
        "web_fetch followed more than {} redirects.",
        MAX_REDIRECTS
    )))
}

/// GET a picture somebody asked to see, under web_fetch's own rules (http(s)
/// only, no private or local addresses on any hop). At most `max` bytes.
pub async fn fetch_picture(url: &str, max: usize) -> Result<Vec<u8>, String> {
    picture_from(url, max, &SystemResolver).await
}

async fn picture_from(url: &str, max: usize, resolver: &dyn HostResolver) -> Result<Vec<u8>, String> {
    let words = |e: FetchError| match e {
        FetchError::Message(m) => m,
        FetchError::Error(e) => e.to_string(),
    };
    let cancel = CancellationToken::new();
    let url = parse_url(url).map_err(|e| e.to_string())?;
    let (url, resp) = reach(url, "image/*,*/*;q=0.5", resolver, &cancel).await.map_err(words)?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} from {url}", resp.status().as_u16()));
    }
    match read_body(resp, max, &cancel).await.map_err(words)? {
        (_, true) => Err("picture_too_large".into()),
        (bytes, false) => Ok(bytes),
    }
}

async fn fetch_raw(
    url: Url,
    resolver: &dyn HostResolver,
    cancel: &CancellationToken,
) -> Result<Fetched, FetchError> {
    let (url, resp) = reach(url, ACCEPT_VALUE, resolver, cancel).await?;
    let status = resp.status();
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let (bytes, body_truncated) = read_body(resp, MAX_BODY_BYTES, cancel).await?;
    let kind = page_kind(&ctype);
    if let PageKind::NotText(mime) = kind {
        return Err(FetchError::Message(format!(
            "{mime} is not a text page; web_fetch reads web pages only."
        )));
    }
    let text = decode_body(&bytes, charset_of(&ctype).as_deref());
    Ok(Fetched {
        url,
        status: status.as_u16(),
        reason: status.canonical_reason().unwrap_or("").to_string(),
        is_html: kind == PageKind::Html,
        text,
        body_truncated,
    })
}

/// Resolve a `Location` header against the current URL; non-http(s) targets are
/// refused (the SSRF check runs again on the new host in the next hop).
fn redirect_target(base: &Url, location: &str) -> Result<Url, String> {
    let next = base
        .join(location)
        .map_err(|e| format!("redirect from {base} is not a valid URL: {e}"))?;
    if next.scheme() != "http" && next.scheme() != "https" {
        return Err(format!(
            "web_fetch stopped after a redirect to {next} (only http(s) is allowed)."
        ));
    }
    Ok(next)
}

/// Stream the body, stopping at `max` bytes.
async fn read_body(
    resp: reqwest::Response,
    max: usize,
    cancel: &CancellationToken,
) -> Result<(Vec<u8>, bool), FetchError> {
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        let chunk = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(FetchError::Error(ToolError::Cancelled)),
            c = stream.next() => c,
        };
        let chunk = match chunk {
            None => break,
            Some(Err(e)) => {
                if buf.is_empty() {
                    return Err(FetchError::Message(format!("web_fetch: {e}")));
                }
                break;
            }
            Some(Ok(c)) => c,
        };
        let room = max.saturating_sub(buf.len());
        if chunk.len() > room {
            buf.extend_from_slice(&chunk[..room]);
            truncated = true;
            break;
        }
        buf.extend_from_slice(&chunk);
    }
    Ok((buf, truncated))
}

fn describe_request_error(url: &Url, e: &reqwest::Error) -> String {
    if e.is_timeout() {
        format!("web_fetch timed out after {REQUEST_TIMEOUT_SECS}s: {url}")
    } else if e.is_connect() {
        format!("could not connect to {url}: {e}")
    } else {
        format!("web_fetch failed for {url}: {e}")
    }
}

/// Classify the response by its Content-Type.
fn page_kind(content_type: &str) -> PageKind {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() {
        // No Content-Type: treat the body as plain text.
        return PageKind::Plain;
    }
    match mime.as_str() {
        "text/html" | "application/xhtml+xml" | "text/xhtml" => PageKind::Html,
        "text/plain" | "text/markdown" | "text/md" | "application/json" | "application/ld+json"
        | "application/xml" | "text/xml" | "text/csv" | "text/tab-separated-values"
        | "application/javascript" | "text/javascript" | "application/x-sh" | "application/toml"
        | "application/yaml" | "application/x-yaml" => PageKind::Plain,
        _ if mime.starts_with("text/") => PageKind::Plain,
        _ => PageKind::NotText(mime),
    }
}

/// `charset=` parameter of a Content-Type, lowercased.
fn charset_of(content_type: &str) -> Option<String> {
    for part in content_type.split(';').skip(1) {
        let mut kv = part.splitn(2, '=');
        if !kv.next().unwrap_or("").trim().eq_ignore_ascii_case("charset") {
            continue;
        }
        let v = kv
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .to_ascii_lowercase();
        if !v.is_empty() {
            return Some(v);
        }
    }
    None
}

/// Decode the body. UTF-8 is decoded strictly; anything else (or invalid
/// UTF-8) falls back to lossy UTF-8 — no extra decoding crates are pulled in.
fn decode_body(bytes: &[u8], charset: Option<&str>) -> String {
    let utf8 = matches!(charset, None | Some("utf-8") | Some("utf8"));
    if utf8 {
        if let Ok(s) = std::str::from_utf8(bytes) {
            return s.to_string();
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// `URL:` / `Title:` header followed by the text cut on a line boundary.
fn render_page(url: &Url, title: Option<&str>, text: &str, max_chars: usize, notes: &[String]) -> String {
    let shown = text.trim();
    let total = shown.chars().count();
    let (body, cut) = if total <= max_chars {
        (shown.to_string(), false)
    } else {
        // Cut at `max_chars`, then back off to the previous line boundary.
        let byte_idx = shown
            .char_indices()
            .nth(max_chars)
            .map(|(i, _)| i)
            .unwrap_or(shown.len());
        let head = &shown[..byte_idx];
        let end = match head.rfind('\n') {
            Some(i) if i > 0 => i,
            _ => head.len(),
        };
        (head[..end].trim_end().to_string(), true)
    };
    let mut out = String::new();
    out.push_str(&format!("URL: {url}\n"));
    out.push_str(&format!(
        "Title: {}\n\n",
        title.map(collapse_ws).filter(|t| !t.is_empty()).unwrap_or_else(|| "(none)".to_string())
    ));
    out.push_str(&body);
    out.push('\n');
    if cut {
        out.push_str(&format!(
            "[… truncated: showed {} of {total} characters]\n",
            body.chars().count()
        ));
    }
    for n in notes {
        out.push_str(&format!("[… {n}]\n"));
    }
    out
}

// ---------------------------------------------------------------------------
// HTML tokenizer (tolerant: never panics on broken markup)
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
enum TokKind {
    Text,
    /// Comment, `<!DOCTYPE>`, `<?…>`: dropped.
    Ignorable,
    Open,
    Close,
}

#[derive(Debug)]
struct Token<'a> {
    kind: TokKind,
    name: String,
    attrs: Vec<(String, String)>,
    self_closing: bool,
    text: &'a str,
    start: usize,
    end: usize,
}

fn is_ws_byte(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
}

fn is_name_byte(b: u8) -> bool {
    matches!(b, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b':' | b'.')
}

struct Tokenizer<'a> {
    html: &'a str,
    pos: usize,
}

/// Longest tag name / attribute name we bother to look at.
const MAX_NAME_BYTES: usize = 48;
/// Attributes parsed per tag.
const MAX_ATTRS: usize = 48;

impl<'a> Tokenizer<'a> {
    fn new(html: &'a str) -> Self {
        Self { html, pos: 0 }
    }

    fn b(&self, i: usize) -> Option<u8> {
        self.html.as_bytes().get(i).copied()
    }

    fn token(&mut self, kind: TokKind, start: usize, end: usize) -> Token<'a> {
        self.pos = end;
        Token {
            kind,
            name: String::new(),
            attrs: Vec::new(),
            self_closing: false,
            text: &self.html[start..end],
            start,
            end,
        }
    }

    fn next(&mut self) -> Option<Token<'a>> {
        if self.pos >= self.html.len() {
            return None;
        }
        if self.b(self.pos) != Some(b'<') {
            let start = self.pos;
            let end = self.html[start..].find('<').map(|i| start + i).unwrap_or(self.html.len());
            return Some(self.token(TokKind::Text, start, end));
        }
        let rest = &self.html[self.pos..];
        if rest.starts_with("<!--") {
            let end = rest.find("-->").map(|i| self.pos + i + 3).unwrap_or(self.html.len());
            return Some(self.token(TokKind::Ignorable, self.pos, end));
        }
        if rest.starts_with("<!") {
            // <!DOCTYPE html>, <![CDATA[…]]>: skip to the closing '>'.
            let end = rest.find('>').map(|i| self.pos + i + 1).unwrap_or(self.html.len());
            return Some(self.token(TokKind::Ignorable, self.pos, end));
        }
        if rest.starts_with("<?") {
            let end = rest.find("?>").map(|i| self.pos + i + 2).unwrap_or_else(|| {
                rest.find('>').map(|i| self.pos + i + 1).unwrap_or(self.html.len())
            });
            return Some(self.token(TokKind::Ignorable, self.pos, end));
        }
        Some(self.tag_token())
    }

    fn tag_token(&mut self) -> Token<'a> {
        let base = self.pos;
        let bytes = self.html.as_bytes();
        let close = self.b(base + 1) == Some(b'/');
        // `j` is an absolute index into `self.html` from here on.
        let mut j = base + if close { 2 } else { 1 };
        let name_start = j;
        while j < bytes.len() && is_name_byte(bytes[j]) {
            j += 1;
        }
        if j == name_start {
            // A stray '<': plain text.
            return self.token(TokKind::Text, base, base + 1);
        }
        let name = clamp_chars(&self.html[name_start..j], MAX_NAME_BYTES).to_ascii_lowercase();
        let mut attrs: Vec<(String, String)> = Vec::new();
        let mut self_closing = false;
        while j < bytes.len() {
            while j < bytes.len() && is_ws_byte(bytes[j]) {
                j += 1;
            }
            if j >= bytes.len() {
                break;
            }
            if bytes[j] == b'>' {
                j += 1;
                break;
            }
            if bytes[j] == b'/' && self.b(j + 1) == Some(b'>') {
                self_closing = true;
                j += 2;
                break;
            }
            let mark = j;
            while j < bytes.len() && !is_ws_byte(bytes[j]) && !matches!(bytes[j], b'=' | b'>') {
                j += 1;
            }
            let attr_name = self.html[mark..j].to_ascii_lowercase();
            while j < bytes.len() && is_ws_byte(bytes[j]) {
                j += 1;
            }
            let mut value = String::new();
            if self.b(j) == Some(b'=') {
                j += 1;
                while j < bytes.len() && is_ws_byte(bytes[j]) {
                    j += 1;
                }
                let quote = self.b(j);
                if matches!(quote, Some(b'"') | Some(b'\'')) {
                    j += 1;
                    let vs = j;
                    while j < bytes.len() && self.b(j) != quote {
                        j += 1;
                    }
                    value = self.html[vs..j].to_string();
                    if j < bytes.len() {
                        j += 1; // closing quote
                    }
                } else {
                    let vs = j;
                    while j < bytes.len() && !is_ws_byte(bytes[j]) && bytes[j] != b'>' {
                        j += 1;
                    }
                    value = self.html[vs..j].to_string();
                }
            }
            if !attr_name.is_empty() && attrs.len() < MAX_ATTRS {
                attrs.push((attr_name, value));
            }
            if j == mark {
                j += 1; // never stall on unexpected bytes
            }
        }
        self.pos = j;
        Token {
            kind: if close { TokKind::Close } else { TokKind::Open },
            name,
            attrs,
            self_closing,
            text: "",
            start: base,
            end: self.pos,
        }
    }
}

/// First `max` characters of `s` (marker appended when something was dropped).
fn clamp_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect()
}

fn byte_at(bytes: &[u8], i: usize) -> Option<u8> {
    bytes.get(i).copied()
}

fn attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

// ---------------------------------------------------------------------------
// Character entities
// ---------------------------------------------------------------------------

fn named_entity(name: &str) -> Option<&'static str> {
    Some(match name {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => "\u{a0}",
        "mdash" => "\u{2014}",
        "ndash" => "\u{2013}",
        "hellip" => "\u{2026}",
        "copy" => "\u{a9}",
        "reg" => "\u{ae}",
        "trade" => "\u{2122}",
        "laquo" => "\u{ab}",
        "raquo" => "\u{bb}",
        "rsquo" => "\u{2019}",
        "lsquo" => "\u{2018}",
        "rdquo" => "\u{201d}",
        "ldquo" => "\u{201c}",
        "bull" => "\u{2022}",
        "middot" => "\u{b7}",
        "euro" => "\u{20ac}",
        "pound" => "\u{a3}",
        "deg" => "\u{b0}",
        "plusmn" => "\u{b1}",
        "times" => "\u{d7}",
        "divide" => "\u{f7}",
        "sect" => "\u{a7}",
        "para" => "\u{b6}",
        "dagger" => "\u{2020}",
        "larr" => "\u{2190}",
        "rarr" => "\u{2192}",
        "uarr" => "\u{2191}",
        "darr" => "\u{2193}",
        "harr" => "\u{2194}",
        "ne" => "\u{2260}",
        "le" => "\u{2264}",
        "ge" => "\u{2265}",
        "infin" => "\u{221e}",
        "hellip;" => "\u{2026}",
        _ => return None,
    })
}

/// Decode `&amp;`, `&#65;` and `&#x1F600;`. Unknown entities are left as-is.
fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let amp = match bytes[i..].iter().position(|&b| b == b'&') {
            Some(p) => i + p,
            None => {
                out.push_str(&s[i..]);
                break;
            }
        };
        out.push_str(&s[i..amp]);
        // '&' is ASCII, so `amp` is a char boundary.
        let mut j = amp + 1;
        if bytes.len() > j && bytes[j] == b'#' {
            j += 1;
            let hex = byte_at(bytes, j) == Some(b'x') || byte_at(bytes, j) == Some(b'X');
            if hex {
                j += 1;
            }
            let ds = j;
            while j < bytes.len() && bytes[j].is_ascii_hexdigit() && j - ds < 8 {
                j += 1;
            }
            let digits = &s[ds..j];
            let parsed = if hex {
                u32::from_str_radix(digits, 16).ok()
            } else {
                digits.parse::<u32>().ok()
            };
            if let Some(cp) = parsed.filter(|v| *v > 0) {
                let c = char::from_u32(cp).unwrap_or('\u{fffd}');
                out.push(c);
                if byte_at(bytes, j) == Some(b';') {
                    j += 1;
                }
                i = j;
                continue;
            }
            out.push('&');
            i = amp + 1;
            continue;
        }
        let ns = j;
        while j < bytes.len() && bytes[j].is_ascii_alphanumeric() && j - ns < 32 {
            j += 1;
        }
        let name = &s[ns..j];
        if name.is_empty() {
            out.push('&');
            i = amp + 1;
            continue;
        }
        if let Some(repl) = named_entity(name).or_else(|| named_entity(&name.to_ascii_lowercase())) {
            out.push_str(repl);
            i = j;
            // An optional trailing ';' is part of the entity.
            if byte_at(bytes, j) == Some(b';') {
                i = j + 1;
            }
            continue;
        }
        out.push('&');
        i = amp + 1;
    }
    out
}

// ---------------------------------------------------------------------------
// HTML → Markdown-ish plain text
// ---------------------------------------------------------------------------

/// Elements dropped together with their content.
const DROP_TAGS: &[&str] = &[
    "script", "style", "noscript", "template", "svg", "canvas", "iframe", "head", "nav", "footer",
    "aside", "form", "button", "select", "textarea", "object", "embed", "applet", "audio", "video",
    "marquee", "frame", "frameset",
];
/// Elements that never have children (no frame is pushed for them).
const VOID_TAGS: &[&str] = &[
    "area", "base", "br", "col", "command", "embed", "hr", "img", "input", "keygen", "link", "meta",
    "param", "source", "track", "wbr",
];
/// Blocks separated by a single newline.
const TIGHT_TAGS: &[&str] = &["br", "li", "tr"];
/// Blocks separated by a blank line.
const LOOSE_TAGS: &[&str] = &[
    "p", "div", "section", "article", "main", "body", "header", "hgroup", "blockquote", "pre",
    "table", "ul", "ol", "dl", "dt", "dd", "hr", "figure", "figcaption", "details", "summary",
    "fieldset", "address", "center", "caption", "h1", "h2", "h3", "h4", "h5", "h6",
];
/// Elements that may appear inside an open `<p>` (implicit `</p>` handling).
const INLINE_TAGS: &[&str] = &[
    "a", "abbr", "b", "bdi", "bdo", "big", "cite", "code", "data", "del", "dfn", "em", "font", "i",
    "ins", "kbd", "label", "mark", "nobr", "q", "ruby", "s", "samp", "small", "span", "strike",
    "strong", "sub", "sup", "time", "tt", "u", "var",
];
/// Tags that close an open `<p>`.
const P_CLOSERS: &[&str] = &[
    "p", "div", "section", "article", "main", "header", "footer", "aside", "table", "ul", "ol",
    "dl", "pre", "blockquote", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "form",
    "fieldset", "address", "details",
];
/// How far down the open-element stack a closing tag may reach (bounds the work
/// on pathological markup).
const CLOSE_WINDOW: usize = 64;
/// Longest open-element stack we track.
const STACK_CAP: usize = 256;

fn heading_level(name: &str) -> Option<usize> {
    match name {
        "h1" => Some(1),
        "h2" => Some(2),
        "h3" => Some(3),
        "h4" => Some(4),
        "h5" => Some(5),
        "h6" => Some(6),
        _ => None,
    }
}

fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if c.is_whitespace() {
            space = !out.is_empty();
        } else {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    out
}

/// An open element. `info` carries the resolved href for `<a>` and the code
/// language for `<pre>`; `mark` is the byte offset in `line` where the element
/// started (used by `<a>` and inline `<code>`).
struct Frame {
    name: String,
    items: u32,
    mark: usize,
    info: Option<String>,
}

struct Converter {
    base: Option<Url>,
    /// Finished text.
    out: String,
    /// Text being assembled for the current line.
    line: String,
    /// Prefix for the next flushed line (`#`, `- `, `1. `…).
    prefix: Option<String>,
    /// Stack depth of the element that set `prefix` (0 when there is none): a
    /// prefix is dropped once that element has been closed without text.
    prefix_depth: usize,
    /// Newlines pending before the next flushed line (capped at 2).
    breaks: usize,
    /// A collapsed space is pending before the next character.
    space: bool,
    stack: Vec<Frame>,
    /// Depth inside dropped elements.
    drop: usize,
    /// Depth inside `<pre>`.
    pre: usize,
    pre_lines: Vec<String>,
    pre_line: String,
    /// Number of open `<tr>`s.
    row: usize,
}

impl Default for Converter {
    fn default() -> Self {
        Self::new(None)
    }
}

impl Converter {
    fn new(base: Option<Url>) -> Self {
        Self {
            base,
            out: String::new(),
            line: String::new(),
            prefix: None,
            prefix_depth: 0,
            breaks: 0,
            space: false,
            stack: Vec::new(),
            drop: 0,
            pre: 0,
            pre_lines: Vec::new(),
            pre_line: String::new(),
            row: 0,
        }
    }

    fn feed(&mut self, html: &str) {
        let mut tz = Tokenizer::new(html);
        while let Some(t) = tz.next() {
            match t.kind {
                TokKind::Text => self.push_inline(t.text),
                TokKind::Ignorable => {}
                TokKind::Open => self.open_tag(&t),
                TokKind::Close => self.close_tag(&t),
            }
        }
    }

    fn finish(mut self) -> String {
        if self.pre > 0 {
            self.pre = 0;
            self.emit_pre(None);
        }
        self.flush_line();
        self.out.trim_end().to_string()
    }

    // -- text --------------------------------------------------------------

    fn push_inline(&mut self, raw: &str) {
        if self.drop > 0 {
            return;
        }
        self.drop_stale_prefix();
        let text = decode_entities(raw);
        if self.pre > 0 {
            for c in text.chars() {
                if c == '\n' {
                    self.flush_pre_line();
                } else if c != '\r' && (c == '\t' || !c.is_control()) {
                    self.pre_line.push(c);
                }
            }
            return;
        }
        for c in text.chars() {
            if c == '\u{feff}' || (c.is_control() && c != '\n' && c != '\t') {
                continue;
            }
            if c.is_whitespace() {
                if !self.line.is_empty() {
                    self.space = true;
                }
            } else {
                if self.space {
                    self.space = false;
                    self.line.push(' ');
                }
                self.line.push(c);
            }
        }
    }

    fn push_literal(&mut self, s: &str) {
        if self.drop > 0 || s.is_empty() {
            return;
        }
        if self.pre > 0 {
            self.pre_line.push_str(s);
            return;
        }
        self.materialize_space();
        self.line.push_str(s);
    }

    /// Write a pending collapsed space into the current line.
    fn materialize_space(&mut self) {
        if self.space && !self.line.is_empty() {
            self.line.push(' ');
        }
        self.space = false;
    }

    /// Forget a `#`/`-` prefix whose element was closed before it had text.
    fn drop_stale_prefix(&mut self) {
        if self.prefix.is_some() && self.stack.len() < self.prefix_depth {
            self.prefix = None;
            self.prefix_depth = 0;
        }
    }

    fn set_prefix(&mut self, p: String) {
        self.prefix = Some(p);
        // The element that owns the prefix is pushed after this call.
        self.prefix_depth = self.stack.len() + 1;
    }

    fn flush_line(&mut self) {
        let text = self.line.trim_end().to_string();
        self.line.clear();
        self.space = false;
        if text.is_empty() {
            return;
        }
        self.materialize_breaks();
        if let Some(p) = self.prefix.take() {
            self.out.push_str(&p);
        }
        self.out.push_str(&text);
    }

    fn materialize_breaks(&mut self) {
        if self.out.is_empty() {
            self.breaks = 0;
            return;
        }
        let n = self.breaks.min(2);
        self.breaks = 0;
        for _ in 0..n {
            self.out.push('\n');
        }
    }

    /// A block boundary: flushes the line and asks for 1 (tight) or 2
    /// (blank line) newlines before the next text.
    fn end_block(&mut self, tight: bool) {
        if self.pre > 0 {
            if tight {
                self.flush_pre_line();
            }
            return;
        }
        if self.row > 0 {
            // Inside a table row everything stays on one line.
            if !self.line.is_empty() {
                self.space = true;
            }
            return;
        }
        self.flush_line();
        self.breaks = self.breaks.max(if tight { 1 } else { 2 });
    }

    fn flush_pre_line(&mut self) {
        let l = std::mem::take(&mut self.pre_line);
        self.pre_lines.push(l);
    }

    fn emit_pre(&mut self, lang: Option<String>) {
        self.flush_pre_line();
        let mut lines = std::mem::take(&mut self.pre_lines);
        while matches!(lines.last(), Some(l) if l.trim().is_empty()) {
            lines.pop();
        }
        if lines.is_empty() {
            return;
        }
        if self.row > 0 {
            for l in &lines {
                self.push_literal(l.trim());
                self.space = true;
            }
            return;
        }
        self.flush_line();
        self.breaks = self.breaks.max(2);
        self.materialize_breaks();
        match lang.as_deref().filter(|l| !l.is_empty()) {
            Some(l) => {
                self.out.push_str("```");
                self.out.push_str(l);
            }
            None => self.out.push_str("```"),
        }
        for l in &lines {
            self.out.push('\n');
            self.out.push_str(l.trim_end());
        }
        self.out.push('\n');
        self.out.push_str("```");
        self.breaks = 0;
        self.end_block(false);
    }

    // -- tags --------------------------------------------------------------

    fn open_tag(&mut self, t: &Token) {
        let name = t.name.as_str();
        if name.is_empty() {
            return;
        }
        self.drop_stale_prefix();
        self.implicit_close(name);
        match name {
            "br" => self.end_block(true),
            "li" => self.list_item(),
            "tr" => self.end_block(true),
            "td" | "th" => {
                if self.row > 0 {
                    self.cell_sep();
                } else {
                    self.end_block(false);
                }
            }
            "ul" | "ol" => {
                let nested = self.stack.iter().any(|f| matches!(f.name.as_str(), "li" | "ul" | "ol"));
                self.end_block(nested);
            }
            _ => {
                if TIGHT_TAGS.contains(&name) {
                    self.end_block(true);
                } else if LOOSE_TAGS.contains(&name) {
                    self.end_block(false);
                }
            }
        }
        if let Some(lvl) = heading_level(name) {
            self.end_block(false);
            self.set_prefix(format!("{} ", "#".repeat(lvl)));
        }
        if name == "code" && self.pre > 0 {
            if let Some(lang) = code_lang(attr(&t.attrs, "class")) {
                if let Some(f) = self.stack.iter_mut().rev().find(|f| f.name == "pre") {
                    f.info = Some(lang);
                }
            }
        }
        if name == "img" {
            let alt = collapse_ws(&decode_entities(attr(&t.attrs, "alt").unwrap_or_default()));
            if !alt.is_empty() {
                self.push_literal(&format!("![{alt}]"));
            }
            return; // void
        }
        if VOID_TAGS.contains(&name) {
            return;
        }
        let info = match name {
            "a" => href_attr(&t.attrs, self.base.as_ref()),
            "pre" => code_lang(attr(&t.attrs, "class")),
            _ => None,
        };
        // Inline <code>: remember where the backtick went so an empty element
        // can be removed again.
        let mut mark = None;
        if name == "code" && self.pre == 0 && self.drop == 0 {
            self.materialize_space();
            mark = Some(self.line.len());
            self.line.push('`');
        }
        let idx = self.push_frame(name, info, mark);
        if let Some(idx) = idx {
            if t.self_closing {
                self.pop_to_index(idx);
            }
        }
    }

    fn close_tag(&mut self, t: &Token) {
        let name = t.name.as_str();
        if name.is_empty() || VOID_TAGS.contains(&name) {
            return;
        }
        if let Some(i) = self.find(name) {
            self.pop_to_index(i);
        }
    }

    fn close_link(&mut self, f: &Frame) {
        if self.drop > 0 {
            return;
        }
        let start = f.mark.min(self.line.len());
        let text = self.line.split_off(start).trim().to_string();
        if text.is_empty() {
            return;
        }
        match f.info.as_deref() {
            Some(href) if !href.is_empty() => self.push_literal(&fmt_link(&text, href)),
            _ => self.push_literal(&text),
        }
    }

    fn close_code(&mut self, f: &Frame) {
        if self.drop > 0 {
            return;
        }
        let start = f.mark.min(self.line.len());
        let inner: String = self.line.get(start + 1..).unwrap_or_default().to_string();
        if inner.trim().is_empty() {
            self.line.truncate(start);
            // Undo the space that was materialized before the backtick.
            if self.line.ends_with(' ') {
                self.line.pop();
                self.space = true;
            }
        } else {
            self.line.push('`');
        }
        self.space = false;
    }

    fn list_item(&mut self) {
        let nested = self.stack.iter().any(|f| matches!(f.name.as_str(), "li" | "ul" | "ol"));
        self.end_block(nested);
        let depth = self.stack.iter().filter(|f| matches!(f.name.as_str(), "ul" | "ol")).count();
        let indent = "  ".repeat(depth.saturating_sub(1));
        let marker = match self.stack.iter_mut().rev().find(|f| matches!(f.name.as_str(), "ul" | "ol")) {
            Some(f) => {
                f.items += 1;
                if f.name == "ol" {
                    format!("{indent}{}. ", f.items)
                } else {
                    format!("{indent}- ")
                }
            }
            None => format!("{indent}- "),
        };
        self.prefix = Some(marker);
        self.prefix_depth = self.stack.len() + 1;
    }

    fn cell_sep(&mut self) {
        if self.line.trim().is_empty() {
            return;
        }
        self.space = false;
        self.line.push_str(" | ");
    }

    /// Nearest open frame named `name` (search bounded by [`CLOSE_WINDOW`]).
    fn find(&self, name: &str) -> Option<usize> {
        let start = self.stack.len().saturating_sub(CLOSE_WINDOW);
        (start..self.stack.len()).rev().find(|&i| self.stack[i].name == name)
    }

    /// Nearest frame in `names` that sits deeper than the nearest frame in
    /// `barriers`, i.e. a sibling that this opening tag implicitly closes.
    fn sibling_open(&self, names: &[&str], barriers: &[&str]) -> Option<usize> {
        let start = self.stack.len().saturating_sub(CLOSE_WINDOW);
        let mut barrier: Option<usize> = None;
        for i in (start..self.stack.len()).rev() {
            let n = self.stack[i].name.as_str();
            if barrier.is_none() && barriers.contains(&n) {
                barrier = Some(i);
            }
            if names.contains(&n) {
                return if barrier.is_none_or(|b| i > b) { Some(i) } else { None };
            }
        }
        None
    }

    fn above_is_inline(&self, idx: usize) -> bool {
        self.stack[idx + 1..].iter().all(|f| INLINE_TAGS.contains(&f.name.as_str()))
    }

    fn implicit_close(&mut self, name: &str) {
        match name {
            "li" => {
                if let Some(i) = self.sibling_open(&["li"], &["ul", "ol"]) {
                    self.pop_to_index(i);
                }
            }
            "td" | "th" => {
                if let Some(i) = self.sibling_open(&["td", "th"], &["tr"]) {
                    self.pop_to_index(i);
                }
            }
            "tr" => {
                if let Some(i) = self.sibling_open(&["tr"], &["table"]) {
                    self.pop_to_index(i);
                }
            }
            "body" | "html" | "frameset" => {
                if let Some(i) = self.find("head") {
                    self.pop_to_index(i);
                }
            }
            _ => {
                if P_CLOSERS.contains(&name) {
                    if let Some(i) = self.sibling_open(&["p"], &[]) {
                        if self.above_is_inline(i) {
                            self.pop_to_index(i);
                        }
                    }
                }
            }
        }
    }

    fn push_frame(&mut self, name: &str, info: Option<String>, mark: Option<usize>) -> Option<usize> {
        // Pending whitespace becomes part of the line before the element
        // boundary is recorded, so `<span>see </span><a>…</a>` keeps its space.
        self.materialize_space();
        if self.stack.len() >= STACK_CAP {
            return None;
        }
        let mark = mark.unwrap_or(self.line.len());
        self.stack.push(Frame { name: name.to_string(), items: 0, mark, info });
        let idx = self.stack.len() - 1;
        if DROP_TAGS.contains(&name) {
            self.drop += 1;
        }
        if name == "pre" {
            self.pre += 1;
        }
        if name == "tr" {
            self.row += 1;
        }
        Some(idx)
    }

    fn pop_to_index(&mut self, idx: usize) {
        while self.stack.len() > idx {
            let f = match self.stack.pop() {
                Some(f) => f,
                None => break,
            };
            self.close_frame(&f);
        }
    }

    fn close_frame(&mut self, f: &Frame) {
        let name = f.name.as_str();
        if DROP_TAGS.contains(&name) {
            self.drop = self.drop.saturating_sub(1);
        }
        if name == "pre" {
            self.pre = self.pre.saturating_sub(1);
            if self.pre == 0 {
                self.emit_pre(f.info.clone());
            }
        }
        if name == "tr" {
            self.row = self.row.saturating_sub(1);
        }
        if name == "a" && self.pre == 0 {
            self.close_link(f);
        }
        if name == "code" && self.pre == 0 {
            self.close_code(f);
        }
        if TIGHT_TAGS.contains(&name) {
            self.end_block(true);
        } else if LOOSE_TAGS.contains(&name) {
            self.end_block(false);
        }
    }
}

fn code_lang(class: Option<&str>) -> Option<String> {
    let class = class?;
    let token = class
        .split_whitespace()
        .find(|w| w.starts_with("language-") || w.starts_with("lang-"))?;
    let lang = token.split_once('-').map(|(_, rest)| rest).unwrap_or("");
    let lang: String = lang.chars().take(24).filter(|c| c.is_ascii_alphanumeric() || *c == '+' || *c == '#').collect();
    if lang.is_empty() {
        None
    } else {
        Some(lang)
    }
}

/// Resolve an `href` against the page URL; `None` means "keep the text only"
/// (anchors, `javascript:` and empty hrefs).
fn href_attr(attrs: &[(String, String)], base: Option<&Url>) -> Option<String> {
    let raw = attr(attrs, "href")?;
    let raw = collapse_ws(&decode_entities(raw));
    if raw.is_empty() || raw.starts_with('#') {
        return None;
    }
    let low = raw.to_ascii_lowercase();
    if low.starts_with("javascript:") || low.starts_with("data:") || low.starts_with("vbscript:") {
        return None;
    }
    let resolved = match base {
        Some(b) => b.join(&raw).ok(),
        None => Url::parse(&raw).ok(),
    };
    let url = match resolved {
        Some(u) => {
            let mut s = u.as_str().to_string();
            if let Some(i) = s.find('#') {
                s.truncate(i);
            }
            s
        }
        None => raw.clone(),
    };
    Some(clamp_chars(&url, MAX_HREF_CHARS))
}

const MAX_HREF_CHARS: usize = 2_000;

fn fmt_link(text: &str, href: &str) -> String {
    let angle = href.chars().any(|c| c.is_whitespace() || matches!(c, '(' | ')' | '<' | '>'));
    if angle {
        format!("[{text}](<{href}>)")
    } else {
        format!("[{text}]({href})")
    }
}

/// Byte regions of `html` covered by the `tag` elements (nesting aware).
fn regions(html: &str, tag: &str) -> Vec<std::ops::Range<usize>> {
    let mut tz = Tokenizer::new(html);
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut out: Vec<std::ops::Range<usize>> = Vec::new();
    while let Some(t) = tz.next() {
        if t.name != tag {
            continue;
        }
        match t.kind {
            TokKind::Open => {
                if depth == 0 {
                    start = t.end;
                }
                depth += 1;
            }
            TokKind::Close if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    out.push(start..t.start);
                }
            }
            _ => {}
        }
    }
    if depth > 0 {
        out.push(start..html.len());
    }
    out
}

/// Prefer `<main>`, then the longest `<article>`, then `<body>`.
fn choose_region(html: &str) -> &str {
    let usable = |r: &std::ops::Range<usize>| -> Option<&str> {
        let s = html.get(r.start..r.end)?;
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    };
    if let Some(r) = regions(html, "main").into_iter().next() {
        if let Some(s) = usable(&r) {
            return s;
        }
    }
    if let Some(r) = regions(html, "article").into_iter().max_by_key(|r| r.end - r.start) {
        if let Some(s) = usable(&r) {
            return s;
        }
    }
    if let Some(r) = regions(html, "body").into_iter().next() {
        if let Some(s) = usable(&r) {
            return s;
        }
    }
    html
}

/// Text of the first `<title>` element.
fn extract_title(html: &str) -> Option<String> {
    let mut tz = Tokenizer::new(html);
    let mut in_title = false;
    let mut buf = String::new();
    while let Some(t) = tz.next() {
        match t.kind {
            TokKind::Open if t.name == "title" => in_title = true,
            TokKind::Close if t.name == "title" => break,
            TokKind::Text if in_title => {
                buf.push_str(t.text);
                if buf.len() > 4_000 {
                    break;
                }
            }
            _ => {}
        }
    }
    let title = collapse_ws(&decode_entities(&buf));
    if title.is_empty() {
        None
    } else {
        Some(clamp_chars(&title, 300))
    }
}

/// Convert HTML to Markdown-ish text. Returns the text and whether the input
/// was cut at [`MAX_HTML_BYTES`] before conversion.
fn html_to_text(html: &str, base: Option<&Url>) -> (String, bool) {
    let (src, capped) = cap_input(html, MAX_HTML_BYTES);
    let region = choose_region(src);
    let mut c = Converter::new(base.cloned());
    c.feed(region);
    (c.finish(), capped)
}

fn cap_input(html: &str, max: usize) -> (&str, bool) {
    if html.len() <= max {
        return (html, false);
    }
    let mut end = max;
    while end > 0 && !html.is_char_boundary(end) {
        end -= 1;
    }
    (&html[..end], true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://docs.example.com/guide/intro.html";

    fn conv(html: &str) -> String {
        let base = Url::parse(BASE).unwrap();
        html_to_text(html, Some(&base)).0
    }

    #[test]
    fn headings_and_paragraphs() {
        assert_eq!(
            conv("<h1>Top</h1><p>body text</p><h3>Sub</h3><p>more</p>"),
            "# Top\n\nbody text\n\n### Sub\n\nmore"
        );
        // Whitespace inside a text run collapses; empty elements add nothing.
        assert_eq!(conv("<p>  a \n\n  b  </p><div></div><p>c</p>"), "a b\n\nc");
        assert_eq!(conv("<h2></h2><p>x</p>"), "x");
    }

    #[test]
    fn line_breaks_and_block_separators() {
        assert_eq!(conv("<p>a<br>b</p>"), "a\nb");
        assert_eq!(conv("<div>d1</div><div>d2</div>"), "d1\n\nd2");
        // At most one blank line in a row however many blocks are nested.
        let t = conv("<div><section><p>x</p></section></div><p>y</p>");
        assert_eq!(t, "x\n\ny");
        assert!(!t.contains("\n\n\n"));
    }

    #[test]
    fn unordered_and_ordered_lists_nest() {
        assert_eq!(
            conv("<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul><ol><li>alpha</li><li>beta</li></ol>"),
            "- one\n- two\n  - nested\n\n1. alpha\n2. beta"
        );
        // Unclosed <li> items are closed implicitly by the next one.
        assert_eq!(conv("<ul><li>one<li>two</ul>"), "- one\n- two");
        // A stray <li> outside a list still gets a marker.
        assert_eq!(conv("<li>loose"), "- loose");
    }

    #[test]
    fn links_are_absolute_and_javascript_links_keep_text() {
        let t = conv(
            "<p>see <a href=\"/guide/setup.html\">setup</a>, <a href=\"extras/next.html\">next</a>, \
             <a href=\"javascript:void(0)\">js</a>, <a href=\"#top\">top</a> and \
             <a href=\"https://other.example/x?a=1&amp;b=2\">ext</a>.</p>",
        );
        assert_eq!(
            t,
            "see [setup](https://docs.example.com/guide/setup.html), \
             [next](https://docs.example.com/guide/extras/next.html), js, top and \
             [ext](https://other.example/x?a=1&b=2)."
        );
        // Link text keeps its own markup and an empty link emits nothing.
        assert_eq!(conv("<a href=\"/x\"><b>bold</b> link</a>"), "[bold link](https://docs.example.com/x)");
        assert_eq!(conv("a <a href=\"/x\"></a>b"), "a b");
    }

    #[test]
    fn code_blocks_keep_whitespace_and_inline_code_uses_backticks() {
        let t = conv("<p>Inline <code>let x = 1;</code> here.</p><pre><code class=\"language-rust\">fn main() {\n    println!(\"hi\");\n}\n\n</code></pre>");
        assert!(t.starts_with("Inline `let x = 1;` here."), "{t}");
        assert!(
            t.contains("```rust\nfn main() {\n    println!(\"hi\");\n}\n```"),
            "{t}"
        );
        // <pre> without a language: plain fence, indentation preserved.
        let t2 = conv("<pre>  indented\n\ttabbed</pre>");
        assert_eq!(t2, "```\n  indented\n\ttabbed\n```");
        // Empty code elements do not leave stray backticks.
        assert_eq!(conv("a <code></code> b"), "a b");
        // Unclosed <pre> still emits its content.
        assert_eq!(conv("<pre>x\ny"), "```\nx\ny\n```");
    }

    #[test]
    fn scripts_styles_and_page_chrome_are_dropped() {
        let t = conv(
            "<!DOCTYPE html><html><head><title>T</title><style>p{color:red}</style>\
             <script>if (1<2) { hide }</script></head><body><nav><a href=\"/n\">Nav</a></nav>\
             <p>kept <!-- hidden --> text</p><footer>Foot</footer><form><button>Go</button></form>\
             <aside>Side</aside><noscript>NS</noscript><iframe src=\"x\"></iframe></body></html>",
        );
        assert_eq!(t, "kept text");
        // An unclosed <script> swallows the rest of the document.
        assert_eq!(conv("<p>a</p><script>b"), "a");
        // Comments with markup inside are dropped.
        assert_eq!(conv("<p>a<!-- <b>c</b> -->d</p>"), "ad");
        assert_eq!(conv("<p>a <!-- <b>c</b> --> d</p>"), "a d");
    }

    #[test]
    fn main_is_preferred_then_longest_article_then_body() {
        let t = conv("<body><div>bodydiv</div><main><p>MAIN</p></main><article><p>ART</p></article></body>");
        assert_eq!(t, "MAIN");
        let t = conv("<body><p>intro</p><article><p>short</p></article><article><p>much longer article</p></article></body>");
        assert_eq!(t, "much longer article");
        let t = conv("<html><body><p>only body</p></body></html>");
        assert_eq!(t, "only body");
        // No structural tags at all: the whole document is used.
        assert_eq!(conv("<p>fragment</p>"), "fragment");
        // An empty <main> falls back to the body.
        let t = conv("<body><main></main><p>real</p></body>");
        assert_eq!(t, "real");
    }

    #[test]
    fn table_rows_join_cells_on_one_line() {
        let t = conv("<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>");
        assert_eq!(t, "A | B\n1 | 2");
        // Unclosed cells, block markup inside a cell stays on the row.
        assert_eq!(conv("<table><tr><td>a<td>b<p>c</table>"), "a | b c");
    }

    #[test]
    fn images_render_alt_text_only() {
        assert_eq!(conv("<p>a <img src=\"x.png\" alt=\"A diagram\"> b</p>"), "a ![A diagram] b");
        assert_eq!(conv("<p>a<img src=\"x.png\" alt=\"\">b</p>"), "ab");
        assert_eq!(conv("<p>a<img src=\"x.png\">b</p>"), "ab");
    }

    #[test]
    fn entity_decoding() {
        assert_eq!(decode_entities("&amp;&lt;&gt;&quot;&apos;"), "&<>\"'");
        assert_eq!(
            decode_entities("&nbsp;&mdash;&ndash;&hellip;&copy;&reg;&trade;&laquo;&raquo;&rsquo;&lsquo;&rdquo;&ldquo;&bull;&middot;"),
            "\u{a0}\u{2014}\u{2013}\u{2026}\u{a9}\u{ae}\u{2122}\u{ab}\u{bb}\u{2019}\u{2018}\u{201d}\u{201c}\u{2022}\u{b7}"
        );
        assert_eq!(decode_entities("&#65;&#x1F600;&#x41"), "A\u{1F600}A");
        // Unknown or malformed entities stay as they were.
        assert_eq!(decode_entities("&notreal; &#0; &#xzz; 100% & &amp"), "&notreal; &#0; &#xzz; 100% & &");
        // Entities are decoded in link targets and in <pre> too.
        assert_eq!(conv("<a href=\"/x?a=1&amp;b=2\">l</a>"), "[l](https://docs.example.com/x?a=1&b=2)");
        assert_eq!(conv("<pre>a&amp;b</pre>"), "```\na&b\n```");
    }

    #[test]
    fn title_is_extracted_and_collapsed() {
        assert_eq!(
            extract_title("<html><head><title>Guide &amp; Notes</title></head><body>x</body></html>").as_deref(),
            Some("Guide & Notes")
        );
        assert_eq!(extract_title("<title>\n  Multi\n   line \n</title>").as_deref(), Some("Multi line"));
        assert_eq!(extract_title("<html><body>no title</body></html>"), None);
        assert_eq!(extract_title("<title></title>"), None);
    }

    #[test]
    fn malformed_markup_never_panics() {
        // Truncated prefixes of a real document.
        let doc = "<!DOCTYPE html><html><head><title>T</title></head><body><main>\
                   <h1>H</h1><p>a <b>b <i>i</p> <a href=x>l</a></p>\
                   <table><tr><td>1<td>2</tr></table><ul><li>x<ul><li>y\
                   <pre><code>if (a<b) {}</main></body></html>";
        for cut in [0usize, 1, 5, 9, 20, 40, 60, 80, 120, 160, 200, 240] {
            let _ = conv(&doc[..cut.min(doc.len())]);
        }
        // Awkward markup shapes.
        for html in [
            "<<>><//><a href=><p>x",
            "<",
            "<>",
            "</>",
            "<p title=\"unterminated",
            "<p title='unterminated",
            "<a href=\"",
            "<p>a<b>b<i>i<u>u<s>s",
            "</p></div></li>stray",
            "<div><div><div>a",
            "<script>never closed",
            "<style>a{b:'c'",
            "<!-- <p>commented",
            "<!DOCTYPE html",
            "<?xml version=\"1.0\"?><p>x",
            "<![CDATA[<p>x]]><p>y",
            "<br/><br /><hr/>",
            "<td>cell outside a table",
            "<ul><ul><li>a</ol></ul>",
            "&amp &#x &#",
            "\u{feff}<p>bom</p>",
            "<p>\u{0}nul</p>",
            "<pre><pre><code>nested pre",
            "<table><table><tr><td>deep",
        ] {
            let t = conv(html);
            assert!(!t.contains('\u{0}'), "{html:?} -> {t:?}");
        }
    }

    #[test]
    fn random_and_deep_input_is_bounded() {
        // Deterministic pseudo-random bytes: the converter must not panic and
        // must not blow up on huge attributes or deep nesting.
        let mut state: u64 = 0x2545_F491_4F6C_DD1D;
        let mut rnd = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let alphabet: &[u8] = b"<>/=\"'&;#a \n0!x";
        for round in 0..600 {
            let len = 1 + (rnd() % 400) as usize;
            let mut bytes = Vec::with_capacity(len);
            for _ in 0..len {
                bytes.push(alphabet[(rnd() % alphabet.len() as u64) as usize]);
            }
            if round % 3 == 0 {
                // Bias towards markup that looks like tags.
                bytes.splice(0..0, b"<div class=\"x\" ".to_vec());
            }
            let html = String::from_utf8_lossy(&bytes).into_owned();
            let out = conv(&html);
            assert!(out.chars().count() <= html.chars().count() + 8, "{html:?} -> {out:?}");
        }
        // Deep nesting: the open-element stack is capped, no stack overflow.
        let deep = format!("{}x{}", "<div>".repeat(4000), "</div>".repeat(4000));
        assert_eq!(conv(&deep), "x");
        // Huge attributes and huge tags.
        let big_attr = format!("<p title=\"{}\">text</p>", "y".repeat(200_000));
        assert_eq!(conv(&big_attr), "text");
        let big_name = format!("<{}>text</{}>", "z".repeat(50_000), "z".repeat(50_000));
        assert_eq!(conv(&big_name), "text");
        // Many siblings.
        let many = "<p>x</p>".repeat(20_000);
        let t = conv(&many);
        assert_eq!(t.lines().filter(|l| !l.is_empty()).count(), 20_000);
    }

    #[test]
    fn html_input_is_capped_before_conversion() {
        let html = "<p>hi</p>".repeat(100_000); // 900 KB
        let (text, capped) = html_to_text(&html, None);
        assert!(!capped);
        assert!(text.starts_with("hi\n\nhi"));
        let (s, capped) = cap_input(&html, 100);
        assert!(capped && s.len() == 100 && s.starts_with("<p>hi"));
        // A cut in the middle of a multi-byte character stays on a boundary.
        let (s, _) = cap_input("héllo wörld", 3);
        assert_eq!(s, "hé");
        let (s, _) = cap_input("héllo wörld", 2);
        assert_eq!(s, "h");
    }

    // -- SSRF guard --------------------------------------------------------

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[tokio::test]
    async fn a_picture_is_only_asked_for_from_public_addresses() {
        for u in ["http://127.0.0.1/a.png", "http://[::1]/a.png", "http://nas.local/a.png", "file:///etc/hosts", "http://a:b@example.com/a.png"] {
            assert!(picture_from(u, 1024, &NoLookupResolver).await.is_err(), "{u}");
        }
    }

    #[test]
    fn private_and_reserved_addresses_are_refused() {
        for a in [
            "127.0.0.1",
            "127.42.42.42",
            "::1",
            "10.1.2.3",
            "10.0.0.0",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.255",
            "fc00::1",
            "fd00::1",
            "fe80::1",
            "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.1.1",
            "0.0.0.0",
            "0.1.2.3",
            "224.0.0.1",
            "239.255.255.255",
            "255.255.255.255",
            "ff02::1",
            "::",
            "fec0::1",
            "2002:7f00:1::",
            "2002:a9fe:a9fe::1",
            "64:ff9b::7f00:1",
            "64:ff9b::a9fe:a9fe",
            "2001:0:4136:e378::1",
            "192.0.0.8",
            "198.18.0.1",
            "240.0.0.1",
        ] {
            assert!(is_forbidden_ip(ip(a)), "{a} must be refused");
        }
    }

    #[test]
    fn public_addresses_are_allowed() {
        for a in [
            "8.8.8.8",
            "1.1.1.1",
            "2606:4700::1111",
            "93.184.216.34",
            "172.15.0.1",
            "172.32.0.1",
            "100.63.255.255",
            "100.128.0.1",
            "169.253.1.1",
            "126.0.0.1",
            "223.255.255.255",
            "192.167.99.1",
            "11.0.0.1",
            "2002:808:808::1",
            "64:ff9b::808:808",
            "2001:4860:4860::8888",
            "198.20.0.1",
        ] {
            assert!(!is_forbidden_ip(ip(a)), "{a} must be allowed");
        }
    }

    #[test]
    fn local_host_names_are_refused() {
        for h in [
            "localhost",
            "LOCALHOST",
            "localhost.",
            "foo.localhost",
            "printer.local",
            "a.internal",
            "metadata.internal",
        ] {
            assert!(forbidden_hostname(h), "{h}");
        }
        for h in ["example.com", "localhost.example.com", "www.example.com", "local.", ".local.example"] {
            assert!(!forbidden_hostname(h), "{h}");
        }
    }

    struct FakeResolver {
        addrs: Vec<IpAddr>,
    }

    #[async_trait]
    impl HostResolver for FakeResolver {
        async fn lookup(&self, _host: &str, _port: u16) -> io::Result<Vec<IpAddr>> {
            Ok(self.addrs.clone())
        }
    }

    /// A resolver that must never be consulted (the host is already known bad).
    struct NoLookupResolver;

    #[async_trait]
    impl HostResolver for NoLookupResolver {
        async fn lookup(&self, host: &str, _port: u16) -> io::Result<Vec<IpAddr>> {
            panic!("DNS lookup of {host} was not expected")
        }
    }

    #[tokio::test]
    async fn dns_answers_are_checked_for_rebinding() {
        // A public-looking name that resolves to a private address.
        for addr in ["127.0.0.1", "169.254.169.254", "10.0.0.5", "fe80::1", "::ffff:127.0.0.1"] {
            let r = FakeResolver { addrs: vec![ip(addr)] };
            let url = Url::parse("http://evil.example/latest/meta-data").unwrap();
            let e = checked_client(&url, &r).await.unwrap_err();
            assert_eq!(
                e.message(),
                "web_fetch only reads public internet addresses; evil.example is a local or private address."
            );
        }
        // One good and one bad address in the same answer: refused as well.
        let r = FakeResolver { addrs: vec![ip("93.184.216.34"), ip("127.0.0.1")] };
        let url = Url::parse("https://example.com/").unwrap();
        assert!(checked_client(&url, &r).await.is_err());
    }

    #[tokio::test]
    async fn public_targets_build_a_client() {
        let r = FakeResolver { addrs: vec![ip("93.184.216.34")] };
        assert!(checked_client(&Url::parse("https://example.com/").unwrap(), &r).await.is_ok());
        // IPv6 literals are checked without DNS.
        let r = NoLookupResolver;
        assert!(checked_client(&Url::parse("https://[2606:4700:4700::1111]/").unwrap(), &r)
            .await
            .is_ok());
        assert!(checked_client(&Url::parse("https://[::1]/").unwrap(), &r).await.is_err());
        assert!(checked_client(&Url::parse("http://127.0.0.1:8080/").unwrap(), &r).await.is_err());
    }

    #[tokio::test]
    async fn local_host_names_never_reach_dns() {
        for u in [
            "http://localhost/x",
            "http://LOCALHOST:8080/",
            "https://Printer.local/",
            "http://a.internal/latest",
            "http://foo.localhost/",
            "https://u:p@example.com/",
        ] {
            let e = checked_client(&Url::parse(u).unwrap(), &NoLookupResolver).await.unwrap_err();
            assert!(
                e.message().contains("is a local or private address")
                    || e.message().contains("user name or password"),
                "{u} -> {e:?}"
            );
        }
    }

    #[test]
    fn only_plain_http_urls_without_credentials_are_accepted() {
        assert!(parse_url("http://example.com/x").is_ok());
        assert!(parse_url("  https://example.com/x  ").is_ok());
        for bad in [
            "file:///etc/passwd",
            "ftp://x",
            "gopher://example.com",
            "data:text/html,x",
            "blob:https://a/b",
            "ws://example.com",
            "not a url",
            "",
        ] {
            let e = parse_url(bad).unwrap_err();
            let msg = e.to_string();
            assert!(
                msg.contains("http(s)") || msg.contains("not a valid URL"),
                "{bad:?} -> {msg}"
            );
        }
        for bad in ["https://u:p@example.com", "http://admin@example.com"] {
            let e = parse_url(bad).unwrap_err();
            assert!(e.to_string().contains("user name or password"), "{bad:?} -> {e}");
        }
    }

    #[test]
    fn redirects_stay_on_http_and_are_resolved_against_the_page() {
        let base = Url::parse("https://example.com/a/b?x=1").unwrap();
        assert_eq!(redirect_target(&base, "/c").unwrap().as_str(), "https://example.com/c");
        assert_eq!(redirect_target(&base, "c").unwrap().as_str(), "https://example.com/a/c");
        assert_eq!(
            redirect_target(&base, "https://other.example/z").unwrap().as_str(),
            "https://other.example/z"
        );
        for loc in ["file:///etc/passwd", "ftp://example.com/x", "javascript:alert(1)", "data:text/html,x"] {
            let e = redirect_target(&base, loc).unwrap_err();
            assert!(e.contains("only http(s) is allowed") || e.contains("not a valid URL"), "{loc} -> {e}");
        }
    }

    // -- response handling -------------------------------------------------

    #[test]
    fn content_types_are_classified() {
        assert_eq!(page_kind("text/html; charset=utf-8"), PageKind::Html);
        assert_eq!(page_kind("application/xhtml+xml"), PageKind::Html);
        assert_eq!(page_kind("TEXT/HTML"), PageKind::Html);
        for ct in [
            "text/plain",
            "text/markdown",
            "application/json",
            "application/json; charset=utf-8",
            "text/csv",
            "application/xml",
            "text/xml",
            "text/plain; charset=big5",
            "text/anything",
            "",
        ] {
            assert_eq!(page_kind(ct), PageKind::Plain, "{ct}");
        }
        for ct in ["application/pdf", "image/png", "application/zip", "application/octet-stream", "image/svg+xml"] {
            match page_kind(ct) {
                PageKind::NotText(m) => assert_eq!(m, ct.to_ascii_lowercase()),
                other => panic!("{ct} -> {other:?}"),
            }
        }
    }

    #[test]
    fn charsets_fall_back_to_lossy_utf8() {
        assert_eq!(charset_of("text/html; charset=UTF-8").as_deref(), Some("utf-8"));
        assert_eq!(charset_of("text/html;charset=\"big5\"").as_deref(), Some("big5"));
        assert_eq!(charset_of("text/html"), None);
        assert_eq!(decode_body(&[0x63, 0x61, 0x66, 0xe9], None), "caf\u{fffd}");
        assert_eq!(decode_body("héllo".as_bytes(), Some("utf-8")), "héllo");
        // A non-UTF-8 charset is decoded lossily (mojibake beats a failure).
        assert_eq!(decode_body(&[0xff, 0xfe, b'a'], Some("big5")), "\u{fffd}\u{fffd}a");
        assert_eq!(decode_body(&[0x63, 0x61, 0x66, 0x00], Some("utf-8")), "caf\0");
    }

    #[test]
    fn http_errors_carry_status_and_a_text_snippet() {
        let url = Url::parse("https://example.com/missing").unwrap();
        let body = "x".repeat(1_000);
        let m = http_error_message(404, "Not Found", &url, &body);
        assert!(m.starts_with("HTTP 404 Not Found from https://example.com/missing\n"), "{m}");
        assert_eq!(m.lines().nth(1).unwrap().chars().count(), 500);
        assert!(m.ends_with("follow its links."), "a 404 says to search, not guess: {m}");
        let m = http_error_message(429, "Too Many Requests", &url, "");
        assert!(m.contains("don't retry it right away"), "{m}");
        let m = http_error_message(500, "Internal Server Error", &url, "<html><body>boom</body></html>");
        assert!(m.contains("boom"), "{m}");
        // The message the tool shows for a binary response.
        assert_eq!(
            format!("{} is not a text page; web_fetch reads web pages only.", "application/pdf"),
            "application/pdf is not a text page; web_fetch reads web pages only."
        );
    }

    #[test]
    fn output_is_cut_on_a_line_boundary() {
        let url = Url::parse("https://example.com/a").unwrap();
        let text: String = (1..=50).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let out = render_page(&url, Some("A page"), &text, 40, &[]);
        assert!(out.starts_with("URL: https://example.com/a\nTitle: A page\n\n"), "{out}");
        assert!(out.contains("line 5\n[… truncated: showed 34 of "), "{out}");
        assert!(!out.contains("line 6"), "{out}");

        let out = render_page(&url, None, "short text", 1_000, &[]);
        assert_eq!(out, "URL: https://example.com/a\nTitle: (none)\n\nshort text\n");

        let out = render_page(&url, None, "x", 1_000, &["response body truncated at 5 MB".to_string()]);
        assert!(out.ends_with("x\n[… response body truncated at 5 MB]\n"), "{out}");

        // max_chars is clamped to the documented range.
        assert_eq!(clamp_max_chars(None), DEFAULT_MAX_CHARS);
        assert_eq!(clamp_max_chars(Some(1)), MIN_MAX_CHARS);
        assert_eq!(clamp_max_chars(Some(9_999_999)), MAX_MAX_CHARS);
        assert_eq!(clamp_max_chars(Some(5_000)), 5_000);
    }

    // -- the tool itself ---------------------------------------------------

    fn tctx() -> (ToolContext, CancellationToken) {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<prism_protocol::Event>();
        let cancel = CancellationToken::new();
        (
            ToolContext {
                cwd: std::env::temp_dir(),
                shell_rules: Default::default(),
                cancel: cancel.clone(),
                events: tx,
                background: None,
                sandbox: None,
            },
            cancel,
        )
    }

    #[tokio::test]
    async fn tool_contract_and_approval_text() {
        let t = WebFetch;
        assert_eq!(t.name(), "web_fetch");
        assert!(!t.is_read_only());
        let d = t.description();
        assert!(d.len() > 40 && d.contains("http(s)") && d.contains("public"), "{d}");
        let p = t.parameters();
        assert_eq!(p["type"], "object");
        assert_eq!(p["properties"]["url"]["type"], "string");
        assert_eq!(p["properties"]["max_chars"]["type"], "integer");
        assert_eq!(p["properties"]["max_chars"]["minimum"], serde_json::json!(MIN_MAX_CHARS));
        assert_eq!(p["properties"]["max_chars"]["maximum"], serde_json::json!(MAX_MAX_CHARS));
        assert_eq!(p["required"][0], "url");
        assert_eq!(p["additionalProperties"], serde_json::json!(false));

        let (c, _cancel) = tctx();
        let kind = t.describe(&json!({"url": "https://example.com/docs"}), &c).await.unwrap();
        match kind {
            ApprovalKind::Other { description } => {
                assert_eq!(description, "fetch https://example.com/docs");
            }
            other => panic!("{other:?}"),
        }
        // Long URLs are shortened for the dialog.
        let long = format!("https://example.com/{}", "a".repeat(500));
        match t.describe(&json!({"url": long}), &c).await.unwrap() {
            ApprovalKind::Other { description } => {
                assert!(description.starts_with("fetch https://example.com/"), "{description}");
                assert_eq!(description.chars().count(), 6 + MAX_DESC_URL_CHARS + 1);
                assert!(description.ends_with('…'));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            t.describe(&json!({"nope": 1}), &c).await,
            Err(ToolError::InvalidArgs(_))
        ));
    }

    #[tokio::test]
    async fn run_refuses_local_targets_without_connecting() {
        let (c, _cancel) = tctx();
        for u in [
            "http://127.0.0.1:8000/x",
            "http://localhost/x",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]/",
            "http://100.64.1.1/",
            "http://[fd00::1]/",
            "http://metadata.internal/",
        ] {
            let out = WebFetch.run(json!({"url": u}), &c).await;
            let content = match out {
                Ok(o) => {
                    assert!(o.is_error, "{u} must fail");
                    o.content
                }
                Err(e) => e.to_string(),
            };
            assert!(content.contains("is a local or private address"), "{u} -> {content}");
        }
        // Credentials and non-http schemes never reach the network either.
        for u in ["https://u:p@example.com/", "file:///etc/passwd", "ftp://example.com/x"] {
            let out = WebFetch.run(json!({"url": u}), &c).await;
            let content = match out {
                Ok(o) => o.content,
                Err(e) => e.to_string(),
            };
            assert!(
                content.contains("user name or password") || content.contains("http(s)"),
                "{u} -> {content}"
            );
        }
        assert!(matches!(
            WebFetch.run(json!({"url": "not a url"}), &c).await,
            Err(ToolError::InvalidArgs(_))
        ));
        assert!(matches!(
            WebFetch.run(json!({}), &c).await,
            Err(ToolError::InvalidArgs(_))
        ));
    }

    #[tokio::test]
    async fn a_cancelled_context_stops_the_fetch() {
        let (c, cancel) = tctx();
        cancel.cancel();
        let r = WebFetch.run(json!({"url": "https://example.com/"}), &c).await;
        assert!(matches!(r, Err(ToolError::Cancelled)), "{r:?}");
    }

    /// Needs internet access: `cargo test -p prism-engine -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn fetches_example_com_for_real() {
        let (c, _cancel) = tctx();
        let out = WebFetch
            .run(json!({"url": "https://example.com/", "max_chars": 2_000}), &c)
            .await
            .unwrap();
        assert!(!out.is_error, "{}", out.content);
        assert!(out.content.starts_with("URL: https://example.com/\n"), "{}", out.content);
        assert!(out.content.contains("Title: Example Domain"), "{}", out.content);
        assert!(out.content.contains("Example Domain"), "{}", out.content);
    }
}

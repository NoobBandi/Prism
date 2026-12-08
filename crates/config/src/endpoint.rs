//! Base URL / host normalisation and request-URL resolution.
//!
//! ## Storage convention
//! `base_url` is stored at the API **root**; the path each kind needs is added
//! when a request is sent:
//!
//! | kind | stored | chat request |
//! | --- | --- | --- |
//! | `openai_compat` | `https://api.deepseek.com` | `…/v1/chat/completions` (empty path ⇒ `/v1`) |
//! | `openai_compat` | `https://openrouter.ai/api/v1` | `…/api/v1/chat/completions` (other paths kept) |
//! | `openai_responses` | like `openai_compat` | `…/v1/responses` |
//! | `anthropic` | `https://api.anthropic.com` | `…/v1/messages` |
//! | `gemini` | `https://generativelanguage.googleapis.com` | `…/v1beta/models/{m}:streamGenerateContent` (empty path ⇒ `/v1beta`) |
//! | self-hosted (`server` set) | `http://192.168.1.20:11434` | `…` + server API path (`/v1`, `/api/v1`, `/engines/v1`) + `/chat/completions` |
//!
//! Older configs that still contain `/v1` keep working: a path that is
//! exactly `/v1` is equivalent to the root.
//!
//! ## Host rules (self-hosted servers and scheme-less input)
//! - accepted: `192.168.1.20`, `192.168.1.20:11434`, `http://…`, `studio.local`,
//!   with or without a trailing `/v1`, `/api`, `/v1/chat/completions` …
//! - no scheme: loopback / private IPs (10/8, 172.16/12, 192.168/16,
//!   169.254/16, 100.64/10, fc00::/7, fe80::/10), `.local` / `.lan` /
//!   `.home.arpa` / `.internal` names and single-label hosts get `http://`;
//!   everything else gets `https://`.
//! - `localhost` (and `0.0.0.0`) become `127.0.0.1`: Ollama and GPT4All only
//!   listen on IPv4 and `::1` can hang.
//! - no port: self-hosted servers get their default port (except the cloud
//!   location).

use serde::{Deserialize, Serialize};

use prism_protocol::{ErrorCode, ProviderErrorInfo};

use crate::servers::{self, ServerSpec};
use crate::{ConfigWarning, Location, ProviderConfig, ProviderKind};

/// A loosely parsed URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LooseUrl {
    /// `None` when the input had no scheme.
    pub scheme: Option<String>,
    /// Lowercased; IPv6 keeps its brackets.
    pub host: String,
    pub port: Option<u16>,
    /// `""` or `/a/b` (no trailing slash).
    pub path: String,
    /// `""` or `?…`.
    pub query: String,
}

impl LooseUrl {
    pub fn origin(&self) -> String {
        let scheme = self.scheme.as_deref().unwrap_or("https");
        match self.port {
            Some(p) => format!("{scheme}://{}:{p}", self.host),
            None => format!("{scheme}://{}", self.host),
        }
    }
    pub fn to_url(&self) -> String {
        format!("{}{}{}", self.origin(), self.path, self.query)
    }
}

/// How a host is reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostClass {
    Loopback,
    Private,
    Public,
}

fn invalid(input: &str, why: &str) -> ProviderErrorInfo {
    ProviderErrorInfo::new(ErrorCode::InvalidUrl)
        .with_detail(format!("{why}: {input}"))
        .with_field("base_url")
}

/// Programs people paste from a terminal or a README instead of an address
/// (`ollama run qwen3:14b`, `OLLAMA_HOST=0.0.0.0 ollama serve`, `$ lms server start`).
const COMMANDS: &[&str] = &[
    "ollama",
    "lms",
    "llama-server",
    "llama-cli",
    "llama.cpp",
    "vllm",
    "sglang",
    "docker",
    "podman",
    "curl",
    "wget",
    "http",
    "python",
    "python3",
    "uv",
    "uvx",
    "pip",
    "pipx",
    "mlx_lm.server",
    "lemonade-server",
    "koboldcpp",
    "localai",
    "jan",
    "npx",
    "brew",
    "sudo",
    "export",
    "set",
    "setx",
    "systemctl",
    "launchctl",
];

/// Whether `s` (which contains whitespace) reads like a shell command.
pub fn looks_like_command(s: &str) -> bool {
    let mut words = s.split_whitespace().peekable();
    // Prompt markers: `$ ollama serve`, `> ollama ps`, `% …`, `PS> …`.
    while let Some(w) = words.peek() {
        if matches!(*w, "$" | ">" | "%" | "#" | "PS>") {
            words.next();
        } else {
            break;
        }
    }
    // A leading `NAME=value` environment assignment.
    let env_assignment = words.peek().is_some_and(|w| {
        w.split_once('=').is_some_and(|(k, _)| {
            !k.is_empty()
                && k.chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        })
    });
    if env_assignment {
        return true;
    }
    let Some(first) = words.next() else {
        return false;
    };
    let first = first.trim_start_matches(['$', '>']).to_ascii_lowercase();
    let prog = first.rsplit('/').next().unwrap_or(&first);
    COMMANDS.contains(&prog) || prog.starts_with("ollama")
}

/// Parse `input` leniently (scheme optional). Template placeholders
/// (`{resource}`) are allowed in the host.
pub fn parse_loose(input: &str) -> Result<LooseUrl, ProviderErrorInfo> {
    let s = input.trim();
    if s.is_empty() {
        return Err(ProviderErrorInfo::new(ErrorCode::InvalidUrl)
            .with_message("The address is empty.")
            .with_field("base_url"));
    }
    if s.chars().any(char::is_whitespace) {
        if looks_like_command(s) {
            // Still rejected, but marked so the UI can say 「看起來貼的是終端機指令」.
            return Err(ProviderErrorInfo::new(ErrorCode::InvalidUrl)
                .with_message("This looks like a terminal command, not an address. Enter the host, e.g. 192.168.1.20.")
                .with_detail(format!("terminal command: {s}"))
                .with_field("base_url"));
        }
        return Err(invalid(s, "contains spaces"));
    }
    let (scheme, rest) = match s.split_once("://") {
        Some((sch, rest)) => {
            let sch = sch.to_ascii_lowercase();
            if sch != "http" && sch != "https" {
                return Err(invalid(s, "only http:// and https:// are supported"));
            }
            (Some(sch), rest)
        }
        None => (None, s),
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let tail = &rest[end..];
    if authority.contains('@') {
        return Err(invalid(
            s,
            "credentials in the URL are not supported; use the API key field",
        ));
    }
    let (host, port) = if let Some(after) = authority.strip_prefix('[') {
        let close = after
            .find(']')
            .ok_or_else(|| invalid(s, "unterminated IPv6 address"))?;
        let host = format!("[{}]", after[..close].to_ascii_lowercase());
        let port_part = &after[close + 1..];
        let port = match port_part.strip_prefix(':') {
            Some(p) => Some(p.parse::<u16>().map_err(|_| invalid(s, "bad port"))?),
            None if port_part.is_empty() => None,
            None => return Err(invalid(s, "bad IPv6 address")),
        };
        (host, port)
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (
                h.to_ascii_lowercase(),
                Some(p.parse::<u16>().map_err(|_| invalid(s, "bad port"))?),
            ),
            None => (authority.to_ascii_lowercase(), None),
        }
    };
    let host = host.trim_end_matches('.').to_string();
    if host.is_empty() {
        return Err(invalid(s, "missing host"));
    }
    if !host.starts_with('[')
        && !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '{' | '}'))
    {
        return Err(invalid(s, "the host contains invalid characters"));
    }
    if port == Some(0) {
        return Err(invalid(s, "bad port"));
    }
    let (path_part, query) = match tail.find(['?', '#']) {
        Some(i) => {
            let q = &tail[i..];
            // Fragments are meaningless for API calls.
            let q = q.split('#').next().unwrap_or("");
            (
                &tail[..i],
                if q.len() > 1 {
                    q.to_string()
                } else {
                    String::new()
                },
            )
        }
        None => (tail, String::new()),
    };
    let mut path = String::new();
    for seg in path_part.split('/').filter(|x| !x.is_empty()) {
        path.push('/');
        path.push_str(seg);
    }
    Ok(LooseUrl {
        scheme,
        host,
        port,
        path,
        query,
    })
}

fn parse_ipv4(h: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u8; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || p.len() > 3 || !p.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        out[i] = p.parse().ok()?;
    }
    Some(out)
}

/// Classify a (lowercased) host.
pub fn classify_host(host: &str) -> HostClass {
    let h = host.trim_end_matches('.');
    if h == "localhost" || h.ends_with(".localhost") || h == "[::1]" || h == "0.0.0.0" {
        return HostClass::Loopback;
    }
    if let Some([a, b, ..]) = parse_ipv4(h) {
        return match (a, b) {
            (127, _) => HostClass::Loopback,
            (10, _) | (192, 168) | (169, 254) => HostClass::Private,
            (172, 16..=31) => HostClass::Private,
            (100, 64..=127) => HostClass::Private, // CGNAT / Tailscale
            _ => HostClass::Public,
        };
    }
    if let Some(v6) = h.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        let first = v6.split(':').next().unwrap_or("");
        return if first.starts_with("fc")
            || first.starts_with("fd")
            || first.starts_with("fe8")
            || first.starts_with("fe9")
            || first.starts_with("fea")
            || first.starts_with("feb")
        {
            HostClass::Private
        } else {
            HostClass::Public
        };
    }
    if !h.contains('.') {
        return HostClass::Private; // single-label LAN name ("studio", "gpu-box")
    }
    for suffix in [
        ".local",
        ".lan",
        ".home.arpa",
        ".internal",
        ".localdomain",
        ".home",
    ] {
        if h.ends_with(suffix) {
            return HostClass::Private;
        }
    }
    HostClass::Public
}

/// Whether a base URL points at this machine or the local network.
pub fn is_local_url(base_url: &str) -> bool {
    parse_loose(base_url)
        .map(|u| classify_host(&u.host) != HostClass::Public)
        .unwrap_or(false)
}

fn strip_suffix_ci<'a>(path: &'a str, suffix: &str) -> Option<&'a str> {
    if path.len() >= suffix.len() && path[path.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
    {
        Some(&path[..path.len() - suffix.len()])
    } else {
        None
    }
}

/// Strip any of `suffixes` repeatedly from the end of `path`.
fn strip_all(path: &str, suffixes: &[&str]) -> String {
    let mut p = path.to_string();
    loop {
        let before = p.len();
        for s in suffixes {
            if let Some(r) = strip_suffix_ci(&p, s) {
                p = r.to_string();
            }
        }
        if p.len() == before {
            return p;
        }
    }
}

fn warn(code: &str, message: impl Into<String>) -> ConfigWarning {
    ConfigWarning {
        code: code.into(),
        message: message.into(),
        provider: None,
        field: Some("base_url".into()),
    }
}

/// Inputs for [`normalize`].
#[derive(Debug, Clone, Copy, Default)]
pub struct EndpointSpec<'a> {
    pub kind: ProviderKind,
    /// Self-hosted server type (`ProviderConfig.server`).
    pub server: Option<&'a str>,
    pub location: Option<Location>,
    /// Preset override of the implied API path for an empty path (e.g. `""`).
    pub api_path: Option<&'a str>,
}

impl<'a> EndpointSpec<'a> {
    pub fn for_provider(cfg: &'a ProviderConfig) -> Self {
        let preset_path = cfg
            .preset
            .as_deref()
            .and_then(crate::presets::find_builtin)
            .and_then(|p| p.api_path.as_deref());
        // `find_builtin` returns a 'static preset, so the borrow is fine.
        EndpointSpec {
            kind: cfg.kind,
            server: cfg.server.as_deref(),
            location: cfg.location,
            api_path: preset_path,
        }
    }

    fn server_spec(&self) -> Option<&'static ServerSpec> {
        self.server.and_then(servers::spec)
    }
}

/// Normalised base URL plus warnings, or an `invalid_url` error.
pub fn normalize(
    raw: &str,
    spec: EndpointSpec<'_>,
) -> Result<(String, Vec<ConfigWarning>), ProviderErrorInfo> {
    let mut u = parse_loose(raw)?;
    let mut warnings = Vec::new();
    if u.host == "localhost" || u.host.ends_with(".localhost") || u.host == "0.0.0.0" {
        u.host = "127.0.0.1".into();
    }
    let class = classify_host(&u.host);
    if u.scheme.is_none() {
        u.scheme = Some(if class == HostClass::Public {
            "https".into()
        } else {
            "http".into()
        });
    }
    let server = spec.server_spec();
    let self_hosted = server.is_some_and(|s| !s.keep_path);
    let cloud = spec.location == Some(Location::Cloud);
    if let Some(s) = server {
        if u.port.is_none()
            && !cloud
            && (spec.location == Some(Location::Lan)
                || spec.location == Some(Location::Local)
                || class != HostClass::Public)
        {
            u.port = Some(s.default_port);
        }
    }
    let before = u.path.clone();
    u.path = if self_hosted {
        strip_all(
            &u.path,
            &[
                "/chat/completions",
                "/completions",
                "/responses",
                "/models",
                "/v1",
                "/api",
                "/engines",
                "/openai",
            ],
        )
    } else {
        match spec.kind {
            ProviderKind::OpenaiCompat | ProviderKind::OpenaiResponses => {
                let p = strip_all(
                    &u.path,
                    &["/chat/completions", "/completions", "/responses", "/models"],
                );
                if p.eq_ignore_ascii_case("/v1") && spec.api_path.is_none() {
                    String::new()
                } else {
                    p
                }
            }
            ProviderKind::Anthropic => strip_all(&u.path, &["/messages", "/models", "/v1"]),
            ProviderKind::Gemini => {
                let mut p = u.path.clone();
                if let Some(i) = p.to_ascii_lowercase().find("/models") {
                    p.truncate(i);
                }
                if p.eq_ignore_ascii_case("/v1beta") {
                    String::new()
                } else {
                    p
                }
            }
        }
    };
    if u.path != before
        && !(before.eq_ignore_ascii_case("/v1") || before.eq_ignore_ascii_case("/v1beta"))
    {
        warnings.push(warn(
            "url_normalized",
            format!(
                "Removed '{}' from the address; Prism adds the API path itself.",
                &before[u.path.len().min(before.len())..]
            ),
        ));
    }
    // Kind / URL mismatch hints.
    let lower = u.to_url().to_ascii_lowercase();
    let typed = before.to_ascii_lowercase();
    match spec.kind {
        ProviderKind::Anthropic
            if typed.ends_with("/chat/completions") || typed.ends_with("/responses") =>
        {
            u.path = strip_all(&u.path, &["/chat/completions", "/responses", "/v1"]);
            warnings.push(warn("kind_mismatch", "This is an OpenAI-format address; choose the OpenAI API format or use the Anthropic endpoint."));
        }
        ProviderKind::OpenaiCompat | ProviderKind::OpenaiResponses
            if typed.ends_with("/messages") =>
        {
            warnings.push(warn(
                "kind_mismatch",
                "This is an Anthropic-format address; choose the Anthropic API format.",
            ));
        }
        ProviderKind::OpenaiCompat | ProviderKind::OpenaiResponses
            if u.host == "api.anthropic.com" || lower.contains("/anthropic") =>
        {
            warnings.push(warn("kind_mismatch", "This looks like an Anthropic-compatible endpoint; choose the Anthropic API format."));
        }
        ProviderKind::Anthropic
            if lower.contains("/compatible-mode")
                || lower.contains("/paas/")
                || lower.ends_with("/openai")
                || u.host == "api.openai.com" =>
        {
            warnings.push(warn(
                "kind_mismatch",
                "This looks like an OpenAI-compatible endpoint; choose the OpenAI API format.",
            ));
        }
        ProviderKind::Gemini if lower.ends_with("/openai") => {
            warnings.push(warn("kind_mismatch", "This is Gemini's OpenAI-compatible endpoint; choose the OpenAI API format or remove '/openai'."));
        }
        _ => {}
    }
    if u.scheme.as_deref() == Some("http") && class == HostClass::Public {
        warnings.push(warn(
            "insecure_http",
            "Unencrypted connection: the key and conversation are sent in plain text.",
        ));
    } else if u.scheme.as_deref() == Some("http") && class == HostClass::Private {
        warnings.push(warn(
            "unencrypted_lan",
            "Unencrypted connection on the local network.",
        ));
    }
    Ok((u.to_url(), warnings))
}

/// The base adapters send requests to (adds the implied API path).
/// Falls back to the raw value when it does not parse.
pub fn request_base(base_url: &str, spec: EndpointSpec<'_>) -> String {
    let Ok((norm, _)) = normalize(base_url, spec) else {
        return base_url.trim().trim_end_matches('/').to_string();
    };
    let Ok(u) = parse_loose(&norm) else {
        return norm;
    };
    let server = spec.server_spec();
    match spec.kind {
        ProviderKind::OpenaiCompat | ProviderKind::OpenaiResponses => match server {
            Some(s) if !s.keep_path => format!("{}{}{}", u.origin(), u.path, s.api_path),
            _ if u.path.is_empty() => format!("{}{}", u.origin(), spec.api_path.unwrap_or("/v1")),
            _ => format!("{}{}", u.origin(), u.path),
        },
        ProviderKind::Anthropic => format!("{}{}", u.origin(), u.path),
        ProviderKind::Gemini if u.path.is_empty() => format!("{}/v1beta", u.origin()),
        ProviderKind::Gemini => format!("{}{}", u.origin(), u.path),
    }
}

/// Root (`scheme://host:port` + any proxy prefix) used for native server APIs
/// (`/api/tags`, `/props` …).
pub fn native_root(base_url: &str, spec: EndpointSpec<'_>) -> Option<String> {
    let (norm, _) = normalize(base_url, spec).ok()?;
    let u = parse_loose(&norm).ok()?;
    let path = strip_all(&u.path, &["/v1", "/api", "/engines"]);
    Some(format!("{}{}", u.origin(), path))
}

/// Everything the UI shows under the URL field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedUrl {
    /// Normalised value that will be stored.
    pub base_url: String,
    /// Full chat request URL (`{model}` placeholder for Gemini).
    pub chat_url: String,
    pub models_url: String,
    /// Native metadata root for self-hosted servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_url: Option<String>,
    pub host_class: HostClass,
    pub warnings: Vec<ConfigWarning>,
}

pub fn resolve(raw: &str, spec: EndpointSpec<'_>) -> Result<ResolvedUrl, ProviderErrorInfo> {
    let (base_url, warnings) = normalize(raw, spec)?;
    let base = request_base(&base_url, spec);
    let (chat_url, models_url) = match spec.kind {
        ProviderKind::OpenaiCompat => {
            (format!("{base}/chat/completions"), format!("{base}/models"))
        }
        ProviderKind::OpenaiResponses => (format!("{base}/responses"), format!("{base}/models")),
        ProviderKind::Anthropic => (format!("{base}/v1/messages"), format!("{base}/v1/models")),
        ProviderKind::Gemini => (
            format!("{base}/models/{{model}}:streamGenerateContent?alt=sse"),
            format!("{base}/models"),
        ),
    };
    let host_class = parse_loose(&base_url)
        .map(|u| classify_host(&u.host))
        .unwrap_or(HostClass::Public);
    let native_url = spec
        .server
        .filter(|s| servers::spec(s).is_some_and(|x| !x.keep_path))
        .and_then(|_| native_root(&base_url, spec));
    Ok(ResolvedUrl {
        base_url,
        chat_url,
        models_url,
        native_url,
        host_class,
        warnings,
    })
}

/// Base URL for a self-hosted server from the user's location + host input.
/// `cloud` ignores `host` and uses the server's cloud URL.
pub fn self_hosted_base(
    server: &str,
    location: Location,
    host: &str,
) -> Result<String, ProviderErrorInfo> {
    let spec = servers::spec(server).ok_or_else(|| {
        ProviderErrorInfo::new(ErrorCode::InvalidConfig)
            .with_detail(format!("unknown server type '{server}'"))
            .with_field("server")
    })?;
    let input = match location {
        Location::Cloud => spec.cloud_url.map(str::to_string).ok_or_else(|| {
            ProviderErrorInfo::new(ErrorCode::Unsupported)
                .with_message(format!("{} has no cloud service.", spec.name))
                .with_field("location")
        })?,
        Location::Local if host.trim().is_empty() => format!("127.0.0.1:{}", spec.default_port),
        _ if host.trim().is_empty() => {
            return Err(ProviderErrorInfo::new(ErrorCode::InvalidUrl)
                .with_message("Enter the other computer's IP address or host name.")
                .with_field("host"))
        }
        _ => host.trim().to_string(),
    };
    let es = EndpointSpec {
        kind: ProviderKind::OpenaiCompat,
        server: Some(server),
        location: Some(location),
        api_path: None,
    };
    normalize(&input, es).map(|(u, _)| u)
}

/// Short host label for display names / list rows (`192.168.1.20`, `ollama.com`).
pub fn host_label(base_url: &str) -> String {
    parse_loose(base_url)
        .map(|u| u.host)
        .unwrap_or_else(|_| base_url.to_string())
}

/// Replace `{name}` placeholders with `vars`. Errors name the first missing variable.
pub fn fill_template(
    url: &str,
    vars: &std::collections::BTreeMap<String, String>,
) -> Result<String, String> {
    let mut out = String::with_capacity(url.len());
    let mut rest = url;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let end = after
            .find('}')
            .ok_or_else(|| "unterminated '{'".to_string())?;
        let name = &after[..end];
        match vars.get(name).map(|v| v.trim()).filter(|v| !v.is_empty()) {
            Some(v) => out.push_str(v),
            None => return Err(name.to_string()),
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

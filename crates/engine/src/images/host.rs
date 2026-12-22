//! Which API a provider makes pictures and videos with, where it is and how to
//! sign in. Declared by the preset or in the config, never guessed from a host.

use anyhow::{bail, Context};
use prism_config::{AuthType, ProviderConfig};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Api {
    #[default]
    DashScope,
    OpenRouter,
    OpenAi,
    Gemini,
}

#[derive(Debug, Clone)]
pub struct Host {
    pub api: Api,
    /// DashScope: `scheme://host`; the others: up to and with the version (`…/v1`).
    pub base: String,
    /// The provider's extra headers.
    headers: Vec<(String, String)>,
}

/// `scheme://host[:port]` of an address.
pub(super) fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.trim().split_once("://")?;
    let host = rest.split(['/', '?', '#']).next().filter(|h| !h.is_empty())?;
    Some(format!("{scheme}://{host}"))
}

/// `None`: this provider has no picture API Prism speaks.
pub fn of(provider: &ProviderConfig) -> Option<Host> {
    let api = match provider.effective_image_generation()?.as_str() {
        "dashscope" => Api::DashScope,
        "openrouter" => Api::OpenRouter,
        "openai" => Api::OpenAi,
        "gemini" => Api::Gemini,
        _ => return None,
    };
    // A ChatGPT plan's sign-in is not good for the API.
    if provider.auth == Some(AuthType::Chatgpt) {
        return None;
    }
    let origin = origin_of(&provider.base_url)?;
    let base = match api {
        Api::DashScope => origin,
        // Also when chat goes through Gemini's OpenAI-compatible address.
        Api::Gemini => provider.request_base().trim_end_matches('/').trim_end_matches("/openai").to_string(),
        _ => provider.request_base().trim_end_matches('/').to_string(),
    };
    Some(Host { api, base, headers: provider.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect() })
}

impl Host {
    pub fn new(api: Api, base: impl Into<String>) -> Self {
        Self { api, base: base.into(), headers: vec![] }
    }

    /// Signs a request to this host.
    pub(super) fn sign(&self, r: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
        let r = self.headers.iter().fold(r, |r, (k, v)| r.header(k, v));
        match self.api {
            Api::Gemini => r.header("x-goog-api-key", key).header("Api-Revision", "2026-05-20"),
            _ => r.bearer_auth(key),
        }
    }

    /// Fetches a file. The key goes only to this host, also when it sends
    /// elsewhere (`client` must not follow by itself). Addresses may be signed:
    /// they are not in the messages.
    pub(super) async fn get(&self, client: &reqwest::Client, key: &str, url: &str) -> anyhow::Result<reqwest::Response> {
        let mut url = reqwest::Url::parse(url).context("not an address")?;
        for _ in 0..6 {
            let mut r = client.get(url.clone());
            if self.owns(url.as_str()) {
                r = self.sign(r, key);
            }
            let r = r.send().await.and_then(|r| r.error_for_status()).map_err(reqwest::Error::without_url)?;
            if !r.status().is_redirection() {
                return Ok(r);
            }
            let to = r.headers().get(reqwest::header::LOCATION).and_then(|l| l.to_str().ok()).context("sent nowhere")?;
            url = url.join(to).context("sent nowhere")?;
        }
        bail!("sent on too often")
    }

    /// Whether list prices are this host's: `Some(false)` for a plan (it counts
    /// credits), `None` when that isn't known (a proxy, another region).
    /// OpenRouter's list says its own.
    pub fn priced(&self) -> Option<bool> {
        let host = self.base.split("://").nth(1)?.split(['/', ':']).next()?.to_ascii_lowercase();
        match self.api {
            Api::OpenRouter => Some(true),
            Api::OpenAi => (host == "api.openai.com").then_some(true),
            Api::Gemini => (host == "generativelanguage.googleapis.com").then_some(true),
            Api::DashScope if host.starts_with("token-plan.") => Some(false),
            Api::DashScope => (host == "dashscope-intl.aliyuncs.com" || host.ends_with(".ap-southeast-1.maas.aliyuncs.com")).then_some(true),
        }
    }

    /// Whether `url` is on this host, and so may see the key.
    pub(super) fn owns(&self, url: &str) -> bool {
        origin_of(url).is_some_and(|o| origin_of(&self.base) == Some(o))
    }
}

/// "code: message" out of an error answer, in any of the four shapes:
/// `{code, message}`, `{error: {code|type|status, message}}`, OpenRouter's
/// `error.metadata`, a plain `{error: "…"}`.
pub(super) fn reason(v: &Value) -> Option<String> {
    let e = if v["error"].is_null() { v } else { &v["error"] };
    if let Some(s) = e.as_str() {
        return Some(s.to_string()).filter(|s| !s.is_empty());
    }
    let text = |x: &Value| x.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let flagged = e.pointer("/metadata/reasons").and_then(Value::as_array).is_some_and(|r| !r.is_empty());
    let code = if flagged {
        Some("content_policy_violation".to_string())
    } else {
        text(&e["metadata"]["error_type"]).or_else(|| text(&e["code"])).or_else(|| text(&e["status"])).or_else(|| text(&e["type"]))
    };
    match (code, text(&e["message"])) {
        (Some(c), Some(m)) => Some(format!("{c}: {m}")),
        (c, m) => c.or(m),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn declared_not_sniffed() {
        let at = |preset: Option<&str>, url: &str, cap: Option<&str>| of(&ProviderConfig { preset: preset.map(str::to_string), base_url: url.into(), image_generation: cap.map(str::to_string), ..Default::default() }).map(|h| (h.api, h.base));
        assert_eq!(at(Some("qwen"), "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", None), Some((Api::DashScope, "https://token-plan.ap-southeast-1.maas.aliyuncs.com".into())));
        // A DashScope-looking host without the capability is not enough.
        assert_eq!(at(None, "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", None), None);
        // Said in the config for an endpoint of one's own (a proxy).
        assert_eq!(at(None, "https://proxy.example.com/v1", Some("dashscope")), Some((Api::DashScope, "https://proxy.example.com".into())));
        assert_eq!(at(Some("openai"), "https://api.openai.com", None), Some((Api::OpenAi, "https://api.openai.com/v1".into())));
        assert_eq!(at(Some("openrouter"), "https://openrouter.ai/api/v1", None), Some((Api::OpenRouter, "https://openrouter.ai/api/v1".into())));
        assert_eq!(at(Some("deepseek"), "https://api.deepseek.com", None), None);
        assert_eq!(at(None, "https://x.example/v1", Some("midjourney")), None);
        let plan = ProviderConfig { preset: Some("openai".into()), base_url: "https://api.openai.com".into(), auth: Some(AuthType::Chatgpt), ..Default::default() };
        assert!(of(&plan).is_none());
        for url in ["https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta/openai"] {
            let kind = if url.ends_with("openai") { prism_config::ProviderKind::OpenaiCompat } else { prism_config::ProviderKind::Gemini };
            let h = of(&ProviderConfig { preset: Some("gemini".into()), kind, base_url: url.into(), ..Default::default() }).unwrap();
            assert_eq!(h.base, "https://generativelanguage.googleapis.com/v1beta");
            assert!(h.owns("https://generativelanguage.googleapis.com/v1beta/files/x:download?alt=media") && !h.owns("https://generativelanguage.googleapis.com.evil.example/x") && !h.owns("http://generativelanguage.googleapis.com/x"));
        }
    }

    #[test]
    fn prices_only_where_they_are_listed() {
        for (api, base, want) in [
            (Api::DashScope, "https://dashscope-intl.aliyuncs.com", Some(true)),
            (Api::DashScope, "https://token-plan.ap-southeast-1.maas.aliyuncs.com", Some(false)),
            (Api::DashScope, "https://dashscope.aliyuncs.com", None),
            (Api::OpenAi, "https://api.openai.com/v1", Some(true)),
            (Api::OpenAi, "https://proxy.example/v1", None),
            (Api::Gemini, "https://generativelanguage.googleapis.com/v1beta", Some(true)),
        ] {
            assert_eq!(Host::new(api, base).priced(), want, "{base}");
        }
    }

    #[test]
    fn reasons() {
        for (v, want) in [
            (json!({ "code": "A", "message": "b" }), Some("A: b")),
            (json!({ "code": "", "message": null }), None),
            (json!({ "error": { "message": "no", "type": "image_generation_user_error", "code": "moderation_blocked" } }), Some("moderation_blocked: no")),
            (json!({ "error": { "message": "bad", "type": "invalid_request_error", "code": null } }), Some("invalid_request_error: bad")),
            (json!({ "error": { "code": 403, "message": "no", "metadata": { "error_type": "refusal" } } }), Some("refusal: no")),
            (json!({ "error": { "code": 403, "message": "flagged", "metadata": { "reasons": ["violence"], "flagged_input": "…" } } }), Some("content_policy_violation: flagged")),
            (json!({ "error": { "code": 402, "message": "Insufficient credits" } }), Some("Insufficient credits")),
            (json!({ "error": { "code": 400, "message": "bad", "status": "INVALID_ARGUMENT" } }), Some("INVALID_ARGUMENT: bad")),
            (json!({ "error": "Generated video rejected by content moderation." }), Some("Generated video rejected by content moderation.")),
            (json!(null), None),
        ] {
            assert_eq!(reason(&v).as_deref(), want, "{v}");
        }
    }
}

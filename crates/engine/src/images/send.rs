//! Asking for pictures: one function for each API. What a model doesn't take is
//! never in a request (see [`super::caps`]), and none is sent twice.

use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use base64::Engine as _;
use serde_json::{json, Value};

use super::caps::Caps;
use super::host::{reason, Api, Host};

pub(super) struct Ask<'a> {
    pub model: &'a str,
    pub prompt: &'a str,
    pub caps: &'a Caps,
    pub n: u32,
    /// "1024*1024", or a tier's name; `None`: the model decides.
    pub size: Option<String>,
    /// "3:4", or "auto".
    pub ratio: &'a str,
    /// `data:` URLs, in the order the prompt counts them.
    pub refs: Vec<String>,
    pub seed: Option<i64>,
    pub negative: Option<String>,
    pub quality: Option<&'a str>,
}

pub(super) enum Picture {
    /// Where it can be fetched for a while.
    At(String),
    Is(Vec<u8>),
}

pub(super) struct Answer {
    pub pictures: Vec<Picture>,
    /// US dollars: what the provider says, or its list price for what it counted.
    pub cost: Option<f64>,
}

pub(super) const NOTHING: &str = "the model returned no images";

pub(super) async fn ask(client: &reqwest::Client, host: &Host, key: &str, a: Ask<'_>) -> anyhow::Result<Answer> {
    let (path, body) = match host.api {
        Api::DashScope => dashscope(&a),
        Api::OpenRouter => ("/images", openrouter(&a)),
        Api::OpenAi => openai(&a),
        Api::Gemini => ("/interactions", gemini(&a)),
    };
    let sent = host.sign(client.post(format!("{}{path}", host.base)), key).json(&body).send().await;
    let resp = sent.map_err(reqwest::Error::without_url).context("image request failed")?;
    let status = resp.status();
    let text = resp.bytes().await.map_err(reqwest::Error::without_url).context("image request failed")?;
    let v: Value = match serde_json::from_slice(&text) {
        Ok(v) => v,
        Err(_) if !status.is_success() => bail!("HTTP {}", status.as_u16()),
        Err(e) => return Err(e).context("image response was not JSON"),
    };
    // DashScope may put an error into an answer of 200, as Gemini may.
    let bad = !status.is_success() || v["error"].is_object() || host.api == Api::DashScope && v["code"].as_str().is_some_and(|c| !c.is_empty());
    if bad {
        bail!("{} {}", status.as_u16(), reason(&v).unwrap_or_else(|| "unknown error".into()));
    }
    let answer = match host.api {
        Api::DashScope => Answer { pictures: urls(&v), cost: None },
        Api::OpenRouter => Answer { pictures: data(&v)?, cost: v["usage"]["cost"].as_f64() },
        Api::OpenAi => Answer { pictures: data(&v)?, cost: a.caps.usd_tokens.and_then(|usd| counted(&v["usage"], usd)) },
        Api::Gemini => Answer { pictures: steps(&v)?, cost: None },
    };
    if answer.pictures.is_empty() {
        bail!(NOTHING);
    }
    Ok(answer)
}

// ── DashScope ───────────────────────────────────────────────────────────────

fn dashscope(a: &Ask<'_>) -> (&'static str, Value) {
    let mut content: Vec<Value> = a.refs.iter().map(|r| json!({ "image": r })).collect();
    content.push(json!({ "text": a.prompt }));
    // Always said: left out, some models make four.
    let mut params = json!({ "n": a.n });
    if let Some(size) = &a.size {
        params["size"] = json!(size);
    }
    if let Some(seed) = a.seed {
        params["seed"] = json!(seed);
    }
    if let Some(n) = &a.negative {
        params["negative_prompt"] = json!(n);
    }
    ("/api/v1/services/aigc/multimodal-generation/generation", json!({ "model": a.model, "input": { "messages": [{ "role": "user", "content": content }] }, "parameters": params }))
}

fn urls(v: &Value) -> Vec<Picture> {
    let list = |v: Option<&Value>| v.and_then(Value::as_array).cloned().unwrap_or_default();
    list(v.pointer("/output/choices")).iter().flat_map(|c| list(c.pointer("/message/content"))).filter_map(|it| it["image"].as_str().map(|u| Picture::At(u.into()))).collect()
}

// ── OpenRouter ──────────────────────────────────────────────────────────────

fn openrouter(a: &Ask<'_>) -> Value {
    let mut b = json!({ "model": a.model, "prompt": a.prompt });
    if a.caps.count > 1 {
        b["n"] = json!(a.n);
    }
    if a.caps.named {
        if let Some(tier) = &a.size {
            b["resolution"] = json!(tier);
        }
        if a.ratio != "auto" || a.caps.says_auto {
            b["aspect_ratio"] = json!(a.ratio);
        }
    } else if let Some(size) = &a.size {
        b["size"] = json!(size.replace('*', "x"));
    }
    if !a.refs.is_empty() {
        b["input_references"] = a.refs.iter().map(|r| json!({ "type": "image_url", "image_url": { "url": r } })).collect();
    }
    if let Some(seed) = a.seed {
        b["seed"] = json!(seed);
    }
    if let Some(q) = a.quality {
        b["quality"] = json!(q);
    }
    b
}

/// OpenAI's `data: [{ b64_json | url }]`.
fn data(v: &Value) -> anyhow::Result<Vec<Picture>> {
    v["data"].as_array().into_iter().flatten().filter_map(|d| match (d["b64_json"].as_str(), d["url"].as_str()) {
        (Some(b), _) => Some(decode(b)),
        (None, Some(u)) => Some(Ok(Picture::At(u.into()))),
        _ => None,
    }).collect()
}

fn decode(b64: &str) -> anyhow::Result<Picture> {
    base64::engine::general_purpose::STANDARD.decode(b64).map(Picture::Is).context("the picture could not be read")
}

// ── OpenAI ──────────────────────────────────────────────────────────────────

fn openai(a: &Ask<'_>) -> (&'static str, Value) {
    let size = a.size.as_ref().map_or("auto".into(), |s| s.replace('*', "x"));
    let mut b = json!({ "model": a.model, "prompt": a.prompt, "n": a.n, "size": size });
    if let Some(q) = a.quality {
        b["quality"] = json!(q);
    }
    if a.refs.is_empty() {
        return ("/images/generations", b);
    }
    b["images"] = a.refs.iter().map(|r| json!({ "image_url": r })).collect();
    ("/images/edits", b)
}

/// The list price of the tokens it counted.
fn counted(usage: &Value, [words, pictures, out]: [f64; 3]) -> Option<f64> {
    let made = usage["output_tokens"].as_f64().filter(|n| *n > 0.0)?;
    let of = |k: &str| usage["input_tokens_details"][k].as_f64();
    let (text, image) = (of("text_tokens").or_else(|| usage["input_tokens"].as_f64()).unwrap_or(0.0), of("image_tokens").unwrap_or(0.0));
    Some((text * words + image * pictures + made * out) / 1e6)
}

// ── Gemini ──────────────────────────────────────────────────────────────────

/// `data:image/png;base64,…` as an input of the Interactions API.
pub(super) fn inline(url: &str) -> Value {
    let (mime, data) = url.strip_prefix("data:").and_then(|u| u.split_once(";base64,")).unwrap_or(("image/png", ""));
    json!({ "type": "image", "mime_type": mime, "data": data })
}

fn gemini(a: &Ask<'_>) -> Value {
    let mut input: Vec<Value> = a.refs.iter().map(|r| inline(r)).collect();
    input.push(json!({ "type": "text", "text": a.prompt }));
    let mut format = json!({ "type": "image" });
    if let Some(tier) = &a.size {
        format["image_size"] = json!(tier);
    }
    if a.ratio != "auto" {
        format["aspect_ratio"] = json!(a.ratio);
    }
    // Not kept at Google's: nothing here goes on from an earlier interaction.
    json!({ "model": a.model, "input": input, "response_format": format, "store": false })
}

/// The content of a finished interaction that is of `kind`; its drafts are in
/// steps of another type.
pub(super) fn made<'a>(v: &'a Value, kind: &'a str) -> impl Iterator<Item = &'a Value> {
    v["steps"].as_array().into_iter().flatten().filter(|s| s["type"] == "model_output").flat_map(|s| s["content"].as_array().into_iter().flatten()).filter(move |c| c["type"] == kind)
}

/// Why an interaction ended without a result.
pub(super) fn why(v: &Value) -> Option<String> {
    v["errors"].as_array().and_then(|e| e.iter().find_map(reason))
}

fn steps(v: &Value) -> anyhow::Result<Vec<Picture>> {
    let got: Vec<Picture> = made(v, "image").filter_map(|c| match (c["data"].as_str(), c["uri"].as_str()) {
        (Some(d), _) => Some(decode(d)),
        (None, Some(u)) => Some(Ok(Picture::At(u.into()))),
        _ => None,
    }).collect::<anyhow::Result<_>>()?;
    match why(v) {
        Some(why) if got.is_empty() => Err(anyhow!(why)),
        _ => Ok(got),
    }
}

/// Fetch a finished picture; it is made already, so trying again costs nothing.
pub(super) async fn download(client: &reqwest::Client, host: &Host, key: &str, url: &str) -> anyhow::Result<Vec<u8>> {
    let mut last = None;
    for wait in [0, 1, 3] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        match async { Ok::<_, anyhow::Error>(host.get(client, key, url).await?.bytes().await.map_err(reqwest::Error::without_url)?) }.await {
            Ok(b) => return Ok(b.to_vec()),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("no answer")).context("downloading image"))
}

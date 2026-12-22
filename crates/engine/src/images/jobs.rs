//! Asking for a video, looking at it and calling it off, at each API. The rest
//! ([`super::video`]) is the same for all: nothing here is sent twice.
//!
//! - DashScope: `POST …/video-synthesis`, `GET /api/v1/tasks/{id}`
//! - OpenRouter: `POST /videos`, `GET /videos/{id}`, the file at `…/content`
//! - Gemini: a background interaction (`POST /interactions`, `GET …/{id}`),
//!   whose answer has the video in it

use std::time::Duration;

use anyhow::{bail, Context};
use base64::Engine as _;
use serde_json::{json, Value};

use super::host::{reason, Api};
use super::send::{inline, made, why};
use super::video::Access;

const ASK: Duration = Duration::from_secs(180);
const LOOK: Duration = Duration::from_secs(60);

pub(super) struct Ask {
    pub model: String,
    pub prompt: String,
    pub tier: String,
    /// "16:9", or "auto".
    pub ratio: String,
    pub seconds: u32,
    /// `None`: the model has no such choice.
    pub audio: Option<bool>,
    /// `data:` URLs: the first frame, then the last.
    pub frames: Vec<String>,
    pub seed: Option<i64>,
}

pub(super) enum Film {
    At(String),
    Is(Vec<u8>),
}

pub(super) enum Seen {
    Queued,
    Running { progress: Option<u8> },
    Done { film: Film, took_ms: Option<u64>, cost: Option<f64> },
    Failed(String),
    Canceled,
    Unknown,
}

/// What became of a request.
pub(super) enum Sent {
    Task(String),
    /// Surely not made.
    No(String),
    /// Perhaps made, and then billed.
    Unsure(String),
}

/// Whether a job in this status can be called off.
pub(super) fn can_cancel(api: Api, status: &str) -> bool {
    match api {
        Api::DashScope => status == "queued",
        Api::Gemini => matches!(status, "queued" | "running"),
        _ => false,
    }
}

fn body(api: Api, a: &Ask) -> Value {
    let framed = || a.frames.iter().zip(["first_frame", "last_frame"]);
    let shape = Some(a.ratio.as_str()).filter(|r| *r != "auto");
    match api {
        Api::Gemini => {
            let mut input: Vec<Value> = a.frames.iter().map(|f| inline(f)).collect();
            input.push(json!({ "type": "text", "text": a.prompt }));
            let mut format = json!({ "type": "video", "resolution": a.tier.to_lowercase(), "duration": format!("{}s", a.seconds) });
            if let Some(r) = shape {
                format["aspect_ratio"] = json!(r);
            }
            let mut b = json!({ "model": a.model, "input": input, "response_format": format, "background": true });
            if !a.frames.is_empty() {
                b["generation_config"] = json!({ "video_config": { "task": "image_to_video" } });
            }
            b
        }
        Api::DashScope => {
            let mut input = json!({ "prompt": a.prompt });
            if !a.frames.is_empty() {
                input["media"] = framed().map(|(url, kind)| json!({ "type": kind, "url": url })).collect();
            }
            let mut p = json!({ "resolution": a.tier, "ratio": shape.unwrap_or("adaptive"), "duration": a.seconds });
            if let Some(on) = a.audio {
                p["audio"] = json!(on);
            }
            if let Some(seed) = a.seed {
                p["seed"] = json!(seed);
            }
            json!({ "model": a.model, "input": input, "parameters": p })
        }
        Api::OpenRouter | Api::OpenAi => {
            let mut b = json!({ "model": a.model, "prompt": a.prompt, "duration": a.seconds, "resolution": a.tier });
            if let Some(r) = shape {
                b["aspect_ratio"] = json!(r);
            }
            if !a.frames.is_empty() {
                b["frame_images"] = framed().map(|(url, kind)| json!({ "type": "image_url", "image_url": { "url": url }, "frame_type": kind })).collect();
            }
            if let Some(on) = a.audio {
                b["generate_audio"] = json!(on);
            }
            if let Some(seed) = a.seed {
                b["seed"] = json!(seed);
            }
            b
        }
    }
}

pub(super) async fn send(client: &reqwest::Client, at: &Access, ask: &Ask) -> Sent {
    let (host, api) = (&at.host, at.host.api);
    let mut r = client.post(match api {
        Api::DashScope => format!("{}/api/v1/services/aigc/video-generation/video-synthesis", host.base),
        Api::Gemini => format!("{}/interactions", host.base),
        _ => format!("{}/videos", host.base),
    });
    if api == Api::DashScope {
        r = r.header("X-DashScope-Async", "enable");
    }
    match host.sign(r, &at.key).timeout(ASK).json(&body(api, ask)).send().await {
        // Never reached: nothing was ordered.
        Err(e) if e.is_connect() => Sent::No(format!("the provider could not be reached: {}", e.without_url())),
        Err(e) => Sent::Unsure(e.without_url().to_string()),
        Ok(r) => {
            let code = r.status();
            let v: Value = r.json().await.unwrap_or(Value::Null);
            let id = if api == Api::DashScope { &v["output"]["task_id"] } else { &v["id"] };
            if let Some(id) = id.as_str().filter(|id| code.is_success() && plain(id)) {
                return Sent::Task(id.to_string());
            }
            let why = reason(&v);
            let text = why.as_ref().map_or_else(|| format!("HTTP {}", code.as_u16()), |w| format!("{} {w}", code.as_u16()));
            // OpenRouter: after a 5xx the job may have started, and be billed.
            let sure = code.is_client_error() || code.is_redirection() || why.is_some() && api != Api::OpenRouter;
            if sure { Sent::No(text) } else { Sent::Unsure(text) }
        }
    }
}

/// An id that can stand in an address as it is.
fn plain(id: &str) -> bool {
    !id.is_empty() && id.len() <= 1024 && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.~:".contains(c)) && !id.contains("..")
}

pub(super) async fn look(client: &reqwest::Client, at: &Access, task: &str) -> anyhow::Result<Seen> {
    let (host, api) = (&at.host, at.host.api);
    let mut r = client.get(match api {
        Api::DashScope => format!("{}/api/v1/tasks/{task}", host.base),
        Api::Gemini => format!("{}/interactions/{task}", host.base),
        _ => format!("{}/videos/{task}", host.base),
    });
    // A finished video is in Gemini's answer: as long as it keeps coming.
    if api != Api::Gemini {
        r = r.timeout(LOOK);
    }
    let r = host.sign(r, &at.key).send().await.map_err(reqwest::Error::without_url)?;
    let code = r.status();
    let v: Value = match r.json().await {
        Ok(v) => v,
        // Cut off on the way: look again.
        Err(e) if code.is_success() => return Err(e.without_url().into()),
        Err(_) => Value::Null,
    };
    if api != Api::DashScope {
        if code.as_u16() == 404 {
            return Ok(Seen::Unknown);
        }
        if !code.is_success() {
            bail!("{} {}", code.as_u16(), reason(&v).unwrap_or_default());
        }
    }
    let nothing = || "the provider gave no reason".to_string();
    Ok(match api {
        Api::DashScope => {
            let out = &v["output"];
            match out["task_status"].as_str() {
                Some("PENDING") => Seen::Queued,
                Some("RUNNING") => Seen::Running { progress: None },
                Some("SUCCEEDED") => Seen::Done { film: Film::At(out["video_url"].as_str().context("the provider sent no video")?.to_string()), took_ms: took(out), cost: None },
                Some("FAILED") => Seen::Failed(reason(out).or_else(|| reason(&v)).unwrap_or_else(nothing)),
                Some("CANCELED") => Seen::Canceled,
                Some(_) => Seen::Unknown,
                None => bail!("{} {}", code.as_u16(), reason(&v).unwrap_or_default()),
            }
        }
        Api::Gemini => match v["status"].as_str() {
            Some("in_progress") => Seen::Running { progress: None },
            Some("cancelled") => Seen::Canceled,
            Some("completed") => match made(&v, "video").find_map(film) {
                Some(film) => Seen::Done { film: film?, took_ms: None, cost: None },
                None => Seen::Failed(why(&v).unwrap_or_else(|| "the provider sent no video".into())),
            },
            Some(other) => Seen::Failed(why(&v).or_else(|| reason(&v)).unwrap_or_else(|| other.to_string())),
            None => bail!("{} no status", code.as_u16()),
        },
        _ => match v["status"].as_str() {
            Some("pending") => Seen::Queued,
            Some("in_progress") => Seen::Running { progress: v["progress"].as_f64().map(|n| n.clamp(0.0, 100.0) as u8) },
            Some("completed") => Seen::Done { film: Film::At(format!("{}/videos/{task}/content?index=0", host.base)), took_ms: None, cost: v["usage"]["cost"].as_f64() },
            Some("failed") => Seen::Failed(reason(&v).filter(|_| !v["error"].is_null()).unwrap_or_else(nothing)),
            Some("cancelled") => Seen::Canceled,
            Some(_) => Seen::Unknown,
            None => bail!("{} no status", code.as_u16()),
        },
    })
}

fn film(c: &Value) -> Option<anyhow::Result<Film>> {
    match (c["data"].as_str().filter(|d| !d.is_empty()), c["uri"].as_str()) {
        (Some(d), _) => Some(base64::engine::general_purpose::STANDARD.decode(d).map(Film::Is).context("the video could not be read")),
        (None, Some(u)) => Some(Ok(Film::At(u.to_string()))),
        _ => None,
    }
}

pub(super) async fn cancel(client: &reqwest::Client, at: &Access, task: &str) -> anyhow::Result<()> {
    let r = client.post(match at.host.api {
        Api::Gemini => format!("{}/interactions/{task}/cancel", at.host.base),
        _ => format!("{}/api/v1/tasks/{task}/cancel", at.host.base),
    });
    let r = at.host.sign(r, &at.key).timeout(LOOK).send().await.map_err(reqwest::Error::without_url)?;
    let code = r.status();
    if code.is_success() {
        return Ok(());
    }
    let why = reason(&r.json().await.unwrap_or(Value::Null)).unwrap_or_default();
    if why.contains("UnsupportedOperation") {
        bail!("already_running");
    }
    bail!("{} {why}", code.as_u16());
}

/// How long DashScope worked, by its own clock.
fn took(out: &Value) -> Option<u64> {
    let at = |k: &str| chrono::NaiveDateTime::parse_from_str(out[k].as_str()?, "%Y-%m-%d %H:%M:%S%.f").ok();
    u64::try_from((at("end_time")? - at("submit_time")?).num_milliseconds()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_and_ids() {
        let v = json!({ "submit_time": "2026-08-06 10:01:35.452", "end_time": "2026-08-06 10:13:33.838" });
        assert_eq!(took(&v), Some(718_386));
        assert_eq!(took(&json!({})), None);
        assert!(plain("v1_ChdqZ3-x.~:9") && !plain("../x") && !plain("a/b") && !plain("a?b") && !plain(""));
    }

    #[test]
    fn what_is_sent() {
        let mut a = Ask { model: "m".into(), prompt: "p".into(), tier: "4K".into(), ratio: "auto".into(), seconds: 8, audio: None, frames: vec![], seed: None };
        assert_eq!(body(Api::Gemini, &a), json!({ "model": "m", "input": [{ "type": "text", "text": "p" }], "response_format": { "type": "video", "resolution": "4k", "duration": "8s" }, "background": true }));
        assert_eq!(body(Api::OpenRouter, &a), json!({ "model": "m", "prompt": "p", "duration": 8, "resolution": "4K" }));
        assert_eq!(body(Api::DashScope, &a)["parameters"], json!({ "resolution": "4K", "ratio": "adaptive", "duration": 8 }));
        a.ratio = "9:16".into();
        a.frames = vec!["data:image/png;base64,AA==".into(), "data:image/jpeg;base64,BB==".into()];
        (a.audio, a.seed) = (Some(false), Some(3));
        let g = body(Api::Gemini, &a);
        assert_eq!(g["input"][1], json!({ "type": "image", "mime_type": "image/jpeg", "data": "BB==" }));
        assert_eq!((&g["generation_config"]["video_config"]["task"], &g["response_format"]["aspect_ratio"]), (&json!("image_to_video"), &json!("9:16")));
        let o = body(Api::OpenRouter, &a);
        assert_eq!((&o["aspect_ratio"], &o["generate_audio"], &o["seed"]), (&json!("9:16"), &json!(false), &json!(3)));
        assert_eq!(o["frame_images"][1], json!({ "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,BB==" }, "frame_type": "last_frame" }));
        assert_eq!(body(Api::DashScope, &a)["input"]["media"][0]["type"], "first_frame");
    }
}

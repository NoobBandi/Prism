//! OpenRouter's lists of picture and video models, which say what each takes.
//! They need no key. Kept in memory and in `$PRISM_HOME/cache` for a day; an old
//! copy is better than none when they can't be fetched.
//!
//! A parameter a model doesn't list is one it doesn't take.
//! https://openrouter.ai/docs/guides/overview/multimodal/image-generation.md
//! https://openrouter.ai/docs/api_reference/videos.md (checked 2026-12-22)

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use anyhow::Context;
use serde_json::Value;

use super::caps::{self, Caps, Refs, Tier, MOST};
use super::host::{Api, Host};
use super::video;

/// A model of a list: its id, its name and what it takes.
pub struct Entry<C> {
    pub id: String,
    pub name: String,
    /// Whose it is.
    pub maker: String,
    pub caps: C,
}

const FRESH: Duration = Duration::from_secs(24 * 3600);
/// After a failure (or an old copy), not again for this long.
const AGAIN: Duration = Duration::from_secs(300);

pub async fn pictures(host: &Host) -> Arc<Vec<Entry<Caps>>> {
    static KEPT: OnceLock<Kept<Caps>> = OnceLock::new();
    list(KEPT.get_or_init(Default::default), host, "images", picture).await
}

pub async fn videos(host: &Host) -> Arc<Vec<Entry<video::Caps>>> {
    static KEPT: OnceLock<Kept<video::Caps>> = OnceLock::new();
    list(KEPT.get_or_init(Default::default), host, "videos", film).await
}

type Kept<C> = Mutex<HashMap<String, (Instant, Arc<Vec<Entry<C>>>)>>;

async fn list<C>(kept: &Kept<C>, host: &Host, what: &str, read: fn(&Value) -> Option<Entry<C>>) -> Arc<Vec<Entry<C>>> {
    let held = || kept.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((until, l)) = held().get(&host.base) {
        if Instant::now() < *until {
            return l.clone();
        }
    }
    let file = cached(host, what);
    let age = std::fs::metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok());
    let from_file = || -> Option<Value> { serde_json::from_slice(&std::fs::read(&file).ok()?).ok() };
    let parse = |v: Value| v["data"].as_array().map(|d| d.iter().filter_map(read).collect::<Vec<_>>()).filter(|l| !l.is_empty());
    let mut got = age.filter(|a| *a < FRESH).and_then(|a| Some((parse(from_file()?)?, FRESH - a)));
    if got.is_none() {
        match fetch(host, what).await {
            Ok(v) => {
                let text = v.to_string();
                got = parse(v).map(|l| (l, FRESH));
                if got.is_some() {
                    let tmp = file.with_extension("tmp");
                    let _ = std::fs::create_dir_all(file.parent().unwrap_or(&file)).and_then(|()| std::fs::write(&tmp, text)).and_then(|()| std::fs::rename(&tmp, &file));
                }
            }
            Err(e) => tracing::warn!("OpenRouter's list of {what}: {e:#}"),
        }
    }
    let (l, good) = got.or_else(|| Some((parse(from_file()?)?, AGAIN))).unwrap_or_else(|| (vec![], AGAIN));
    let l = Arc::new(l);
    held().insert(host.base.clone(), (Instant::now() + good, l.clone()));
    l
}

fn cached(host: &Host, what: &str) -> PathBuf {
    let hash = ring::digest::digest(&ring::digest::SHA256, host.base.as_bytes());
    let short: String = hash.as_ref()[..4].iter().map(|b| format!("{b:02x}")).collect();
    prism_config::prism_home().join("cache").join(format!("openrouter-{what}-{short}.json"))
}

async fn fetch(host: &Host, what: &str) -> anyhow::Result<Value> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
    client.get(format!("{}/{what}/models", host.base)).send().await?.error_for_status()?.json().await.context("not JSON")
}

/// "Google: Nano Banana 3" → "Google", "Nano Banana 3".
fn named(m: &Value, id: &str) -> (String, String) {
    let n = m["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(id);
    let (maker, name) = n.split_once(": ").unwrap_or(("", n));
    (maker.into(), name.into())
}

fn words(v: &Value) -> Vec<&str> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

/// Resolutions, the small ones first: "480p", "720p", "2K".
fn by_size(v: &Value) -> Vec<&str> {
    let mut l = words(v);
    let lines = |t: &str| {
        let t = t.to_ascii_lowercase();
        let n = t.trim_end_matches(['k', 'p']).parse::<f64>().unwrap_or(f64::MAX);
        if t.ends_with('k') { n * 1000.0 } else { n }
    };
    l.sort_by(|a, b| lines(a).total_cmp(&lines(b)));
    l
}

fn picture(m: &Value) -> Option<Entry<Caps>> {
    let id = m["id"].as_str()?;
    let p = &m["supported_parameters"];
    let formats = words(&p["output_format"]["values"]);
    // Drawings made of lines: the page and its tools are for pictures.
    if !formats.is_empty() && formats.iter().all(|f| *f == "svg") {
        return None;
    }
    let (maker, name) = named(m, id);
    let has = |k: &str| !p[k].is_null();
    let most = |k: &str| p[k]["max"].as_u64().map_or(0, |n| n.min(64) as u32);
    let count = if has("n") { most("n").clamp(1, MOST) } else { 1 };
    let refs = Refs { min: p["input_references"]["min"].as_u64().unwrap_or(0) as u32, max: most("input_references"), mb: 14 };
    let quality = words(&p["quality"]["values"]).into_iter().map(str::to_string).collect::<Vec<_>>();
    // GPT Image ignores `resolution`; documented for these is a size in pixels.
    if let Some(known) = id.strip_prefix("openai/").and_then(|n| caps::listed(Api::OpenAi, n)) {
        return Some(Entry { id: id.into(), name, maker, caps: Caps { count, refs, quality, usd_tokens: None, ..known } });
    }
    let asked = words(&p["aspect_ratio"]["values"]);
    let listed = asked.contains(&"auto");
    let caps = Caps {
        known: true,
        named: true,
        says_auto: listed,
        tiers: by_size(&p["resolution"]["values"]).into_iter().map(|t| Tier { id: t.into(), ..Default::default() }).collect(),
        // Left out, Google's models choose the shape as well, and one that
        // takes no shape has nothing to choose.
        auto: (listed || asked.is_empty() || id.starts_with("google/")).then(|| "model".into()),
        ratios: caps::shapes(asked),
        count,
        refs,
        seed: has("seed"),
        quality,
        ..Default::default()
    };
    Some(Entry { id: id.into(), name, maker, caps: caps })
}

fn film(m: &Value) -> Option<Entry<video::Caps>> {
    let id = m["id"].as_str()?;
    // Only what makes a video of words; not editing, upscaling, talking heads.
    if words(&m["required_input_modalities"]).iter().any(|x| *x != "text") {
        return None;
    }
    // (-1: a length of its own choosing.)
    let mut seconds: Vec<u32> = m["supported_durations"].as_array()?.iter().filter_map(Value::as_u64).filter_map(|n| u32::try_from(n).ok()).filter(|n| *n > 0).collect();
    seconds.sort_unstable();
    seconds.dedup();
    let (min, max) = (*seconds.first()?, *seconds.last()?);
    let start = *seconds.iter().min_by_key(|n| n.abs_diff(5))?;
    let toggle = m["output_modalities"].as_array().into_iter().flatten().any(|o| !o["supported_parameters"]["generate_audio"].is_null());
    let sound = m["generate_audio"] == true;
    let tiers: Vec<video::Tier> = by_size(&m["supported_resolutions"]).into_iter().map(|t| video::Tier { id: t.into(), usd: second(&m["pricing_skus"], t, sound || toggle), usd_silent: if toggle { second(&m["pricing_skus"], t, false) } else { None } }).collect();
    let tier = tiers.iter().find(|t| t.id == "720p").or(tiers.first())?.id.clone();
    let frames = words(&m["supported_frame_images"]);
    let (maker, name) = named(m, id);
    let caps = video::Caps {
        name: name.clone(),
        tiers,
        tier,
        ratios: caps::shapes(words(&m["supported_aspect_ratios"])),
        seconds: video::Seconds { min, max, start, only: if seconds.len() as u32 == max - min + 1 { vec![] } else { seconds }, between: None },
        frames: if !frames.contains(&"first_frame") { 0 } else { frames.len() as u32 },
        audio: toggle,
        loud: sound && !toggle,
        seed: m["seed"] == true,
        ..Default::default()
    };
    Some(Entry { id: id.into(), name, maker, caps })
}

/// What a second costs, where the list says so in a way that is clear.
fn second(skus: &Value, tier: &str, sound: bool) -> Option<f64> {
    let t = tier.to_ascii_lowercase();
    let usd = |k: &str| skus[k].as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| skus[k].as_f64()).filter(|n| *n > 0.0);
    let with = if sound { "with" } else { "without" };
    // The price of a tier; the one for all of them stands in only where no tier has its own dearer one.
    [format!("duration_seconds_{with}_audio"), "duration_seconds".into()]
        .iter()
        .find_map(|k| usd(&format!("{k}_{t}")).or_else(|| usd(k)))
        .or_else(|| usd(&format!("video_output_seconds_{t}")))
        .or_else(|| ["cents_per_video_output_second", "cents_per_second_output"].iter().find_map(|k| usd(&format!("{k}_{t}")).or_else(|| usd(k))).map(|c| c / 100.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_the_list_says() {
        let e = picture(&json!({ "id": "bytedance-seed/seedream-5-5", "name": "ByteDance Seed: Seedream 5.5", "supported_parameters": {
            "resolution": { "type": "enum", "values": ["2K", "512", "1K", "1.5K"] }, "aspect_ratio": { "type": "enum", "values": ["1:1", "9:19.5", "16:9", "3:1", "8:1", "auto"] },
            "n": { "type": "range", "min": 1, "max": 10 }, "input_references": { "type": "range", "min": 0, "max": 10 }, "seed": { "type": "boolean" } } })).unwrap();
        assert_eq!((e.maker.as_str(), e.name.as_str(), e.caps.count, e.caps.refs.max, e.caps.seed, e.caps.negative), ("ByteDance Seed", "Seedream 5.5", 6, 10, true, 0));
        assert_eq!(e.caps.ratios, ["1:1", "16:9", "3:1"]);
        assert_eq!(e.caps.tiers.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["512", "1K", "1.5K", "2K"]);
        assert_eq!(by_size(&json!(["720p", "4K", "360p", "1080p"])), ["360p", "720p", "1080p", "4K"]);
        assert_eq!(e.caps.size("1.5K", "auto", false).unwrap().as_deref(), Some("1.5K"));
        // Not listed: not taken. Without shapes there is nothing to choose.
        let e = picture(&json!({ "id": "recraft/remove-background", "name": "x", "supported_parameters": { "n": { "min": 1, "max": 1 }, "input_references": { "min": 1, "max": 1 } } })).unwrap();
        assert!(e.caps.ratios.is_empty() && e.caps.tiers.is_empty() && e.caps.refs.min == 1 && !e.caps.seed && e.caps.quality.is_empty());
        assert_eq!(e.caps.size("", "auto", true).unwrap(), None);
        assert!(picture(&json!({ "id": "a/b", "supported_parameters": { "aspect_ratio": { "values": ["1:1"] } } })).unwrap().caps.auto.is_none());
        assert!(picture(&json!({ "id": "recraft/v-vector", "supported_parameters": { "output_format": { "values": ["svg"] } } })).is_none());
        // GPT Image: sizes in pixels, the rest as listed.
        let e = picture(&json!({ "id": "openai/gpt-image-2.6-flare", "name": "OpenAI: GPT Image 2.6 Flare", "supported_parameters": { "n": { "min": 1, "max": 10 }, "input_references": { "max": 16 }, "quality": { "values": ["auto", "low"] } } })).unwrap();
        assert!(!e.caps.named && e.caps.quality == ["auto", "low"]);
        assert_eq!(e.caps.size("2K", "1:1", false).unwrap().as_deref(), Some("2048*2048"));
    }

    #[test]
    fn films_and_their_prices() {
        let f = |v: Value| film(&v);
        let toggle = json!([{ "type": "video", "supported_parameters": { "generate_audio": { "type": "boolean" } } }]);
        let veo = f(json!({ "id": "google/veo-3.1", "name": "Google: Veo 3.1", "required_input_modalities": ["text"], "supported_durations": [8, 4, 6], "supported_resolutions": ["720p", "1080p", "4K"], "supported_aspect_ratios": ["16:9", "9:16"], "supported_frame_images": ["first_frame", "last_frame"], "generate_audio": true, "seed": true, "output_modalities": toggle,
            "pricing_skus": { "duration_seconds_with_audio": "0.40", "duration_seconds_with_audio_4k": "0.60", "duration_seconds_without_audio": "0.20", "duration_seconds_without_audio_4k": "0.40" } })).unwrap().caps;
        assert_eq!((veo.seconds.only.clone(), veo.seconds.start, veo.frames, veo.audio, veo.tier.as_str()), (vec![4, 6, 8], 4, 2, true, "720p"));
        assert_eq!(veo.tiers.iter().map(|t| (t.usd, t.usd_silent)).collect::<Vec<_>>(), [(Some(0.4), Some(0.2)), (Some(0.4), Some(0.2)), (Some(0.6), Some(0.4))]);
        let wan = f(json!({ "id": "alibaba/wan-3.0", "supported_durations": [-1, 2, 3, 4, 5, 6], "supported_resolutions": ["480p"], "generate_audio": true, "output_modalities": [], "pricing_skus": { "duration_seconds_480p": "0.05" } })).unwrap().caps;
        assert_eq!((wan.seconds.only.len(), wan.seconds.min, wan.seconds.start, wan.frames, wan.audio, wan.loud, wan.tiers[0].usd), (0, 2, 5, 0, false, true, Some(0.05)));
        assert_eq!(second(&json!({ "cents_per_video_output_second_480p": "8" }), "480p", true), Some(0.08));
        // By the token, or by a quality it doesn't say: no price made up.
        assert_eq!(second(&json!({ "video_tokens": "0.0000117" }), "720p", true), None);
        assert_eq!(second(&json!({ "cents_per_second_output_low_720p": "10", "cents_per_second_output_high_720p": "12" }), "720p", true), None);
        // Editing, talking heads, no lengths: not offered.
        assert!(f(json!({ "id": "a/b", "required_input_modalities": ["video"], "supported_durations": [5], "supported_resolutions": ["720p"] })).is_none());
        assert!(f(json!({ "id": "a/b", "supported_durations": null, "supported_resolutions": ["720p"] })).is_none());
    }
}

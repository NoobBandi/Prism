//! Pictures and videos of OpenRouter, OpenAI and Gemini, against stand-ins on
//! 127.0.0.1 that answer in the shapes their documentation shows.

use std::io::Cursor;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use image::{DynamicImage, ImageFormat, Rgb, RgbImage, RgbaImage};
use prism_config::{ProviderConfig, ProviderKind};
use prism_engine::images::host::{self, Api, Host};
use prism_engine::images::video::{self, Access, Request, Videos};
use prism_engine::images::{self, files, GenerateRequest, Generation, Size};
use prism_protocol::ModelInfo;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct Asked {
    /// "POST /v1/images"
    line: String,
    head: String,
    body: Value,
}

type Log = Arc<Mutex<Vec<Asked>>>;
/// Status, an extra header line, body.
type Answer = (u16, String, Vec<u8>);

/// A server that answers with `f(base, what was asked, how often this line was asked before)`.
async fn serve(f: impl Fn(&str, &Asked, usize) -> Answer + Send + Sync + 'static) -> (String, Log) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let log = Log::default();
    let (b, lg, f) = (base.clone(), log.clone(), Arc::new(f));
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let (base, log, f) = (b.clone(), lg.clone(), f.clone());
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let (at, len) = loop {
                    let mut b = [0u8; 65536];
                    let n = s.read(&mut b).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&b[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let h = String::from_utf8_lossy(&buf[..i]).to_ascii_lowercase();
                        break (i + 4, h.lines().find_map(|l| l.strip_prefix("content-length: ")?.trim().parse::<usize>().ok()).unwrap_or(0));
                    }
                };
                while buf.len() < at + len {
                    let mut b = vec![0u8; 1 << 20];
                    let n = s.read(&mut b).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&b[..n]);
                }
                let head = String::from_utf8_lossy(&buf[..at]).to_string();
                let line = head.lines().next().unwrap().trim_end_matches(" HTTP/1.1").to_string();
                let asked = Asked { line, head: head.to_ascii_lowercase(), body: serde_json::from_slice(&buf[at..]).unwrap_or(Value::Null) };
                let (code, extra, body) = {
                    let mut l = log.lock().unwrap();
                    let before = l.iter().filter(|a| a.line == asked.line).count();
                    let r = f(&base, &asked, before);
                    l.push(asked);
                    r
                };
                if code == 0 {
                    return;
                }
                let _ = s.write_all(format!("HTTP/1.1 {code} X\r\n{extra}content-length: {}\r\nconnection: close\r\n\r\n", body.len()).as_bytes()).await;
                let _ = s.write_all(&body).await;
            });
        }
    });
    (base, log)
}

fn ok(v: Value) -> Answer {
    (200, String::new(), v.to_string().into_bytes())
}
fn no(code: u16, v: Value) -> Answer {
    (code, String::new(), v.to_string().into_bytes())
}
fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}
fn png(w: u32, h: u32) -> Vec<u8> {
    let mut out = Cursor::new(vec![]);
    DynamicImage::ImageRgb8(RgbImage::from_pixel(w, h, Rgb([9, 90, 200]))).write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}
fn part(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    [&(body.len() as u32 + 8).to_be_bytes()[..], kind, body].concat()
}
fn clip() -> Vec<u8> {
    let mut tkhd = vec![0u8; 84];
    tkhd[76..78].copy_from_slice(&1280u16.to_be_bytes());
    tkhd[80..82].copy_from_slice(&720u16.to_be_bytes());
    [part(b"ftyp", b"isom0000"), part(b"mdat", &[7; 5000]), part(b"moov", &part(b"trak", &part(b"tkhd", &tkhd)))].concat()
}

/// The word of a prompt that tells the stand-in what to do.
fn word(a: &Asked) -> String {
    let p = a.body["prompt"].as_str().or_else(|| a.body["input"].as_array()?.last()?["text"].as_str()).unwrap_or("");
    p.split(' ').next().unwrap_or("").to_string()
}

fn openrouter(base: &str, a: &Asked, before: usize) -> Answer {
    let id = a.line.rsplit("/videos/").next().unwrap().split(['/', '?']).next().unwrap();
    match a.line.as_str() {
        "GET /v1/images/models" => ok(json!({ "data": [
            { "id": "google/nano", "name": "Google: Nano", "supported_parameters": { "resolution": { "type": "enum", "values": ["1K", "2K"] }, "aspect_ratio": { "type": "enum", "values": ["1:1", "3:4"] }, "input_references": { "type": "range", "min": 0, "max": 14 } } },
            { "id": "openai/gpt-image-2.6-flare", "name": "OpenAI: Flare", "supported_parameters": { "n": { "type": "range", "min": 1, "max": 10 }, "quality": { "type": "enum", "values": ["auto", "high"] } } },
        ] })),
        "GET /v1/videos/models" => ok(json!({ "data": [{ "id": "google/veo", "name": "Google: Veo", "required_input_modalities": ["text"], "supported_durations": [4, 6, 8], "supported_resolutions": ["720p"], "supported_aspect_ratios": ["16:9"], "supported_frame_images": ["first_frame"], "generate_audio": true, "seed": false, "output_modalities": [{ "type": "video", "supported_parameters": { "generate_audio": { "type": "boolean" } } }], "pricing_skus": { "duration_seconds": "0.1" } }] })),
        "POST /v1/images" => match word(a).as_str() {
            "refuse" => no(403, json!({ "error": { "code": 403, "message": "Request was refused", "metadata": { "error_type": "refusal" } } })),
            "poor" => no(402, json!({ "error": { "code": 402, "message": "Insufficient credits" } })),
            _ => ok(json!({ "created": 1, "data": (0..a.body["n"].as_u64().unwrap_or(1)).map(|_| json!({ "b64_json": b64(&png(96, 128)), "media_type": "image/png" })).collect::<Vec<_>>(), "usage": { "cost": 0.0421 } })),
        },
        "POST /v1/videos" => match word(a).as_str() {
            "server" => no(500, json!({ "error": { "code": 500, "message": "Internal" } })),
            "refuse" => no(403, json!({ "error": { "code": 403, "message": "no", "metadata": { "error_type": "content_policy_violation" } } })),
            w => ok(json!({ "id": w, "polling_url": format!("{base}/v1/videos/{w}"), "status": "pending" })),
        },
        l if l.ends_with("/content?index=0") => match id {
            "gone" => no(410, json!({ "error": { "code": 410, "message": "expired" } })),
            // Not ready, then elsewhere: the key must not go there.
            _ if before == 0 => no(409, json!({ "error": { "code": 409, "message": "not ready" } })),
            _ => (302, format!("location: {}/file/clip\r\n", base.replace("127.0.0.1", "localhost")), vec![]),
        },
        "GET /file/clip" => {
            assert!(!a.head.contains("authorization"), "{}", a.head);
            (200, String::new(), clip())
        }
        _ => match (id, before) {
            ("fine", 0) => ok(json!({ "id": id, "status": "pending" })),
            ("fine", 1) => ok(json!({ "id": id, "status": "in_progress", "progress": 42 })),
            ("bad", _) => ok(json!({ "id": id, "status": "failed", "error": "Generated video rejected by content moderation." })),
            ("lost", _) => no(404, json!({ "error": { "code": 404, "message": "no such job" } })),
            _ => ok(json!({ "id": id, "status": "completed", "unsigned_urls": [format!("{base}/x")], "usage": { "cost": 0.8 } })),
        },
    }
}

fn openai(_: &str, a: &Asked, _: usize) -> Answer {
    match word(a).as_str() {
        "refuse" => no(400, json!({ "error": { "message": "rejected by the safety system", "type": "image_generation_user_error", "param": null, "code": "moderation_blocked" } })),
        _ => ok(json!({ "created": 1, "output_format": "png", "data": (0..a.body["n"].as_u64().unwrap()).map(|_| json!({ "b64_json": b64(&png(64, 64)) })).collect::<Vec<_>>(), "usage": { "input_tokens": 1010, "input_tokens_details": { "text_tokens": 10, "image_tokens": 1000 }, "output_tokens": 2000 } })),
    }
}

fn gemini(base: &str, a: &Asked, before: usize) -> Answer {
    assert!(a.head.contains("x-goog-api-key: k") && !a.head.contains("authorization"), "{}", a.head);
    let film = |c: Value| json!({ "id": "x", "status": "completed", "steps": [{ "type": "thought", "content": [{ "type": "video", "data": "AAAA" }] }, { "type": "model_output", "content": [c] }] });
    match a.line.as_str() {
        "GET /v1beta/models?pageSize=1000" => ok(json!({ "models": [
            { "name": "models/gemini-9-flash", "supportedGenerationMethods": ["generateContent"] },
            { "name": "models/gemini-omni-1.2-flash", "supportedGenerationMethods": ["createInteraction"] },
            { "name": "models/gemini-nano-banana-3", "supportedGenerationMethods": ["createInteraction"] },
            { "name": "models/embedding-9", "supportedGenerationMethods": ["embedContent"] },
        ] })),
        "POST /v1beta/interactions" if a.body["background"] == true => match word(a).as_str() {
            "busy" => no(503, json!({ "error": { "code": 503, "message": "overloaded", "status": "UNAVAILABLE" } })),
            w => ok(json!({ "id": w, "status": "in_progress" })),
        },
        "POST /v1beta/interactions" => match word(a).as_str() {
            "refuse" => ok(json!({ "id": "x", "status": "failed", "errors": [{ "code": "image_safety", "message": "blocked" }], "steps": [] })),
            "empty" => ok(json!({ "id": "x", "status": "completed", "steps": [{ "type": "model_output", "content": [{ "type": "text", "text": "I can't" }] }] })),
            _ => ok(json!({ "id": "x", "status": "completed", "steps": [
                { "type": "thought", "content": [{ "type": "image", "mime_type": "image/png", "data": b64(&png(8, 8)) }] },
                { "type": "model_output", "content": [{ "type": "text", "text": "Here" }, { "type": "image", "mime_type": "image/png", "data": b64(&png(48, 64)) }] },
            ] })),
        },
        "POST /v1beta/interactions/slow/cancel" => ok(json!({ "id": "slow", "status": "cancelled" })),
        "GET /v1beta/files/f:download?alt=media" => (200, String::new(), clip()),
        l => match (l.rsplit('/').next().unwrap(), before) {
            ("inline", n) if n > 0 => ok(film(json!({ "type": "video", "mime_type": "video/mp4", "data": b64(&clip()) }))),
            ("uri", _) => ok(film(json!({ "type": "video", "uri": format!("{base}/v1beta/files/f:download?alt=media") }))),
            ("blocked", _) => ok(json!({ "id": "x", "status": "failed", "errors": [{ "code": "prohibited_content", "message": "no" }] })),
            _ => ok(json!({ "id": "x", "status": "in_progress" })),
        },
    }
}

fn req<'a>(p: &'a ProviderConfig, model: &'a str, prompt: &'a str, size: Size<'a>, refs: &'a [String]) -> GenerateRequest<'a> {
    GenerateRequest { session_id: None, provider_id: "p", provider: p, api_key: Some("k".into()), model, prompt, size, n: 2, references: refs, seed: Some(7), negative: Some("blurry"), quality: Some("high"), trusted_references: false, icon: None }
}

fn film(model: &str, prompt: &str, tier: &str, seconds: u32, frames: &[String]) -> Request {
    Request { session_id: None, provider: "p".into(), model: model.into(), prompt: prompt.into(), tier: tier.into(), ratio: "auto".into(), seconds, audio: false, frames: frames.to_vec(), seed: Some(5) }
}

type Told = Arc<Mutex<Vec<Generation>>>;

fn videos(host: &Host) -> (Arc<Videos>, Told) {
    let (host, told) = (host.clone(), Told::default());
    let t = told.clone();
    (Videos::new(Arc::new(move |_| Ok(Access { host: host.clone(), key: "k".into() })), Arc::new(move |_, g| t.lock().unwrap().push(g.clone())), Duration::from_millis(40)), told)
}

async fn ends(told: &Told, id: &str) -> Generation {
    for _ in 0..200 {
        if let Some(g) = told.lock().unwrap().iter().rev().find(|g| g.id == id && !video::active(&g.status)) {
            return g.clone();
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    panic!("no end: {:?}", told.lock().unwrap().last());
}

/// One test: they share `$PRISM_HOME`, which belongs to the process.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clouds_end_to_end() {
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("PRISM_HOME", home.path());
    std::env::set_var("PRISM_OFFLINE_CATALOG", "1");
    // Never the real keychain: it may ask the person at the screen.
    std::env::set_var("PRISM_NO_KEYRING", "1");
    let mut clear = Cursor::new(vec![]);
    DynamicImage::ImageRgba8(RgbaImage::from_pixel(300, 300, image::Rgba([255, 0, 0, 0]))).write_to(&mut clear, ImageFormat::Png).unwrap();
    let refs = vec![files::add_reference(&clear.into_inner()).unwrap().0.to_string_lossy().into_owned(), files::add_reference(&png(300, 400)).unwrap().0.to_string_lossy().into_owned()];
    let of = |tier, ratio| Size::Of { tier, ratio };
    let last = |log: &Log| log.lock().unwrap().iter().rev().find(|a| a.line.starts_with("POST")).map(|a| (a.line.clone(), a.body.clone())).unwrap();
    let provider = |cap: &str, base: &str| ProviderConfig { base_url: base.into(), image_generation: Some(cap.into()), ..Default::default() };
    let err = |g: &Generation| g.error.clone().unwrap_or_default();

    // ── OpenRouter: the list says what may be sent, and only that is ──
    let (url, log) = serve(openrouter).await;
    let p = provider("openrouter", &format!("{url}/v1"));
    let h = host::of(&p).unwrap();
    let found = images::models(&h, &[]).await;
    assert_eq!(found.iter().map(|m| (m.id.as_str(), m.name.as_deref().unwrap(), m.caps.count)).collect::<Vec<_>>(), [("google/nano", "Nano", 1), ("openai/gpt-image-2.6-flare", "Flare", 6)]);
    let g = images::generate(req(&p, "google/nano", "a cat", of("2K", "3:4"), &refs[..1])).await.unwrap().1;
    assert_eq!((g.status.as_str(), g.images.len(), g.cost, g.size.as_str(), g.n, g.seed, g.quality.clone()), ("done", 1, Some(0.0421), "2K", 1, None, None), "{:?}", g.error);
    let (_, b) = last(&log);
    assert_eq!((&b["resolution"], &b["aspect_ratio"], &b["n"], &b["seed"], &b["quality"], &b["negative_prompt"]), (&json!("2K"), &json!("3:4"), &Value::Null, &Value::Null, &Value::Null, &Value::Null));
    // Transparent pictures stay so here.
    assert!(b["input_references"][0]["image_url"]["url"].as_str().unwrap().starts_with("data:image/png;base64,"));
    images::generate(req(&p, "google/nano", "a cat", of("1K", "auto"), &[])).await.unwrap();
    assert!(last(&log).1.get("aspect_ratio").is_none());
    let g = images::generate(req(&p, "openai/gpt-image-2.6-flare", "a cat", of("2K", "1:1"), &[])).await.unwrap().1;
    assert_eq!((g.images.len(), g.quality.as_deref()), (2, Some("high")));
    assert_eq!(last(&log).1, json!({ "model": "openai/gpt-image-2.6-flare", "prompt": "a cat", "n": 2, "size": "2048x2048", "quality": "high" }));
    for (w, says) in [("refuse", "403 refusal"), ("poor", "402 Insufficient credits")] {
        let g = images::generate(req(&p, "google/nano", w, of("1K", "1:1"), &[])).await.unwrap().1;
        assert!(g.status == "error" && err(&g).starts_with(says), "{:?}", g.error);
    }
    // A group's member knows sizes only.
    images::generate(req(&p, "google/nano", "x", Size::Exact("960*1280"), &[])).await.unwrap();
    assert_eq!(last(&log).1["aspect_ratio"], "3:4");
    assert_eq!(log.lock().unwrap().iter().filter(|a| a.line == "GET /v1/images/models").count(), 1, "the list is kept");
    assert!(std::fs::read_dir(home.path().join("cache")).unwrap().count() >= 1);

    // ── Its videos ──
    let (v, told) = videos(&h);
    let caps = &images::video_models(&h, &[]).await[0].caps;
    assert_eq!((caps.seconds.only.clone(), caps.audio, caps.seed, caps.tiers[0].usd), (vec![4, 6, 8], true, false, Some(0.1)));
    let sent = log.lock().unwrap().len();
    for (r, what) in [(film("google/veo", "x", "720p", 5, &[]), "seconds"), (film("google/veo", "x", "1080p", 4, &[]), "resolution"), (film("google/veo", "x", "720p", 4, &refs), "at most 1"), (film("a/b", "x", "720p", 4, &[]), "not a video model")] {
        assert!(v.start(r).await.unwrap_err().to_string().contains(what), "{what}");
    }
    assert_eq!(log.lock().unwrap().len(), sent);
    let fine = v.start(film("google/veo", "fine", "720p", 6, &refs[1..])).await.unwrap().1;
    let (_, b) = last_after(&log, "POST /v1/videos").await;
    assert_eq!((&b["duration"], &b["generate_audio"], &b["seed"], &b["aspect_ratio"], &b["frame_images"][0]["frame_type"]), (&json!(6), &json!(false), &Value::Null, &Value::Null, &json!("first_frame")));
    let g = ends(&told, &fine.id).await;
    assert_eq!((g.status.as_str(), g.cost, g.dims.clone(), g.progress, g.can_cancel), ("done", Some(0.8), vec![[1280, 720]], None, false), "{:?}", g.error);
    assert!(Path::new(&g.images[0]).exists());
    assert!(told.lock().unwrap().iter().any(|x| x.id == fine.id && x.progress == Some(42) && x.status == "running"));
    // After a 5xx it may be under way: neither "failed" nor sent again.
    for (w, status, says) in [("server", "unsure", "500"), ("refuse", "error", "403 content_policy_violation"), ("bad", "error", "content moderation"), ("lost", "expired", ""), ("gone", "expired", "")] {
        let g = v.start(film("google/veo", w, "720p", 4, &[])).await.unwrap().1;
        let g = ends(&told, &g.id).await;
        assert!(g.status == status && err(&g).contains(says), "{w}: {} {:?}", g.status, g.error);
    }
    assert_eq!(log.lock().unwrap().iter().filter(|a| a.line == "POST /v1/videos").count(), 6);

    // ── OpenAI: pixels with an x, edits in another place, words in pictures' prices ──
    let (url, log) = serve(openai).await;
    let p = provider("openai", &url);
    let listed: Vec<ModelInfo> = ["gpt-9", "gpt-image-1", "gpt-image-1-mini", "gpt-image-2.6-flare", "gpt-image-2.6-flare-2026-09-08", "gpt-image-9-2030-01-01"].iter().map(|id| ModelInfo { id: id.to_string(), ..Default::default() }).collect();
    assert_eq!(images::models(&host::of(&p).unwrap(), &listed).await.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["gpt-image-2.6-flare", "gpt-image-9-2030-01-01"]);
    let g = images::generate(req(&p, "gpt-image-2.6-flare", "a cat", of("4K", "16:9"), &[])).await.unwrap().1;
    // (Its list price is not a stand-in's.)
    assert_eq!((g.status.as_str(), g.images.len(), g.cost, g.negative.clone()), ("done", 2, None, None), "{:?}", g.error);
    assert_eq!(last(&log), ("POST /v1/images/generations".into(), json!({ "model": "gpt-image-2.6-flare", "prompt": "a cat", "n": 2, "size": "3840x2160", "quality": "high" })));
    images::generate(req(&p, "gpt-image-2.6-flare", "a cat", of("1K", "auto"), &refs)).await.unwrap();
    let (line, b) = last(&log);
    assert_eq!((line.as_str(), &b["size"], b["images"].as_array().unwrap().len()), ("POST /v1/images/edits", &json!("auto"), 2));
    let g = images::generate(req(&p, "gpt-image-2.6-flare", "refuse", of("1K", "1:1"), &[])).await.unwrap().1;
    assert!(err(&g).starts_with("400 moderation_blocked"), "{:?}", g.error);

    // ── Gemini: its own key header, drafts left out, a refusal with 200 ──
    let (url, log) = serve(gemini).await;
    let p = ProviderConfig { kind: ProviderKind::Gemini, ..provider("gemini", &url) };
    let h = host::of(&p).unwrap();
    let mut cfg = prism_config::Config::default();
    cfg.providers.insert("g".into(), ProviderConfig { api_key: Some("k".into()), ..p.clone() });
    let listed = prism_engine::Engine::new(cfg).list_models("g").await.unwrap();
    assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["gemini-9-flash", "gemini-omni-1.2-flash", "gemini-nano-banana-3"]);
    assert_eq!(images::models(&h, &listed).await.iter().map(|m| m.id.clone()).collect::<Vec<_>>(), ["gemini-nano-banana-3"]);
    assert_eq!(images::video_models(&h, &listed).await.iter().map(|m| m.id.clone()).collect::<Vec<_>>(), ["gemini-omni-1.2-flash"]);
    let g = images::generate(req(&p, "gemini-nano-banana-3", "a cat", of("2K", "21:9"), &refs[..1])).await.unwrap().1;
    assert_eq!((g.status.as_str(), g.dims.clone()), ("done", vec![[48, 64]]), "{:?}", g.error);
    let (_, b) = last(&log);
    assert_eq!((&b["response_format"], &b["store"], &b["input"][0]["mime_type"]), (&json!({ "type": "image", "image_size": "2K", "aspect_ratio": "21:9" }), &json!(false), &json!("image/png")));
    for (w, says) in [("refuse", "image_safety"), ("empty", "the model returned no images")] {
        let g = images::generate(req(&p, "gemini-nano-banana-3", w, of("1K", "auto"), &[])).await.unwrap().1;
        assert!(g.status == "error" && err(&g).contains(says), "{:?}", g.error);
    }
    let (v, told) = videos(&h);
    let omni = "gemini-omni-1.2-flash";
    assert!(v.start(film(omni, "x", "720p", 12, &refs)).await.unwrap_err().to_string().contains("3 to 10"));
    for (w, status, says) in [("inline", "done", ""), ("uri", "done", ""), ("blocked", "error", "prohibited_content"), ("busy", "error", "UNAVAILABLE")] {
        let g = v.start(film(omni, w, "4K", 10, &refs)).await.unwrap().1;
        let g = ends(&told, &g.id).await;
        assert!(g.status == status && err(&g).contains(says), "{w}: {} {:?}", g.status, g.error);
    }
    // It can be called off while it runs, and says that part may be billed.
    let (s, g) = v.start(film(omni, "slow", "720p", 12, &[])).await.unwrap();
    for _ in 0..100 {
        if told.lock().unwrap().iter().any(|x| x.id == g.id && x.status == "running" && x.can_cancel) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let g = v.cancel(&s.id, &g.id).await.unwrap();
    assert_eq!((g.status.as_str(), g.error.as_deref(), g.can_cancel), ("canceled", Some("may_be_billed"), false));
    assert!(h.api == Api::Gemini && log.lock().unwrap().iter().any(|a| a.line.ends_with("/slow/cancel")));
}

async fn last_after(log: &Log, line: &str) -> (String, Value) {
    for _ in 0..100 {
        if let Some(a) = log.lock().unwrap().iter().rev().find(|a| a.line == line) {
            return (a.line.clone(), a.body.clone());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{line} never came");
}

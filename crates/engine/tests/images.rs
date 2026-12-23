//! Image generation against a stand-in for DashScope on 127.0.0.1.

use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use image::{DynamicImage, ImageFormat, Rgb, RgbImage, RgbaImage};
use prism_config::ProviderConfig;
use prism_engine::images::{self, files, GenerateRequest, Size};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn bytes_of(img: DynamicImage, f: ImageFormat) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, f).unwrap();
    out.into_inner()
}

/// Noise, so PNG can't make it small.
fn noise(w: u32, h: u32, seed: u32) -> Vec<u8> {
    let mut x = seed.wrapping_mul(2_654_435_761) | 1;
    bytes_of(
        DynamicImage::ImageRgb8(RgbImage::from_fn(w, h, |_, _| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            let b = x.to_le_bytes();
            Rgb([b[0], b[1], b[2]])
        })),
        ImageFormat::Png,
    )
}

struct Fake {
    url: String,
    asked: Arc<Mutex<Vec<Value>>>,
}

/// Answers a request after `prompt` milliseconds (a number at its end) with
/// `n` pictures; `/img/flaky…` fails twice first, `/img/gone…` always.
async fn fake() -> Fake {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let asked = Arc::new(Mutex::new(vec![]));
    let (base, log, flaky) = (url.clone(), asked.clone(), Arc::new(AtomicU32::new(0)));
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let (base, log, flaky) = (base.clone(), log.clone(), flaky.clone());
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let (head, len) = loop {
                    let mut b = [0u8; 65536];
                    let n = s.read(&mut b).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&b[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let h = String::from_utf8_lossy(&buf[..i]).to_ascii_lowercase();
                        let len = h.lines().find_map(|l| l.strip_prefix("content-length: ")?.trim().parse::<usize>().ok()).unwrap_or(0);
                        break (i + 4, len);
                    }
                };
                while buf.len() < head + len {
                    let mut b = vec![0u8; 1 << 20];
                    let n = s.read(&mut b).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&b[..n]);
                }
                let first = String::from_utf8_lossy(&buf[..head]).lines().next().unwrap_or("").to_string();
                let (code, kind, body) = if first.starts_with("POST /api/v1/services/aigc/multimodal-generation/generation") {
                    let v: Value = serde_json::from_slice(&buf[head..]).unwrap();
                    let text = v["input"]["messages"][0]["content"].as_array().unwrap().last().unwrap()["text"].as_str().unwrap().to_string();
                    let n = v["parameters"]["n"].as_u64().unwrap();
                    log.lock().unwrap().push(v);
                    if let Some(ms) = text.rsplit(' ').next().and_then(|x| x.parse().ok()) {
                        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                    }
                    let name = |i: u64| if text.starts_with("flaky") { "flaky" } else if text.starts_with("half") && i == 0 || text.starts_with("gone") { "gone" } else { "ok" };
                    let content: Vec<Value> = (0..n).map(|i| json!({"message": {"content": [{"image": format!("{base}/img/{}{i}", name(i))}]}})).collect();
                    (200, "application/json", json!({"output": {"choices": content}}).to_string().into_bytes())
                } else if first.contains("/img/gone") || first.contains("/img/flaky") && flaky.fetch_add(1, Ordering::SeqCst) < 2 {
                    (503, "text/plain", b"no".to_vec())
                } else {
                    (200, "image/png", bytes_of(DynamicImage::ImageRgb8(RgbImage::from_pixel(96, 128, Rgb([9, 90, 200]))), ImageFormat::Png))
                };
                let _ = s.write_all(format!("HTTP/1.1 {code} X\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len()).as_bytes()).await;
                let _ = s.write_all(&body).await;
            });
        }
    });
    Fake { url, asked }
}

fn provider(f: &Fake) -> ProviderConfig {
    ProviderConfig { base_url: format!("{}/compatible-mode/v1", f.url), image_generation: Some("dashscope".into()), ..Default::default() }
}

fn req<'a>(p: &'a ProviderConfig, model: &'a str, prompt: &'a str, refs: &'a [String]) -> GenerateRequest<'a> {
    GenerateRequest {
        session_id: None,
        provider_id: "p",
        provider: p,
        api_key: Some("k".into()),
        model,
        prompt,
        size: Size::Of { tier: "2K", ratio: "3:4" },
        n: 2,
        references: refs,
        seed: Some(7),
        negative: Some("blurry"),
        quality: Some("high"),
        trusted_references: false,
        icon: None,
    }
}

/// One test: they share `$PRISM_HOME`, which belongs to the process.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn images_end_to_end() {
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("PRISM_HOME", home.path());
    // The engine below must never ask the system for a key.
    std::env::set_var("PRISM_NO_KEYRING", "1");
    let f = fake().await;
    let p = provider(&f);
    let last = || f.asked.lock().unwrap().last().cloned().unwrap();

    // ── References: kept once, checked, sent in order; what the model takes, and only that ──
    let a = files::add_reference(&noise(300, 400, 1)).unwrap();
    assert_eq!((a.1, a.2), (300, 400));
    assert_eq!(files::add_reference(&noise(300, 400, 1)).unwrap().0, a.0);
    let clear = bytes_of(DynamicImage::ImageRgba8(RgbaImage::from_pixel(300, 300, image::Rgba([255, 0, 0, 0]))), ImageFormat::Png);
    let b = files::add_reference(&clear).unwrap();
    assert!(files::add_reference(&noise(100, 400, 1)).unwrap_err().to_string().starts_with("too_small"));
    assert!(files::add_reference(&noise(240, 2400, 1)).unwrap_err().to_string().starts_with("too_narrow"));
    assert!(files::add_reference(b"<svg/>").is_err());
    let refs = vec![a.0.to_string_lossy().into_owned(), b.0.to_string_lossy().into_owned()];
    let (s, g) = images::generate(req(&p, "wan2.7-image-pro", "圖1 and 圖2", &refs)).await.unwrap();
    assert_eq!((g.status.as_str(), g.images.len(), &g.dims), ("done", 2, &vec![[96, 128]; 2]), "{:?}", g.error);
    assert_eq!((g.references.clone(), g.seed, g.negative.clone(), g.tier.as_deref(), g.ratio.as_deref()), (refs.clone(), Some(7), None, Some("2K"), Some("3:4")));
    let sent = last();
    assert_eq!(sent["parameters"], json!({"n": 2, "size": "1760*2352", "seed": 7}));
    let content = sent["input"]["messages"][0]["content"].as_array().unwrap().clone();
    assert_eq!(content.len(), 3);
    assert!(content[0]["image"].as_str().unwrap().starts_with("data:image/png;base64,"));
    // Transparent: the API doesn't take it, so it goes on white.
    assert!(content[1]["image"].as_str().unwrap().starts_with("data:image/jpeg;base64,"));
    images::generate(GenerateRequest { size: Size::Of { tier: "1K", ratio: "auto" }, ..req(&p, "qwen-image-3.0-pro", "x", &[]) }).await.unwrap();
    assert_eq!(last()["parameters"], json!({"n": 2, "seed": 7, "negative_prompt": "blurry"}));

    // ── What can't be is said without asking (and paying) ──
    let before = f.asked.lock().unwrap().len();
    let outside = vec![home.path().join("config.toml").to_string_lossy().into_owned()];
    std::fs::write(&outside[0], "secret").unwrap();
    for (r, what) in [
        (GenerateRequest { size: Size::Of { tier: "4K", ratio: "1:1" }, ..req(&p, "wan2.7-image-pro", "x", &refs) }, "4K"),
        (req(&p, "wan2.6-t2i", "x", &refs), "resolution"),
        (GenerateRequest { size: Size::Of { tier: "1K", ratio: "1:1" }, ..req(&p, "wan2.6-t2i", "x", &refs) }, "0 to 0"),
        (GenerateRequest { size: Size::Of { tier: "1K", ratio: "1:1" }, ..req(&p, "wan2.6-image", "x", &[]) }, "1 to 4"),
        (req(&p, "wan2.7-image-pro", "x", &outside), "image library"),
    ] {
        let (_, g) = images::generate(r).await.unwrap();
        assert!(g.status == "error" && g.error.as_deref().unwrap().contains(what), "{what}: {:?}", g.error);
    }
    assert_eq!(f.asked.lock().unwrap().len(), before);

    // ── Several at once into a new session: none is lost ──
    let id = "0b6c2d0e-1f2a-4b3c-9d8e-7f6a5b4c3d2e";
    let runs = ["first 300", "second 100", "third 200"].map(|t| images::generate(GenerateRequest { session_id: Some(id), ..req(&p, "wan2.7-image", t, &[]) }));
    for r in futures::future::join_all(runs).await {
        assert_eq!(r.unwrap().0.id, id);
    }
    let all = images::load(id).unwrap();
    assert_eq!(all.generations.iter().map(|g| g.prompt.as_str()).collect::<Vec<_>>(), ["first 300", "second 100", "third 200"]);
    assert_eq!(all.title, "first 300");
    assert!(images::generate(GenerateRequest { session_id: Some("nope"), ..req(&p, "wan2.7-image", "x", &[]) }).await.is_err());

    // ── A group's icon: drawn in the background, one at a time, all kept in one session ──
    {
        use images::icon;
        let mut group = prism_protocol::Group { id: "g1".into(), name: "Shop".into(), description: "Runs a small shop".into(), ..serde_json::from_value(json!({"id": "", "name": "", "members": [], "lead": ""})).unwrap() };
        let none = prism_engine::Engine::with_home(Default::default(), home.path().join("none"));
        assert_eq!(none.draw_group_icon(&group, "", "", None).await.unwrap_err().to_string(), icon::NO_MODEL);
        let mut cfg = prism_config::Config::default();
        cfg.providers.insert("p".into(), ProviderConfig { api_key: Some("k".into()), ..provider(&f) });
        let engine = prism_engine::Engine::with_home(cfg, home.path().to_path_buf());
        let mut told = engine.icons().subscribe();
        // The model pictures were last made with; the group's image member's comes before it.
        let a = engine.draw_group_icon(&group, " a paper\nbag ", "", None).await.unwrap();
        assert_eq!((a.generation.status.as_str(), a.generation.model.as_str(), a.generation.n), ("running", "wan2.7-image", 4));
        assert_eq!(engine.draw_group_icon(&group, "", "", None).await.unwrap_err().to_string(), icon::BUSY);
        assert_eq!(engine.icons().of("g1").len(), 1);
        assert_eq!(told.recv().await.unwrap().generation.status, "running");
        let done = told.recv().await.unwrap();
        assert_eq!((done.generation.status.as_str(), done.generation.images.len(), &done.generation.icon), ("done", 4, &a.generation.icon), "{:?}", done.generation.error);
        assert!(done.generation.prompt.starts_with("Shop: app icon for this team (Runs a small shop") && done.generation.prompt.contains("asked for: a paper bag.") && done.generation.prompt.contains("cut-paper"));
        group.members.push(serde_json::from_value(json!({"id": "art", "name": "Artist", "provider": "p", "model": "wan2.7-image-pro", "kind": "image"})).unwrap());
        let b = engine.draw_group_icon(&group, "", "pixel", None).await.unwrap();
        assert!(b.generation.model == "wan2.7-image-pro" && b.generation.prompt.contains("pixel art") && b.generation.prompt.contains("roles: Artist"));
        while told.recv().await.unwrap().generation.status == "running" {}
        let all = engine.icons().of("g1");
        assert_eq!(all.iter().map(|d| d.session_id.as_str()).collect::<Vec<_>>(), [a.session_id.as_str(); 2]);
        assert!(engine.icons().of("g2").is_empty());
    }

    // ── Fetching results: tried again, never asked for again; the ones that came are kept ──
    let n = f.asked.lock().unwrap().len();
    let one = |t| images::generate(req(&p, "wan2.7-image", t, &[]));
    let (flaky, half, gone) = tokio::join!(one("flaky"), one("half"), one("gone"));
    assert_eq!(flaky.unwrap().1.images.len(), 2);
    let half = half.unwrap().1;
    assert_eq!((half.status.as_str(), half.images.len(), half.dims.len()), ("done", 1, 1));
    assert_eq!(gone.unwrap().1.status, "error");
    assert_eq!(f.asked.lock().unwrap().len(), n + 3);

    // ── Too heavy together: smaller, within the budget ──
    let heavy: Vec<String> = (0..4).map(|i| files::add_reference(&noise(1400, 1400, 10 + i)).unwrap().0.to_string_lossy().into_owned()).collect();
    let paths: Vec<&Path> = heavy.iter().map(Path::new).collect();
    let fit = files::for_request(&paths, 20, false).unwrap();
    assert!(fit.len() == 4 && fit.iter().map(String::len).sum::<usize>() < 16 * 1024 * 1024 && fit.iter().all(|u| u.starts_with("data:image/jpeg")));

    // ── Previews: small, kept, only of library pictures ──
    let small = files::data_url(&heavy[0], Some(256)).unwrap();
    assert!(small.starts_with("data:image/jpeg") && small.len() < 60_000);
    assert_eq!(files::data_url(&heavy[0], Some(256)).unwrap(), small);
    assert!(files::data_url(&heavy[0], None).unwrap().len() > 1_000_000);
    assert!(files::data_url(&outside[0], Some(256)).is_err() && files::data_url(&outside[0], None).is_err());

    // ── All works, stars, deleting ──
    let works = images::library();
    assert!(works.iter().all(|w| !w.generation.images.is_empty()));
    assert!(works.windows(2).all(|w| w[0].generation.created_at >= w[1].generation.created_at));
    let one = g.images[0].clone();
    assert_eq!(images::star(&[one.clone(), "/etc/hosts".into()], true).unwrap(), 1);
    assert_eq!(images::load(&s.id).unwrap().generations[0].starred, [one.clone()]);
    assert_eq!(images::star(&[one.clone()], false).unwrap(), 1);
    files::data_url(&one, Some(64)).unwrap();
    assert_eq!(images::remove(&[one.clone(), outside[0].clone(), refs[0].clone()]).unwrap(), 1);
    let left = images::load(&s.id).unwrap().generations[0].clone();
    assert!(!Path::new(&one).exists() && Path::new(&outside[0]).exists() && Path::new(&refs[0]).exists());
    assert_eq!((left.images.len(), left.dims.len()), (1, 1));
    assert_eq!(images::remove(&left.images).unwrap(), 1);
    assert!(images::load(&s.id).is_err() && !home.path().join("images").join(&s.id).exists());

    // ── A session from before: one reference, no new fields ──
    let dir = home.path().join("images/old");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("session.json"), json!({"id": "old", "title": "t", "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z", "generations": [{"id": "g", "prompt": "p", "provider": "q", "model": "m", "size": "1024*1024", "n": 1, "reference": refs[1], "created_at": "2026-12-01T00:00:00Z", "status": "done", "images": [refs[1]], "elapsed_ms": 1}]}).to_string()).unwrap();
    assert_eq!(images::load("old").unwrap().generations[0].reference.as_deref(), Some(refs[1].as_str()));
    // References nobody uses go after a day; the ones in use and the new ones stay.
    let day = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 24 * 3600);
    for r in [&refs[1], &heavy[0]] {
        std::fs::File::options().write(true).open(r).unwrap().set_modified(day).unwrap();
    }
    images::delete(id).unwrap();
    assert!(Path::new(&refs[1]).exists() && !Path::new(&heavy[0]).exists() && Path::new(&heavy[1]).exists());
}

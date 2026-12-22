//! Video jobs against a stand-in for DashScope on 127.0.0.1.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use image::{DynamicImage, ImageFormat, Rgb, RgbImage};
use prism_engine::images::host::{Api, Host};
use prism_engine::images::{self, files, video, Generation};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use video::{Access, Request, Videos};

fn part(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    [&(body.len() as u32 + 8).to_be_bytes()[..], kind, body].concat()
}

/// The least that is an MP4 of `w`×`h`, its index at the end.
fn clip(w: u16, h: u16) -> Vec<u8> {
    let mut tkhd = vec![0u8; 84];
    tkhd[76..78].copy_from_slice(&w.to_be_bytes());
    tkhd[80..82].copy_from_slice(&h.to_be_bytes());
    let sound = part(b"trak", &part(b"tkhd", &[0; 84]));
    let moov = [part(b"mvhd", &[0; 100]), sound, part(b"trak", &part(b"tkhd", &tkhd))].concat();
    [part(b"ftyp", b"isom0000"), part(b"mdat", &[7; 5000]), part(b"moov", &moov)].concat()
}

#[derive(Default)]
struct Log {
    sent: Vec<Value>,
    looks: HashMap<String, usize>,
    canceled: Vec<String>,
}

/// What a task says at look `n` (from 0). Its id is the prompt's first word.
fn answer(base: &str, task: &str, n: usize) -> (u16, Value) {
    let is = |s: &str| json!({ "output": { "task_id": task, "task_status": s } });
    let done = |file: &str| json!({ "output": { "task_id": task, "task_status": "SUCCEEDED", "submit_time": "2026-08-06 10:00:00.000", "end_time": "2026-08-06 10:01:30.500", "video_url": format!("{base}/file/{file}?Signature=sekret") } });
    (
        200,
        match (task, n) {
            ("plain" | "restart", 0) => is("PENDING"),
            ("plain" | "restart", 1) => is("RUNNING"),
            ("plain" | "restart", _) => done("ok"),
            ("refused", _) => json!({ "output": { "task_id": task, "task_status": "FAILED", "code": "DataInspectionFailed", "message": "no" } }),
            ("shaky", 0) => return (500, json!({ "code": "InternalError", "message": "hm" })),
            ("shaky", n) => done(if n < 3 { "html" } else { "ok" }),
            ("lost", _) => is("UNKNOWN"),
            _ => is("PENDING"),
        },
    )
}

async fn fake() -> (String, Arc<Mutex<Log>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let log = Arc::new(Mutex::new(Log::default()));
    let (b, lg) = (base.clone(), log.clone());
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let (base, log) = (b.clone(), lg.clone());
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
                        break (i + 4, h.lines().find_map(|l| l.strip_prefix("content-length: ")?.trim().parse::<usize>().ok()).unwrap_or(0));
                    }
                };
                while buf.len() < head + len {
                    let mut b = vec![0u8; 1 << 20];
                    let n = s.read(&mut b).await.unwrap_or(0);
                    buf.extend_from_slice(&b[..n]);
                }
                let text = String::from_utf8_lossy(&buf[..head]).to_string();
                let path = text.split(' ').nth(1).unwrap_or("").to_string();
                let (code, body) = if path.ends_with("/video-synthesis") {
                    assert!(text.to_ascii_lowercase().contains("x-dashscope-async: enable") && text.contains("Bearer k"), "{text}");
                    let v: Value = serde_json::from_slice(&buf[head..]).unwrap();
                    let task = v["input"]["prompt"].as_str().unwrap().split(' ').next().unwrap().to_string();
                    log.lock().unwrap().sent.push(v);
                    match task.as_str() {
                        // Taken, but the answer never arrives.
                        "cut" => return,
                        "badkey" => (401, json!({ "code": "InvalidApiKey", "message": "Invalid API-key provided." }).to_string().into_bytes()),
                        "gateway" => (502, b"<html>bad gateway</html>".to_vec()),
                        _ => (200, json!({ "output": { "task_status": "PENDING", "task_id": task }, "request_id": "r" }).to_string().into_bytes()),
                    }
                } else if let Some(task) = path.strip_suffix("/cancel").and_then(|p| p.rsplit('/').next()) {
                    log.lock().unwrap().canceled.push(task.into());
                    if task == "wait" { (200, b"{\"request_id\":\"r\"}".to_vec()) } else { (400, json!({ "code": "UnsupportedOperation", "message": "running" }).to_string().into_bytes()) }
                } else if let Some(task) = path.strip_prefix("/api/v1/tasks/") {
                    let n = {
                        let mut l = log.lock().unwrap();
                        let n = l.looks.entry(task.into()).or_default();
                        *n += 1;
                        *n - 1
                    };
                    let (c, v) = answer(&base, task, n);
                    (c, v.to_string().into_bytes())
                } else if path.starts_with("/file/ok") {
                    (200, clip(1280, 720))
                } else {
                    (200, b"<html>sorry</html>".to_vec())
                };
                let _ = s.write_all(format!("HTTP/1.1 {code} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len()).as_bytes()).await;
                let _ = s.write_all(&body).await;
            });
        }
    });
    (base, log)
}

type Told = Arc<Mutex<Vec<(String, Generation)>>>;

fn videos(base: &str, told: &Told) -> Arc<Videos> {
    let (base, told) = (base.to_string(), told.clone());
    Videos::new(
        Arc::new(move |_| Ok(Access { host: Host::new(Api::DashScope, base.clone()), key: "k".into() })),
        Arc::new(move |s, g| told.lock().unwrap().push((s.into(), g.clone()))),
        Duration::from_millis(60),
    )
}

fn req(prompt: &str) -> Request {
    Request { session_id: None, provider: "p".into(), model: "wan3.0-video".into(), prompt: prompt.into(), tier: "720P".into(), ratio: "auto".into(), seconds: 5, audio: false, frames: vec![], seed: None }
}

async fn ends(told: &Told, id: &str) -> Generation {
    for _ in 0..200 {
        if let Some((_, g)) = told.lock().unwrap().iter().rev().find(|(_, g)| g.id == id && !video::active(&g.status)) {
            return g.clone();
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{id} never ended: {:?}", told.lock().unwrap().iter().filter(|(_, g)| g.id == id).map(|(_, g)| (&g.status, &g.trouble)).collect::<Vec<_>>());
}

/// One test: they share `$PRISM_HOME`, which belongs to the process.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn videos_end_to_end() {
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("PRISM_HOME", home.path());
    let (base, log) = fake().await;
    let told: Told = Arc::default();
    let v = videos(&base, &told);
    let sent = || log.lock().unwrap().sent.len();

    // ── From two pictures: written down first, followed, saved ──
    let picture = |c: u8| {
        let mut out = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(RgbImage::from_pixel(320, 240, Rgb([c, 90, 200]))).write_to(&mut out, ImageFormat::Png).unwrap();
        files::add_reference(&out.into_inner()).unwrap().0.to_string_lossy().into_owned()
    };
    let frames = vec![picture(1), picture(2)];
    let (s, g) = v.start(Request { frames: frames.clone(), seed: Some(7), ..req("plain sunrise") }).await.unwrap();
    assert_eq!((g.status.as_str(), g.kind.as_deref(), s.generations.len()), ("sending", Some("video"), 1));
    assert_eq!(images::load(&s.id).unwrap().generations[0].id, g.id);
    assert_eq!(images::list()[0].running, 1);
    let done = ends(&told, &g.id).await;
    assert_eq!((done.status.as_str(), &done.dims, done.elapsed_ms, done.task.as_deref()), ("done", &vec![[1280, 720]], 90_500, Some("plain")));
    assert_eq!(std::fs::read(&done.images[0]).unwrap(), clip(1280, 720));
    let steps: Vec<String> = told.lock().unwrap().iter().map(|(_, g)| g.status.clone()).collect();
    assert_eq!(steps, ["sending", "queued", "running", "done"]);
    let body = log.lock().unwrap().sent[0].clone();
    assert_eq!(body["parameters"], json!({ "resolution": "720P", "ratio": "adaptive", "duration": 5, "audio": false, "seed": 7 }));
    let media = body["input"]["media"].as_array().unwrap();
    assert_eq!(media.iter().map(|m| m["type"].as_str().unwrap()).collect::<Vec<_>>(), ["first_frame", "last_frame"]);
    assert!(media[0]["url"].as_str().unwrap().starts_with("data:image/png;base64,"));

    // ── Refused before it is written or paid ──
    let n = images::list().len();
    for (r, why) in [
        (Request { model: "wan2.7-image".into(), ..req("x") }, "not a video model"),
        (Request { tier: "4K".into(), ..req("x") }, "4K"),
        (Request { ratio: "2:1".into(), ..req("x") }, "2:1"),
        (Request { seconds: 31, ..req("x") }, "2 to 30"),
        (Request { frames: vec![frames[0].clone(); 3], ..req("x") }, "at most 2"),
        (Request { frames: vec!["/etc/hosts".into()], ..req("x") }, "library"),
        (Request { frames: done.images.clone(), ..req("x") }, "library"),
        (req("  "), "empty"),
    ] {
        let e = v.start(r).await.unwrap_err().to_string();
        assert!(e.contains(why), "{e}");
    }
    assert_eq!((images::list().len(), sent()), (n, 1));

    // ── What the provider says, and when it says nothing: never sent twice ──
    let runs = futures::future::join_all(["refused a", "badkey a", "gateway a", "cut a", "shaky a", "lost a"].map(|p| v.start(req(p)))).await;
    let mut ended = vec![];
    for r in runs {
        ended.push(ends(&told, &r.unwrap().1.id).await);
    }
    let said: Vec<_> = ended.iter().map(|g| (g.status.as_str(), g.error.clone().unwrap_or_default())).collect();
    assert_eq!(said[0], ("error", "DataInspectionFailed: no".into()));
    assert_eq!(said[1], ("error", "401 InvalidApiKey: Invalid API-key provided.".into()));
    assert_eq!((said[2].0, said[3].0, said[4].0, said[5].0), ("unsure", "unsure", "done", "expired"));
    // A 500 and two downloads that were no video: said while it lasted, then gone; the signed address never shown.
    let troubles: Vec<String> = told.lock().unwrap().iter().filter(|(_, g)| g.id == ended[4].id).filter_map(|(_, g)| g.trouble.clone()).collect();
    assert!(troubles.iter().any(|t| t.contains("InternalError")) && troubles.iter().any(|t| t.contains("not a video")) && ended[4].trouble.is_none(), "{troubles:?}");
    assert!(!format!("{:?}", told.lock().unwrap()).contains("sekret"));
    assert_eq!(sent(), 7);
    let down = videos("http://127.0.0.1:9", &told);
    let (_, g) = down.start(req("plain b")).await.unwrap();
    assert_eq!(ends(&told, &g.id).await.status, "error");

    // ── Calling off: only what hasn't begun ──
    let (s1, g1) = v.start(req("wait a")).await.unwrap();
    let (s2, g2) = v.start(req("busy a")).await.unwrap();
    for id in [&g1.id, &g2.id] {
        while !told.lock().unwrap().iter().any(|(_, g)| &g.id == id && g.status == "queued") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    assert_eq!(v.cancel(&s1.id, &g1.id).await.unwrap().status, "canceled");
    assert_eq!(v.cancel(&s2.id, &g2.id).await.unwrap_err().to_string(), "already_running");
    assert_eq!(v.cancel(&s.id, &done.id).await.unwrap_err().to_string(), "already_running");
    // Deleted while it runs: nobody asks any more, and nothing comes back.
    images::delete(&s2.id).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let looks = log.lock().unwrap().looks.get("busy").copied();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(log.lock().unwrap().looks.get("busy").copied(), looks);
    assert!(images::load(&s2.id).is_err());

    // ── A restart: followed again, not sent again ──
    let write = |id: &str, status: &str, task: Option<&str>| {
        let dir = home.path().join("images").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        std::fs::write(dir.join("session.json"), json!({ "id": id, "title": "t", "created_at": at, "updated_at": at, "generations": [{ "id": format!("{id}-generation"), "kind": "video", "prompt": "p", "provider": "p", "model": "wan3.0-video", "size": "", "n": 1, "created_at": at, "status": status, "task": task }] }).to_string()).unwrap();
    };
    write("aaaaaaaa", "running", Some("restart"));
    write("bbbbbbbb", "sending", None);
    let before = sent();
    let again = videos(&base, &told);
    again.resume();
    again.resume();
    assert_eq!(ends(&told, "aaaaaaaa-generation").await.status, "done");
    assert_eq!(ends(&told, "bbbbbbbb-generation").await.status, "unsure");
    assert_eq!((sent(), log.lock().unwrap().looks["restart"]), (before, 3));

    // ── In the library like a picture ──
    let clip_path = done.images[0].clone();
    assert!(images::library().iter().any(|w| w.generation.images.contains(&clip_path)));
    assert_eq!(images::star(std::slice::from_ref(&clip_path), true).unwrap(), 1);
    assert_eq!(files::data_url(&clip_path, Some(200)).unwrap_err().to_string(), "no_poster");
    let mut frame = std::io::Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(RgbImage::from_pixel(1920, 1080, Rgb([1, 90, 200]))).write_to(&mut frame, ImageFormat::Jpeg).unwrap();
    files::set_poster(&clip_path, frame.get_ref()).unwrap();
    assert!(files::data_url(&clip_path, Some(200)).unwrap().starts_with("data:image/jpeg"));
    assert!(files::data_url(&clip_path, None).is_err() && files::set_poster(&frames[0], frame.get_ref()).is_err() && images::copy_to_clipboard(&clip_path).is_err());
    let out = images::export_as(&clip_path, home.path(), Some("mine")).unwrap();
    assert!(out.ends_with("mine.mp4"));
    // A video being made isn't lost with the others of its session.
    let (s3, _) = v.start(Request { session_id: Some(s.id.clone()), ..req("wait b") }).await.unwrap();
    assert_eq!((s3.id == s.id, s3.generations.len()), (true, 2));
    assert_eq!(images::remove(std::slice::from_ref(&clip_path)).unwrap(), 1);
    assert_eq!(images::load(&s.id).unwrap().generations.len(), 1);
    let left: Vec<_> = std::fs::read_dir(Path::new(&clip_path).parent().unwrap().join(".previews")).unwrap().collect();
    assert!(!Path::new(&clip_path).exists() && left.is_empty());
}

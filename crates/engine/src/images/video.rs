//! Video generation: a job at the provider that takes minutes.
//!
//! DashScope takes a request, answers with a task id and is asked for the
//! result until it is there (`POST …/video-synthesis`, `GET /api/v1/tasks/{id}`).
//! A job costs money and, once it runs, can't be called off, so:
//!
//! - it is on disk before it is sent, and followed again after a restart;
//! - it is never sent twice: when no answer came, that is said (`unsure`);
//! - only looking and downloading are repeated, for the 24 hours the provider
//!   keeps a result.
//!
//! A video is a [`Generation`] with `kind: "video"` whose one "image" is an
//! `.mp4`; stars, deleting and downloading work on it as on pictures.
//!
//! Status: `sending` → `queued` → `running` → `done` | `error` | `canceled` |
//! `unsure` | `expired`. The API gives no percentage, so none is made up.

use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use futures::StreamExt;
use prism_config::ProviderConfig;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

use super::{append, caps, change, files, in_library, load, now, session_dir, sessions, Generation, ImageSession};

pub const KIND: &str = "video";
/// How often a job is looked at (what the documentation asks for).
pub const POLL: Duration = Duration::from_secs(15);
/// The provider forgets a job and its result after this.
const KEPT_HOURS: i64 = 24;
const MAX_WAIT: Duration = Duration::from_secs(300);

pub fn is_video(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("mp4"))
}

// ── What a model takes ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tier {
    pub id: String,
    /// A second of video, in US dollars.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Seconds {
    pub min: u32,
    pub max: u32,
    pub start: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Caps {
    #[serde(skip_serializing)]
    ids: Vec<String>,
    pub name: String,
    pub tiers: Vec<Tier>,
    pub tier: String,
    pub ratios: Vec<String>,
    pub seconds: Seconds,
    pub frames: u32,
    #[serde(default)]
    pub audio: bool,
    #[serde(default)]
    pub seed: bool,
}

fn table() -> &'static Vec<Caps> {
    #[derive(Deserialize)]
    struct File {
        model: Vec<Caps>,
    }
    static T: OnceLock<Vec<Caps>> = OnceLock::new();
    T.get_or_init(|| toml::from_str::<File>(include_str!("../../video_models.toml")).expect("video_models.toml").model)
}

/// What `model` takes; `None`: not a video model Prism knows.
pub fn of(model: &str) -> Option<Caps> {
    let name = model.rsplit('/').next().unwrap_or(model).to_ascii_lowercase();
    table().iter().find(|c| c.ids.iter().any(|id| caps::covers(id, &name))).cloned()
}

/// Whether the table's prices are this provider's: `Some(true)` for the hosts
/// they are listed for, `Some(false)` for a plan (it counts credits), `None`
/// when that isn't known.
pub fn priced(provider: &ProviderConfig) -> Option<bool> {
    let origin = super::dashscope_origin(provider)?;
    let host = origin.split("://").nth(1)?.split(':').next()?.to_ascii_lowercase();
    if host.starts_with("token-plan.") {
        Some(false)
    } else if host == "dashscope-intl.aliyuncs.com" || host.ends_with(".ap-southeast-1.maas.aliyuncs.com") {
        Some(true)
    } else {
        None
    }
}

// ── Jobs ────────────────────────────────────────────────────────────────────

/// Where to ask, and with which key; looked up each time, as both can change
/// while a job runs.
pub struct Access {
    pub origin: String,
    pub key: String,
}

type Lookup = Arc<dyn Fn(&str) -> anyhow::Result<Access> + Send + Sync>;
/// Hears every change: the session's id and the generation as it is now.
type Tell = Arc<dyn Fn(&str, &Generation) + Send + Sync>;

pub struct Request {
    pub session_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub prompt: String,
    pub tier: String,
    /// "16:9", or "auto".
    pub ratio: String,
    pub seconds: u32,
    pub audio: bool,
    /// Library pictures: the first frame, then the last.
    pub frames: Vec<String>,
    pub seed: Option<i64>,
}

/// The jobs of this process.
pub struct Videos {
    lookup: Lookup,
    tell: Tell,
    poll: Duration,
    client: reqwest::Client,
    followed: Mutex<HashSet<String>>,
}

pub fn active(status: &str) -> bool {
    matches!(status, "sending" | "queued" | "running")
}

enum Seen {
    Queued,
    Running,
    Done { url: String, took_ms: Option<u64> },
    Failed(String),
    Canceled,
    Unknown,
}

impl Videos {
    pub fn new(lookup: Lookup, tell: Tell, poll: Duration) -> Arc<Self> {
        // No limit for a whole answer: a video may take long on a slow line.
        let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(90)).build().unwrap_or_default();
        Arc::new(Self { lookup, tell, poll, client, followed: Mutex::default() })
    }

    /// Follows the jobs a former run left. Needs the tokio runtime.
    pub fn resume(self: &Arc<Self>) {
        for s in sessions() {
            for g in s.generations.iter().filter(|g| g.kind.as_deref() == Some(KIND) && active(&g.status)) {
                if g.task.is_some() {
                    (self.tell)(&s.id, g);
                    self.follow(&s.id, &g.id);
                } else {
                    // It ended between writing the job down and the answer.
                    self.set(&s.id, &g.id, |g| g.status = "unsure".into());
                }
            }
        }
    }

    /// Writes the job down and sends it. What can't be made is refused here,
    /// before anything is written or paid; the rest is told as it happens.
    pub async fn start(self: &Arc<Self>, req: Request) -> anyhow::Result<(ImageSession, Generation)> {
        let caps = of(&req.model).ok_or_else(|| anyhow!("{} is not a video model Prism knows", req.model))?;
        let prompt = req.prompt.trim().to_string();
        if prompt.is_empty() {
            bail!("empty prompt");
        }
        if !caps.tiers.iter().any(|t| t.id == req.tier) {
            bail!("this model has no {} resolution", req.tier);
        }
        if req.ratio != "auto" && !caps.ratios.contains(&req.ratio) {
            bail!("this model has no {} aspect ratio", req.ratio);
        }
        if !(caps.seconds.min..=caps.seconds.max).contains(&req.seconds) {
            bail!("{} makes {} to {} seconds, not {}", req.model, caps.seconds.min, caps.seconds.max, req.seconds);
        }
        if req.frames.len() > caps.frames as usize {
            bail!("{} takes at most {} pictures", req.model, caps.frames);
        }
        if req.frames.iter().any(|f| !in_library(Path::new(f)) || is_video(Path::new(f))) {
            bail!("reference image must come from the image library");
        }
        let access = (self.lookup)(&req.provider)?;
        let paths = req.frames.clone();
        let frames = tokio::task::spawn_blocking(move || files::for_request(&paths.iter().map(Path::new).collect::<Vec<_>>(), 20)).await??;
        let seed = req.seed.filter(|_| caps.seed).map(|s| s.clamp(0, i64::from(i32::MAX)));

        let mut input = json!({ "prompt": prompt });
        if !frames.is_empty() {
            input["media"] = frames.iter().zip(["first_frame", "last_frame"]).map(|(url, kind)| json!({ "type": kind, "url": url })).collect();
        }
        let mut parameters = json!({
            "resolution": req.tier,
            "ratio": if req.ratio == "auto" { "adaptive" } else { req.ratio.as_str() },
            "duration": req.seconds,
        });
        if caps.audio {
            parameters["audio"] = json!(req.audio);
        }
        if let Some(seed) = seed {
            parameters["seed"] = json!(seed);
        }
        let body = json!({ "model": req.model, "input": input, "parameters": parameters });

        let session_id = super::session_for(req.session_id.as_deref())?;
        let generation = Generation {
            id: uuid::Uuid::new_v4().to_string(),
            kind: Some(KIND.into()),
            prompt,
            provider: req.provider,
            model: req.model,
            n: 1,
            references: req.frames,
            tier: Some(req.tier),
            ratio: Some(req.ratio),
            seconds: Some(req.seconds),
            audio: caps.audio.then_some(req.audio),
            seed,
            created_at: now(),
            status: "sending".into(),
            ..Default::default()
        };
        let session = append(&session_id, &generation)?;
        (self.tell)(&session_id, &generation);
        let (me, gen_id) = (self.clone(), generation.id.clone());
        tokio::spawn(async move { me.send(&session_id, &gen_id, access, body).await });
        Ok((session, generation))
    }

    async fn send(self: &Arc<Self>, session: &str, gen: &str, access: Access, body: Value) {
        let sent = self
            .client
            .post(format!("{}/api/v1/services/aigc/video-generation/video-synthesis", access.origin))
            .bearer_auth(&access.key)
            .header("X-DashScope-Async", "enable")
            .timeout(Duration::from_secs(180))
            .json(&body)
            .send()
            .await;
        let (status, error, task) = match sent {
            // Never reached: nothing was ordered.
            Err(e) if e.is_connect() => ("error", Some(format!("the provider could not be reached: {}", e.without_url())), None),
            Err(e) => ("unsure", Some(e.without_url().to_string()), None),
            Ok(r) => {
                let code = r.status();
                let v: Value = r.json().await.unwrap_or(Value::Null);
                match v.pointer("/output/task_id").and_then(Value::as_str) {
                    Some(t) if code.is_success() => ("queued", None, Some(t.to_string())),
                    _ => match said(&v) {
                        Some(why) => ("error", Some(format!("{} {why}", code.as_u16())), None),
                        None if code.is_client_error() => ("error", Some(format!("HTTP {}", code.as_u16())), None),
                        None => ("unsure", Some(format!("HTTP {}", code.as_u16())), None),
                    },
                }
            }
        };
        let go_on = task.is_some();
        self.set(session, gen, |g| {
            g.status = status.into();
            g.error = error;
            g.task = task;
        });
        if go_on {
            self.follow(session, gen);
        }
    }

    /// Changes a job on disk and tells about it. False when it is gone.
    fn set(&self, session: &str, gen: &str, f: impl FnOnce(&mut Generation)) -> bool {
        match change(session, gen, f) {
            Ok(Some(g)) => {
                (self.tell)(session, &g);
                true
            }
            Ok(None) => false,
            Err(e) => {
                tracing::warn!("video job {gen}: {e:#}");
                true
            }
        }
    }

    fn follow(self: &Arc<Self>, session: &str, gen: &str) {
        if !self.followed.lock().unwrap_or_else(|e| e.into_inner()).insert(gen.to_string()) {
            return;
        }
        let (me, session, gen) = (self.clone(), session.to_string(), gen.to_string());
        tokio::spawn(async move {
            me.watch(&session, &gen).await;
            me.followed.lock().unwrap_or_else(|e| e.into_inner()).remove(&gen);
        });
    }

    async fn watch(&self, session: &str, gen: &str) {
        let (mut misses, mut unknown) = (0u32, 0u32);
        let mut wait = self.poll / 3;
        loop {
            tokio::time::sleep(wait).await;
            // Deleted or called off meanwhile: nothing to follow.
            let Some(g) = load(session).ok().and_then(|s| s.generations.into_iter().find(|g| g.id == gen)) else { return };
            let Some(task) = g.task.clone().filter(|_| active(&g.status)) else { return };
            let seen = match self.look(&g.provider, &task).await {
                Ok(Seen::Done { url, took_ms }) => match self.fetch(session, gen, &url).await {
                    Ok(path) => {
                        self.finish(session, &g, &path, took_ms);
                        return;
                    }
                    Err(e) => Err(e),
                },
                other => other,
            };
            let old = chrono::DateTime::parse_from_rfc3339(&g.created_at).is_ok_and(|t| chrono::Utc::now().signed_duration_since(t).num_hours() >= KEPT_HOURS);
            let mut new = g.clone();
            new.trouble = None;
            match seen {
                Ok(Seen::Queued) => new.status = "queued".into(),
                Ok(Seen::Running) => new.status = "running".into(),
                Ok(Seen::Canceled) => new.status = "canceled".into(),
                Ok(Seen::Failed(why)) => {
                    new.status = "error".into();
                    new.error = Some(why);
                }
                Ok(Seen::Unknown) => {
                    unknown += 1;
                    if old || unknown >= 4 {
                        new.status = "expired".into();
                    }
                }
                Ok(Seen::Done { .. }) => {}
                Err(_) if old => new.status = "expired".into(),
                Err(e) => new.trouble = Some(format!("{e:#}")),
            }
            misses = if new.trouble.is_some() { misses + 1 } else { 0 };
            let ended = !active(&new.status);
            if new.status != g.status || new.trouble != g.trouble {
                let there = self.set(session, gen, |x| {
                    // Not over what was called off in the meantime.
                    if active(&x.status) {
                        (x.status, x.trouble, x.error) = (new.status, new.trouble, new.error);
                    }
                });
                if !there {
                    return;
                }
            }
            if ended {
                return;
            }
            // Further apart while it can't be reached.
            wait = (self.poll * 2u32.pow(misses.min(5))).min(MAX_WAIT.max(self.poll));
        }
    }

    async fn look(&self, provider: &str, task: &str) -> anyhow::Result<Seen> {
        let a = (self.lookup)(provider)?;
        let r = self.client.get(format!("{}/api/v1/tasks/{task}", a.origin)).bearer_auth(&a.key).timeout(Duration::from_secs(60)).send().await.map_err(reqwest::Error::without_url)?;
        let code = r.status();
        let v: Value = r.json().await.unwrap_or(Value::Null);
        let out = &v["output"];
        Ok(match out["task_status"].as_str() {
            Some("PENDING") => Seen::Queued,
            Some("RUNNING") => Seen::Running,
            Some("SUCCEEDED") => Seen::Done { url: out["video_url"].as_str().context("the provider sent no video")?.to_string(), took_ms: took(out) },
            Some("FAILED") => Seen::Failed(said(out).or_else(|| said(&v)).unwrap_or_else(|| "the provider gave no reason".into())),
            Some("CANCELED") => Seen::Canceled,
            Some(_) => Seen::Unknown,
            None => bail!("{} {}", code.as_u16(), said(&v).unwrap_or_default()),
        })
    }

    /// Downloads the finished video beside its session, whole or not at all.
    async fn fetch(&self, session: &str, gen: &str, url: &str) -> anyhow::Result<String> {
        let dir = session_dir(session)?;
        let part = dir.join(format!(".{gen}.part"));
        let got = async {
            // Its address is signed: not for messages or logs.
            let r = self.client.get(url).send().await.and_then(|r| r.error_for_status()).map_err(reqwest::Error::without_url)?;
            let mut f = tokio::fs::File::create(&part).await?;
            let mut body = r.bytes_stream();
            while let Some(b) = body.next().await {
                f.write_all(&b.map_err(reqwest::Error::without_url)?).await?;
            }
            f.sync_all().await?;
            if mp4(&part).is_none() {
                bail!("what was downloaded is not a video");
            }
            let path = dir.join(format!("{}-1.mp4", &gen[..8]));
            tokio::fs::rename(&part, &path).await?;
            Ok(path.to_string_lossy().into_owned())
        }
        .await;
        if got.is_err() {
            let _ = tokio::fs::remove_file(&part).await;
        }
        got.context("downloading the video")
    }

    fn finish(&self, session: &str, was: &Generation, path: &str, took_ms: Option<u64>) {
        let info = mp4(Path::new(path));
        let since = chrono::DateTime::parse_from_rfc3339(&was.created_at).ok().map(|t| chrono::Utc::now().signed_duration_since(t).num_milliseconds().max(0) as u64);
        let there = self.set(session, &was.id, |g| {
            g.status = "done".into();
            g.trouble = None;
            g.images = vec![path.to_string()];
            g.dims = info.iter().map(|i| [i.width, i.height]).collect();
            g.elapsed_ms = took_ms.or(since).unwrap_or(0);
        });
        if !there {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Calls off a job that hasn't begun; one that runs can't be.
    pub async fn cancel(&self, session: &str, gen: &str) -> anyhow::Result<Generation> {
        let g = load(session)?.generations.into_iter().find(|g| g.id == gen).context("no such video")?;
        let task = g.task.clone().filter(|_| g.status == "queued").context("already_running")?;
        let a = (self.lookup)(&g.provider)?;
        let r = self.client.post(format!("{}/api/v1/tasks/{task}/cancel", a.origin)).bearer_auth(&a.key).timeout(Duration::from_secs(60)).send().await.map_err(reqwest::Error::without_url)?;
        if !r.status().is_success() {
            let code = r.status();
            let why = said(&r.json().await.unwrap_or(Value::Null)).unwrap_or_default();
            if why.contains("UnsupportedOperation") {
                bail!("already_running");
            }
            bail!("{} {why}", code.as_u16());
        }
        self.set(session, gen, |g| g.status = "canceled".into());
        change(session, gen, |_| {})?.context("no such video")
    }
}

/// "Code: message" of an answer that has them.
fn said(v: &Value) -> Option<String> {
    let text = |k: &str| v[k].as_str().filter(|s| !s.is_empty());
    match (text("code"), text("message")) {
        (Some(c), Some(m)) => Some(format!("{c}: {m}")),
        (c, m) => c.or(m).map(str::to_string),
    }
}

/// How long the provider worked, by its own clock.
fn took(out: &Value) -> Option<u64> {
    let at = |k: &str| chrono::NaiveDateTime::parse_from_str(out[k].as_str()?, "%Y-%m-%d %H:%M:%S%.f").ok();
    u64::try_from((at("end_time")? - at("submit_time")?).num_milliseconds()).ok()
}

// ── MP4 ─────────────────────────────────────────────────────────────────────

pub struct Mp4 {
    pub width: u32,
    pub height: u32,
}

/// The picture's size, from the file's own index; `None`: not a whole MP4.
pub fn mp4(path: &Path) -> Option<Mp4> {
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let (mut at, mut first) = (0u64, true);
    while at + 8 <= len {
        let mut head = [0u8; 16];
        f.seek(SeekFrom::Start(at)).ok()?;
        f.read_exact(&mut head[..8]).ok()?;
        let (mut size, mut skip) = (u64::from(u32::from_be_bytes(head[..4].try_into().ok()?)), 8);
        if size == 1 {
            f.read_exact(&mut head[8..]).ok()?;
            (size, skip) = (u64::from_be_bytes(head[8..].try_into().ok()?), 16);
        } else if size == 0 {
            size = len - at;
        }
        if first && &head[4..8] != b"ftyp" || size < skip || at.checked_add(size)? > len {
            return None;
        }
        first = false;
        if &head[4..8] == b"moov" {
            let mut moov = vec![0; usize::try_from(size - skip).ok().filter(|n| *n < 64 << 20)?];
            f.read_exact(&mut moov).ok()?;
            let (width, height) = boxes(&moov).filter(|(k, _)| *k == b"trak").flat_map(|(_, t)| boxes(t)).filter(|(k, _)| *k == b"tkhd").find_map(|(_, t)| {
                // The last eight bytes: width and height, 16.16.
                let b = t.get(t.len().checked_sub(8)?..)?;
                let (w, h) = (u16::from_be_bytes([b[0], b[1]]), u16::from_be_bytes([b[4], b[5]]));
                (w > 0 && h > 0).then_some((u32::from(w), u32::from(h)))
            })?;
            return Some(Mp4 { width, height });
        }
        at += size;
    }
    None
}

fn boxes(mut b: &[u8]) -> impl Iterator<Item = (&[u8; 4], &[u8])> {
    std::iter::from_fn(move || {
        let size = u32::from_be_bytes(b.get(..4)?.try_into().ok()?) as usize;
        let kind: &[u8; 4] = b.get(4..8)?.try_into().ok()?;
        let body = b.get(8..size)?;
        b = &b[size..];
        Some((kind, body))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_reads() {
        for m in table() {
            assert!(m.tiers.iter().any(|t| t.id == m.tier) && (m.seconds.min..=m.seconds.max).contains(&m.seconds.start), "{}", m.name);
        }
        assert_eq!(of("wan3.0-video").unwrap().name, "Wan 3.0 Video");
        assert_eq!(of("wan3.0-video-prime").unwrap().name, "Wan 3.0 Video Prime");
        assert!(of("wan3.0-video-2027-01-05").is_some() && of("wan2.7-image").is_none() && of("wan3.0-video-edit").is_none());
    }

    #[test]
    fn prices_only_where_they_are_listed() {
        let at = |url: &str| priced(&ProviderConfig { base_url: url.into(), image_generation: Some("dashscope".into()), ..Default::default() });
        assert_eq!(at("https://dashscope-intl.aliyuncs.com/compatible-mode/v1"), Some(true));
        assert_eq!(at("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"), Some(false));
        assert_eq!(at("https://dashscope.aliyuncs.com/compatible-mode/v1"), None);
    }

    #[test]
    fn times_and_reasons() {
        let v = json!({ "submit_time": "2026-08-06 10:01:35.452", "end_time": "2026-08-06 10:13:33.838" });
        assert_eq!(took(&v), Some(718_386));
        assert_eq!(took(&json!({})), None);
        assert_eq!(said(&json!({ "code": "A", "message": "b" })).as_deref(), Some("A: b"));
        assert_eq!(said(&json!({ "code": "", "message": null })), None);
    }

    #[test]
    fn a_crafted_file_is_no_video() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x.mp4");
        for bytes in [&b""[..], b"<html>not found</html>", b"\0\0\0\x08ftyp", b"\0\0\0\x08ftyp\xff\xff\xff\xffmoov", b"\0\0\0\x08ftyp\0\0\0\x10moov\0\0\0\x04trak", b"\0\0\0\x08ftyp\0\0\0\x01moov\xff\xff\xff\xff\xff\xff\xff\xff"] {
            std::fs::write(&p, bytes).unwrap();
            assert!(mp4(&p).is_none());
        }
    }
}

//! Video generation: a job at the provider that takes minutes.
//!
//! The provider takes a request, answers with an id and is asked for the result
//! until it is there ([`super::jobs`] speaks to each). A job costs money and, at
//! most of them, can't be called off once it runs, so:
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
//! `unsure` | `expired`. A percentage only where the provider gives one.

use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use super::host::{Api, Host};
use super::jobs::{self, Film, Seen, Sent};
use super::{append, caps, catalog, change, files, in_library, load, now, session_dir, sessions, Generation, ImageSession};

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
    /// The same without sound, where that has its own price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd_silent: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Seconds {
    pub min: u32,
    pub max: u32,
    pub start: u32,
    /// The lengths there are, where not every one from `min` to `max`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only: Vec<u32>,
    /// The longest between a first and a last picture, where that is shorter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub between: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Caps {
    #[serde(default, skip_serializing)]
    pub(super) ids: Vec<String>,
    #[serde(default, skip_serializing)]
    pub(super) api: Api,
    pub name: String,
    pub tiers: Vec<Tier>,
    pub tier: String,
    pub ratios: Vec<String>,
    pub seconds: Seconds,
    pub frames: u32,
    /// How many minutes one usually takes, where the provider says it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes: Option<[u32; 2]>,
    /// The sound can be turned off.
    #[serde(default)]
    pub audio: bool,
    /// It always has sound.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub loud: bool,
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

/// What `model` of this API takes, by the table; `None`: not a video model Prism knows.
fn listed(api: Api, model: &str) -> Option<Caps> {
    let name = model.rsplit('/').next().unwrap_or(model).to_ascii_lowercase();
    table().iter().find(|c| c.api == api && c.ids.iter().any(|id| caps::covers(id, &name))).cloned()
}

/// Whether the table has `model` as a video model of this API.
pub fn known(api: Api, model: &str) -> bool {
    listed(api, model).is_some()
}

/// What `model` takes at this host.
pub async fn takes(host: &Host, model: &str) -> Option<Caps> {
    match host.api {
        Api::OpenRouter => catalog::videos(host).await.iter().find(|e| e.id == model).map(|e| e.caps.clone()),
        api => listed(api, model),
    }
}

// ── Jobs ────────────────────────────────────────────────────────────────────

/// Where to ask, and with which key; looked up each time, as both can change
/// while a job runs.
pub struct Access {
    pub host: Host,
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

impl Videos {
    pub fn new(lookup: Lookup, tell: Tell, poll: Duration) -> Arc<Self> {
        // No limit for a whole answer: a video may take long on a slow line.
        let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(90)).redirect(reqwest::redirect::Policy::none()).build().unwrap_or_default();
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
        let access = (self.lookup)(&req.provider)?;
        let caps = takes(&access.host, &req.model).await.ok_or_else(|| anyhow!("{} is not a video model Prism knows", req.model))?;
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
        let s = &caps.seconds;
        let longest = s.between.filter(|_| req.frames.len() > 1).unwrap_or(s.max);
        if !(s.min..=longest).contains(&req.seconds) || !s.only.is_empty() && !s.only.contains(&req.seconds) {
            bail!("{} makes {} to {longest} seconds here, not {}", req.model, s.min, req.seconds);
        }
        if req.frames.len() > caps.frames as usize {
            bail!("{} takes at most {} pictures", req.model, caps.frames);
        }
        if req.frames.iter().any(|f| !in_library(Path::new(f)) || is_video(Path::new(f))) {
            bail!("reference image must come from the image library");
        }
        let paths = req.frames.clone();
        let frames = tokio::task::spawn_blocking(move || files::for_request(&paths.iter().map(Path::new).collect::<Vec<_>>(), 20, false)).await??;
        let seed = req.seed.filter(|_| caps.seed).map(|s| s.clamp(0, i64::from(i32::MAX)));

        let ask = jobs::Ask {
            model: req.model.clone(),
            prompt: prompt.clone(),
            tier: req.tier.clone(),
            ratio: req.ratio.clone(),
            seconds: req.seconds,
            audio: caps.audio.then_some(req.audio),
            frames,
            seed,
        };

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
        tokio::spawn(async move { me.send(&session_id, &gen_id, access, ask).await });
        Ok((session, generation))
    }

    async fn send(self: &Arc<Self>, session: &str, gen: &str, access: Access, ask: jobs::Ask) {
        let (status, error, task) = match jobs::send(&self.client, &access, &ask).await {
            Sent::Task(id) => ("queued", None, Some(id)),
            Sent::No(why) => ("error", Some(why), None),
            Sent::Unsure(why) => ("unsure", Some(why), None),
        };
        let go_on = task.is_some();
        self.set(session, gen, |g| {
            g.status = status.into();
            g.error = error;
            g.task = task;
            g.can_cancel = jobs::can_cancel(access.host.api, status);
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
            let access = (self.lookup)(&g.provider);
            let api = access.as_ref().ok().map(|a| a.host.api);
            let seen = match access {
                Err(e) => Err(e),
                Ok(a) => match jobs::look(&self.client, &a, &task).await {
                    Ok(Seen::Done { film, took_ms, cost }) => match self.fetch(session, gen, &a, film).await {
                        Ok(path) => {
                            self.finish(session, &g, &path, took_ms, cost);
                            return;
                        }
                        // The provider has it no more.
                        Err(e) if e.root_cause().downcast_ref::<reqwest::Error>().and_then(|e| e.status()).is_some_and(|c| c.as_u16() == 410) => Ok(Seen::Unknown),
                        Err(e) => Err(e),
                    },
                    other => other,
                },
            };
            let old = chrono::DateTime::parse_from_rfc3339(&g.created_at).is_ok_and(|t| chrono::Utc::now().signed_duration_since(t).num_hours() >= KEPT_HOURS);
            let mut new = g.clone();
            new.trouble = None;
            match seen {
                Ok(Seen::Queued) => new.status = "queued".into(),
                Ok(Seen::Running { progress }) => {
                    new.status = "running".into();
                    new.progress = progress;
                }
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
            new.can_cancel = api.map_or(g.can_cancel, |api| jobs::can_cancel(api, &new.status));
            misses = if new.trouble.is_some() { misses + 1 } else { 0 };
            let ended = !active(&new.status);
            if (&new.status, &new.trouble, new.progress, new.can_cancel) != (&g.status, &g.trouble, g.progress, g.can_cancel) {
                let there = self.set(session, gen, |x| {
                    // Not over what was called off in the meantime.
                    if active(&x.status) {
                        (x.status, x.trouble, x.error) = (new.status, new.trouble, new.error);
                        (x.progress, x.can_cancel) = (new.progress, new.can_cancel);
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

    /// Puts the finished video beside its session, whole or not at all.
    async fn fetch(&self, session: &str, gen: &str, access: &Access, film: Film) -> anyhow::Result<String> {
        let dir = session_dir(session)?;
        let part = dir.join(format!(".{gen}.part"));
        let got = async {
            let mut f = tokio::fs::File::create(&part).await?;
            match film {
                Film::Is(bytes) => f.write_all(&bytes).await?,
                Film::At(url) => {
                    let mut body = access.host.get(&self.client, &access.key, &url).await?.bytes_stream();
                    while let Some(b) = body.next().await {
                        f.write_all(&b.map_err(reqwest::Error::without_url)?).await?;
                    }
                }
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

    fn finish(&self, session: &str, was: &Generation, path: &str, took_ms: Option<u64>, cost: Option<f64>) {
        let info = mp4(Path::new(path));
        let since = chrono::DateTime::parse_from_rfc3339(&was.created_at).ok().map(|t| chrono::Utc::now().signed_duration_since(t).num_milliseconds().max(0) as u64);
        let there = self.set(session, &was.id, |g| {
            g.status = "done".into();
            (g.trouble, g.progress, g.can_cancel, g.cost) = (None, None, false, cost);
            g.images = vec![path.to_string()];
            g.dims = info.iter().map(|i| [i.width, i.height]).collect();
            g.elapsed_ms = took_ms.or(since).unwrap_or(0);
        });
        if !there {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Calls off a job, where the provider lets one: most only before it
    /// begins. One that ran may be billed in part, and says so (`error`:
    /// "may_be_billed").
    pub async fn cancel(&self, session: &str, gen: &str) -> anyhow::Result<Generation> {
        let g = load(session)?.generations.into_iter().find(|g| g.id == gen).context("no such video")?;
        let a = (self.lookup)(&g.provider)?;
        let task = g.task.clone().filter(|_| jobs::can_cancel(a.host.api, &g.status)).context("already_running")?;
        jobs::cancel(&self.client, &a, &task).await?;
        self.set(session, gen, |x| {
            if active(&x.status) {
                x.error = (a.host.api != Api::DashScope).then(|| "may_be_billed".into());
                x.status = "canceled".into();
                (x.trouble, x.progress, x.can_cancel) = (None, None, false);
            }
        });
        change(session, gen, |_| {})?.context("no such video")
    }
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
            assert!(m.tiers.iter().any(|t| t.id == m.tier) && m.seconds.between.is_none_or(|b| b > m.seconds.min) && (m.seconds.min..=m.seconds.max).contains(&m.seconds.start), "{}", m.name);
        }
        let of = |m: &str| listed(Api::DashScope, m);
        assert_eq!(of("wan3.0-video").unwrap().name, "Wan 3.0 Video");
        assert_eq!(of("wan3.0-video-prime").unwrap().name, "Wan 3.0 Video Prime");
        assert!(of("wan3.0-video-2027-01-05").is_some() && of("wan2.7-image").is_none() && of("wan3.0-video-edit").is_none());
        assert!(of("gemini-omni-1.2-flash").is_none() && listed(Api::Gemini, "gemini-omni-1.2-flash").is_some_and(|c| c.loud && !c.audio));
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

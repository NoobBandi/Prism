//! Image generation and the on-disk image library.
//!
//! Generation goes to the API a provider is declared to have ([`host`]):
//! DashScope, OpenRouter, OpenAI or Gemini ([`send`]). Each answers when the
//! images are made, with the images or temporary URLs; they are kept right away
//! in `$PRISM_HOME/images/<session>/`.
//! A session is a sequence of generations (prompt → 1–4 images), so a later
//! prompt can refine an earlier image by passing it as a reference.
//!
//! Verified against the DashScope Token Plan endpoint (2026-11-30):
//! `POST {host}/api/v1/services/aigc/multimodal-generation/generation` with
//! `input.messages[0].content = [{image?}, {text}]` and `parameters {n, size}`;
//! `n` up to 4, sizes like `1024*1024` / `1280*720`; a data-URL reference image
//! edits it. The OpenAI-style `/images/generations` route is not served there.
//! What each model takes besides (references, resolutions, a seed) is in [`caps`].
//!
//! A request can't be taken back: it is finished and billed even when nobody
//! waits, so nothing here sends one twice.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub mod caps;
pub mod catalog;
pub mod files;
pub mod host;
pub mod icon;
mod jobs;
mod send;
pub mod video;

use anyhow::{anyhow, bail, Context};
use prism_config::ProviderConfig;
use prism_protocol::ModelInfo;
use serde::{Deserialize, Serialize};

/// One prompt and its images (or its video, see [`video`]).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Generation {
    pub id: String,
    /// "video"; absent: pictures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    pub size: String,
    pub n: u32,
    /// Absolute path of the reference image, when this was an edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    /// Absolute paths of the reference images, in the order the prompt counts
    /// them. (`reference` is how one was kept before there could be several.)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<String>,
    /// The resolution ("2K") and shape ("3:4", "auto") asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ratio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub negative: Option<String>,
    /// How much work was asked for ("high"); absent: the usual.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    /// US dollars, by what the provider said it used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    /// A video's length, and whether it has sound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<bool>,
    /// The provider's name for the job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// Why the job can't be looked at just now (it is tried again).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trouble: Option<String>,
    /// How far a video is (percent), where the provider says it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    /// Whether a video could be called off now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_cancel: bool,
    /// Width and height of each image.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dims: Vec<[u32; 2]>,
    /// The images among these the person starred.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub starred: Vec<String>,
    pub created_at: String,
    /// "done" | "error"; a video has more, see [`video`]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Set when these were drawn as a group's icon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<icon::IconFor>,
    /// Absolute paths of the saved images.
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageSession {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub generations: Vec<Generation>,
}

/// Sidebar row for an image session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageSummary {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub image_count: usize,
    /// Videos being made.
    #[serde(default)]
    pub running: usize,
    /// Latest image (absolute path), for the thumbnail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

pub fn root() -> PathBuf {
    prism_config::prism_home().join("images")
}

fn session_dir(id: &str) -> anyhow::Result<PathBuf> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        bail!("invalid image session id");
    }
    Ok(root().join(id))
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Whether `p` lies inside the image library (guards file reads/exports).
pub fn in_library(p: &Path) -> bool {
    match (p.canonicalize(), root().canonicalize()) {
        (Ok(p), Ok(r)) => p.starts_with(r),
        _ => false,
    }
}

pub fn load(id: &str) -> anyhow::Result<ImageSession> {
    let path = session_dir(id)?.join("session.json");
    let text =
        std::fs::read_to_string(&path).with_context(|| format!("image session {id} not found"))?;
    Ok(serde_json::from_str(&text)?)
}

/// Sessions are read, changed and written whole: one change at a time.
fn writing() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn save(s: &ImageSession) -> anyhow::Result<()> {
    let dir = session_dir(&s.id)?;
    std::fs::create_dir_all(&dir)?;
    let tmp = dir.join("session.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s)?)?;
    std::fs::rename(tmp, dir.join("session.json"))?;
    Ok(())
}

pub fn list() -> Vec<ImageSummary> {
    let Ok(rd) = std::fs::read_dir(root()) else {
        return vec![];
    };
    let mut out: Vec<ImageSummary> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| load(&e.file_name().to_string_lossy()).ok())
        .map(|s| {
            let cover = s
                .generations
                .iter()
                .rev()
                .flat_map(|g| g.images.last())
                .next()
                .cloned();
            ImageSummary {
                image_count: s.generations.iter().map(|g| g.images.len()).sum(),
                running: s.generations.iter().filter(|g| video::active(&g.status)).count(),
                model: s.generations.last().map(|g| g.model.clone()),
                id: s.id,
                title: s.title,
                created_at: s.created_at,
                updated_at: s.updated_at,
                cover,
            }
        })
        .collect();
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    out
}

pub fn delete(id: &str) -> anyhow::Result<()> {
    let _w = writing();
    let dir = session_dir(id)?;
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    sweep();
    Ok(())
}

fn sessions() -> Vec<ImageSession> {
    std::fs::read_dir(root())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| load(&e.file_name().to_string_lossy()).ok())
        .collect()
}

fn sweep() {
    let used = sessions().iter().flat_map(|s| &s.generations).flat_map(|g| g.references.iter().chain(&g.reference)).map(PathBuf::from).collect();
    files::sweep_references(&used);
}

/// One generation on the page of all works, with where it was made.
#[derive(Debug, Clone, Serialize)]
pub struct Work {
    pub session_id: String,
    pub session_title: String,
    #[serde(flatten)]
    pub generation: Generation,
}

/// Everything that was generated, newest first.
pub fn library() -> Vec<Work> {
    let mut out: Vec<Work> = sessions()
        .into_iter()
        .flat_map(|s| {
            let (id, title) = (s.id, s.title);
            s.generations.into_iter().filter(|g| !g.images.is_empty()).map(move |generation| Work { session_id: id.clone(), session_title: title.clone(), generation }).collect::<Vec<_>>()
        })
        .collect();
    out.sort_by(|a, b| b.generation.created_at.cmp(&a.generation.created_at));
    out
}

/// Star images, or take their stars away. How many were found.
pub fn star(paths: &[String], on: bool) -> anyhow::Result<usize> {
    let _w = writing();
    let mut found = 0;
    for mut s in sessions() {
        let mut changed = false;
        for g in &mut s.generations {
            for p in paths.iter().filter(|p| g.images.contains(p)) {
                found += 1;
                changed |= on != g.starred.contains(p);
                g.starred.retain(|x| x != p);
                if on {
                    g.starred.push(p.clone());
                }
            }
        }
        if changed {
            save(&s)?;
        }
    }
    Ok(found)
}

/// Delete images. A generation goes with its last image, a session with its
/// last generation; only files a session lists are touched. How many went.
pub fn remove(paths: &[String]) -> anyhow::Result<usize> {
    let _w = writing();
    let mut gone = 0;
    for mut s in sessions() {
        let mut files = Vec::new();
        for g in &mut s.generations {
            // (A video being made has none yet, and stays.)
            let keep: Vec<bool> = g.images.iter().map(|p| !paths.contains(p)).collect();
            if keep.iter().all(|k| *k) {
                continue;
            }
            files.extend(g.images.iter().zip(&keep).filter(|(_, k)| !**k).map(|(p, _)| p.clone()));
            let mut i = 0..;
            g.dims.retain(|_| keep.get(i.next().unwrap_or(0)).copied().unwrap_or(true));
            g.images.retain(|p| !paths.contains(p));
            g.starred.retain(|p| !paths.contains(p));
        }
        if files.is_empty() {
            continue;
        }
        s.generations.retain(|g| !g.images.is_empty() || g.status != "done");
        // The record first: a file that can't be removed is only left over.
        if s.generations.iter().all(|g| g.images.is_empty() && !video::active(&g.status)) {
            std::fs::remove_dir_all(session_dir(&s.id)?)?;
        } else {
            save(&s)?;
        }
        gone += files.len();
        for f in files.iter().map(Path::new).filter(|f| in_library(f)) {
            files::remove(f);
        }
    }
    sweep();
    Ok(gone)
}

/// Copy a library image into `dest_dir` (e.g. the project's `assets/generated`).
pub fn export(path: &str, dest_dir: &Path) -> anyhow::Result<PathBuf> {
    export_as(path, dest_dir, None)
}

/// Copies a library image into `dest_dir`, optionally under a friendly stem
/// (e.g. the prompt), never overwriting an existing file.
pub fn export_as(path: &str, dest_dir: &Path, stem: Option<&str>) -> anyhow::Result<PathBuf> {
    let src = Path::new(path);
    if !in_library(src) {
        bail!("not an image from the library");
    }
    std::fs::create_dir_all(dest_dir)?;
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_else(|| "png".into());
    let stem = stem
        .map(safe_stem)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            src.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    let mut dest = dest_dir.join(format!("{stem}.{ext}"));
    let mut i = 2;
    while dest.exists() {
        dest = dest_dir.join(format!("{stem}-{i}.{ext}"));
        i += 1;
    }
    std::fs::copy(src, &dest)?;
    Ok(dest)
}

/// Saves a library image straight into the user's Downloads folder (unique name).
pub fn download(path: &str, name: Option<&str>) -> anyhow::Result<PathBuf> {
    let dir = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .ok_or_else(|| anyhow!("no Downloads folder"))?;
    export_as(path, &dir, name)
}

/// A filename-safe stem: no path separators or reserved characters, ≤ 40 chars.
fn safe_stem(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| {
            if c.is_control() || r#"/\:*?"<>|"#.contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let squashed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    squashed
        .chars()
        .take(40)
        .collect::<String>()
        .trim()
        .trim_start_matches('.')
        .to_string()
}

/// Puts a library image on the system clipboard as image data (native, so it
/// works without a browser user-gesture). macOS only for now; other platforms
/// return an error and the UI falls back to the web clipboard.
pub fn copy_to_clipboard(path: &str) -> anyhow::Result<()> {
    let src = Path::new(path);
    if !in_library(src) || video::is_video(src) {
        bail!("not an image from the library");
    }
    #[cfg(target_os = "macos")]
    {
        let class = match mime_of(src) {
            "image/jpeg" => "JPEG",
            "image/gif" => "GIFf",
            _ => "PNGf",
        };
        // The path travels as argv, never spliced into the script.
        let out = std::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg("on run argv")
            .arg("-e")
            .arg(format!(
                "set the clipboard to (read (POSIX file (item 1 of argv)) as «class {class}»)"
            ))
            .arg("-e")
            .arg("end run")
            .arg(src.canonicalize()?)
            .output()?;
        if !out.status.success() {
            bail!("clipboard: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        bail!("native image clipboard is not supported on this platform")
    }
}

fn mime_of(p: &Path) -> &'static str {
    match p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("mp4") => "video/mp4",
        _ => "image/png",
    }
}

/// Message shown when a provider has no image generation capability.
pub const UNSUPPORTED_MESSAGE: &str =
    "This provider does not support image generation. Qwen (DashScope), OpenRouter, OpenAI and Google Gemini do.";

/// What `model` takes at this host.
pub async fn takes(host: &host::Host, model: &str) -> caps::Caps {
    let mut c = None;
    if host.api == host::Api::OpenRouter {
        c = catalog::pictures(host).await.iter().find(|e| e.id == model).map(|e| e.caps.clone());
    }
    let mut c = c.unwrap_or_else(|| caps::of(host.api, model));
    if host.priced() != Some(true) {
        c.usd_tokens = None;
        c.tiers.iter_mut().for_each(|t| t.usd = None);
    }
    c
}

/// A model of a provider's that makes pictures or videos.
#[derive(Serialize)]
pub struct Model<C> {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Whose it is, where the provider has many makers' models.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maker: Option<String>,
    pub caps: C,
}

/// The picture models at a host. `listed`: what the provider's own list says
/// (not needed for OpenRouter, which has one of its own for these).
pub async fn models(host: &host::Host, listed: &[ModelInfo]) -> Vec<Model<caps::Caps>> {
    if host.api == host::Api::OpenRouter {
        return catalog::pictures(host).await.iter().map(|e| Model { id: e.id.clone(), name: Some(e.name.clone()), maker: Some(e.maker.clone()), caps: e.caps.clone() }).collect();
    }
    let mut out = Vec::new();
    for m in listed {
        let caps = takes(host, &m.id).await;
        // The catalog says what a model makes; one it doesn't know yet, our own table.
        let ours = match host.api {
            // Its older ones are asked in other ways; a dated one is the same again.
            host::Api::OpenAi => m.id.starts_with("gpt-image-") && !m.id.starts_with("gpt-image-1") && !dated(&m.id).is_some_and(|a| listed.iter().any(|x| x.id == a)),
            host::Api::Gemini => caps.known || m.outputs_image == Some(true) && !video::known(host.api, &m.id),
            _ => m.outputs_image.unwrap_or(caps.known),
        };
        if ours {
            out.push(Model { id: m.id.clone(), name: m.name.clone(), maker: None, caps });
        }
    }
    out
}

/// Whether Prism's own tables have `model` as one that makes pictures or videos.
pub fn makes(api: host::Api, model: &str) -> bool {
    caps::listed(api, model).is_some() || video::known(api, model)
}

/// "x-2026-09-08" → "x".
fn dated(id: &str) -> Option<&str> {
    let at = id.len().checked_sub(11)?;
    let tail = id.get(at..)?;
    chrono::NaiveDate::parse_from_str(tail, "-%Y-%m-%d").ok().map(|_| &id[..at])
}

/// The video models at a host.
pub async fn video_models(host: &host::Host, listed: &[ModelInfo]) -> Vec<Model<video::Caps>> {
    if host.api == host::Api::OpenRouter {
        return catalog::videos(host).await.iter().map(|e| Model { id: e.id.clone(), name: Some(e.name.clone()), maker: Some(e.maker.clone()), caps: e.caps.clone() }).collect();
    }
    let mut out = Vec::new();
    for m in listed {
        if let Some(caps) = video::takes(host, &m.id).await {
            out.push(Model { id: m.id.clone(), name: Some(caps.name.clone()), maker: None, caps });
        }
    }
    out
}

pub struct GenerateRequest<'a> {
    pub session_id: Option<&'a str>,
    pub provider_id: &'a str,
    pub provider: &'a ProviderConfig,
    pub api_key: Option<String>,
    pub model: &'a str,
    pub prompt: &'a str,
    pub size: Size<'a>,
    pub n: u32,
    pub references: &'a [String],
    pub seed: Option<i64>,
    pub negative: Option<&'a str>,
    pub quality: Option<&'a str>,
    /// The caller checked `references` itself (a group's image member passes
    /// a file of the work folder); otherwise they must be library images.
    pub trusted_references: bool,
    /// These are drawn as a group's icon.
    pub icon: Option<icon::IconFor>,
}

#[derive(Clone, Copy)]
pub enum Size<'a> {
    /// As the API takes it ("1024*1024").
    Exact(&'a str),
    /// A resolution and a shape the model has (see [`caps`]).
    Of { tier: &'a str, ratio: &'a str },
}

/// The session named, one to be made under that name, or a new one.
fn session_for(id: Option<&str>) -> anyhow::Result<String> {
    Ok(match id {
        Some(id) if session_dir(id)?.join("session.json").exists() || uuid::Uuid::parse_str(id).is_ok() => id.to_string(),
        Some(id) => bail!("image session {id} not found"),
        None => uuid::Uuid::new_v4().to_string(),
    })
}

/// Adds a generation to its session, which is made with its first.
fn append(session_id: &str, generation: &Generation) -> anyhow::Result<ImageSession> {
    // Read only now: another generation of this session may have ended meanwhile.
    let _w = writing();
    let title: String = generation.prompt.trim().chars().take(48).collect();
    let mut session = load(session_id).unwrap_or_else(|_| ImageSession {
        id: session_id.to_string(),
        title: title.clone(),
        created_at: generation.created_at.clone(),
        updated_at: String::new(),
        generations: vec![],
    });
    session.updated_at = now();
    // In the order they were asked for, whichever ends first.
    let at = session.generations.iter().rposition(|g| g.created_at <= generation.created_at).map_or(0, |i| i + 1);
    session.generations.insert(at, generation.clone());
    if at == 0 {
        session.title = title;
    }
    save(&session)?;
    Ok(session)
}

/// Changes a generation where it is; `None` when it is gone.
fn change(session_id: &str, id: &str, f: impl FnOnce(&mut Generation)) -> anyhow::Result<Option<Generation>> {
    let _w = writing();
    if !session_dir(session_id)?.join("session.json").exists() {
        return Ok(None);
    }
    let mut s = load(session_id)?;
    let Some(g) = s.generations.iter_mut().find(|g| g.id == id) else { return Ok(None) };
    let was = g.clone();
    f(g);
    let now_is = g.clone();
    if now_is != was {
        if now_is.status == "done" {
            s.updated_at = now();
        }
        save(&s)?;
    }
    Ok(Some(now_is))
}

/// Generate images, save them, and append the generation to its session
/// (a new session when `session_id` is None or names none yet, so several can
/// be sent into a new one). API failures are recorded as an "error" generation
/// rather than returned as `Err`, so they show in history.
pub async fn generate(req: GenerateRequest<'_>) -> anyhow::Result<(ImageSession, Generation)> {
    let session_id = session_for(req.session_id)?;
    let created = now();
    let gen_id = uuid::Uuid::new_v4().to_string();
    let started = Instant::now();
    let at = host::of(req.provider);
    let limits = match &at {
        Some(h) => takes(h, req.model).await,
        None => caps::Caps::default(),
    };
    // Only DashScope is given a size as it comes; elsewhere it stands for the
    // tier and shape nearest to it.
    let near;
    let wish = match req.size {
        Size::Exact(s) if at.as_ref().is_some_and(|h| h.api != host::Api::DashScope) => {
            near = limits.nearest(s);
            Size::Of { tier: &near.0, ratio: &near.1 }
        }
        other => other,
    };
    let size = match wish {
        Size::Exact(s) => Ok(Some(s.to_string()).filter(|s| !s.is_empty())),
        Size::Of { tier, ratio } => limits.size(tier, ratio, !req.references.is_empty()),
    };
    let sent = size.as_ref().ok().cloned().flatten().unwrap_or_default();
    let quality = req.quality.filter(|q| limits.quality.iter().any(|x| x == q));
    let ratio = if let Size::Of { ratio, .. } = wish { ratio } else { "auto" };
    let result = match (at, size) {
        (None, _) => Err(anyhow!(UNSUPPORTED_MESSAGE)),
        (_, Err(e)) => Err(e),
        (Some(h), Ok(size)) => call_and_keep(&req, &h, &limits, size, ratio, quality, &session_id, &gen_id).await,
    };
    let mut generation = Generation {
        id: gen_id,
        prompt: req.prompt.to_string(),
        provider: req.provider_id.to_string(),
        model: req.model.to_string(),
        size: sent,
        n: req.n.clamp(1, limits.count.max(1)),
        references: req.references.to_vec(),
        seed: req.seed.filter(|_| limits.seed),
        negative: negative(&req, &limits),
        quality: quality.filter(|q| *q != "auto").map(str::to_string),
        created_at: created,
        icon: req.icon.clone(),
        status: "done".into(),
        ..Default::default()
    };
    if let Size::Of { tier, ratio } = wish {
        generation.tier = Some(tier.to_string()).filter(|t| !t.is_empty());
        generation.ratio = Some(ratio.to_string());
    }
    match result {
        Ok(k) => {
            generation.images = k.paths;
            generation.dims = k.dims;
            generation.cost = k.cost;
        }
        Err(e) => {
            generation.status = "error".into();
            generation.error = Some(format!("{e:#}"));
        }
    }
    generation.elapsed_ms = started.elapsed().as_millis() as u64;
    let session = append(&session_id, &generation)?;
    Ok((session, generation))
}

/// What to avoid, where the model takes it and as long as it may be.
fn negative(req: &GenerateRequest<'_>, limits: &caps::Caps) -> Option<String> {
    let s: String = req.negative?.trim().chars().take(limits.negative as usize).collect();
    (!s.is_empty()).then_some(s)
}

struct Keepsake {
    paths: Vec<String>,
    dims: Vec<[u32; 2]>,
    cost: Option<f64>,
}

#[allow(clippy::too_many_arguments)]
async fn call_and_keep(
    req: &GenerateRequest<'_>,
    host: &host::Host,
    limits: &caps::Caps,
    size: Option<String>,
    ratio: &str,
    quality: Option<&str>,
    session_id: &str,
    gen_id: &str,
) -> anyhow::Result<Keepsake> {
    let key = req
        .api_key
        .clone()
        .filter(|k| !k.is_empty())
        .ok_or_else(|| anyhow!("no API key for provider {}", req.provider_id))?;
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        bail!("empty prompt");
    }
    let (count, max) = (req.references.len(), limits.refs.max as usize);
    if limits.known && (count > max || count < limits.refs.min as usize) {
        bail!("{} takes {} to {max} reference images, not {count}", req.model, limits.refs.min);
    }
    if !req.trusted_references && req.references.iter().any(|r| !in_library(Path::new(r))) {
        bail!("reference image must come from the image library");
    }
    // Only DashScope refuses transparent pictures.
    let (paths, mb, clear) = (req.references.to_vec(), limits.refs.mb, host.api != host::Api::DashScope);
    // Reading and re-encoding pictures is work for a thread of its own.
    let refs = tokio::task::spawn_blocking(move || files::for_request(&paths.iter().map(Path::new).collect::<Vec<_>>(), mb, clear)).await??;
    let client = reqwest::Client::builder()
        // Several large pictures take minutes, and giving up doesn't save the money.
        .timeout(Duration::from_secs(600))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let answer = send::ask(
        &client,
        host,
        &key,
        send::Ask {
            model: req.model,
            prompt,
            caps: limits,
            n: req.n.clamp(1, limits.count),
            size,
            ratio,
            refs,
            seed: req.seed.filter(|_| limits.seed).map(|s| s.clamp(0, i64::from(i32::MAX))),
            negative: negative(req, limits),
            quality,
        },
    )
    .await?;
    let dir = session_dir(session_id)?;
    std::fs::create_dir_all(&dir)?;
    let mut kept = Keepsake { paths: vec![], dims: vec![], cost: answer.cost };
    let mut failed = None;
    let results = futures::future::join_all(answer.pictures.into_iter().map(|p| async {
        let bytes = match p {
            send::Picture::At(url) => send::download(&client, host, &key, &url).await?,
            send::Picture::Is(bytes) => bytes,
        };
        let ext = files::extension(&bytes)?;
        Ok::<_, anyhow::Error>((bytes, ext))
    }))
    .await;
    for (i, got) in results.into_iter().enumerate() {
        match got {
            Ok((bytes, ext)) => {
                let path = dir.join(format!("{}-{}.{ext}", &gen_id[..8], i + 1));
                std::fs::write(&path, &bytes)?;
                let (w, h) = files::dimensions(&bytes).unwrap_or((0, 0));
                kept.dims.push([w, h]);
                kept.paths.push(path.to_string_lossy().into_owned());
            }
            Err(e) => failed = Some(e),
        }
    }
    // The pictures that did arrive are paid for: keep them.
    match failed {
        Some(e) if kept.paths.is_empty() => Err(e),
        _ => Ok(kept),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_ids_are_validated() {
        assert!(session_dir("../etc").is_err());
        assert!(session_dir("").is_err());
        assert!(session_dir("0b6c2d0e-1f2a-4b3c-9d8e-7f6a5b4c3d2e").is_ok());
    }
}

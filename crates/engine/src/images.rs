//! Image generation and the on-disk image library.
//!
//! Generation goes through DashScope's multimodal-generation API (Wan / Qwen
//! Image models), which answers synchronously with temporary image URLs; the
//! images are downloaded right away into `$PRISM_HOME/images/<session>/`.
//! A session is a sequence of generations (prompt → 1–4 images), so a later
//! prompt can refine an earlier image by passing it as a reference.
//!
//! Verified against the DashScope Token Plan endpoint (2026-11-30):
//! `POST {host}/api/v1/services/aigc/multimodal-generation/generation` with
//! `input.messages[0].content = [{image?}, {text}]` and `parameters {n, size}`;
//! `n` up to 4, sizes like `1024*1024` / `1280*720`; a data-URL reference image
//! edits it. The OpenAI-style `/images/generations` route is not served there.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context};
use base64::Engine as _;
use prism_config::ProviderConfig;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// One prompt and its images.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Generation {
    pub id: String,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    pub size: String,
    pub n: u32,
    /// Absolute path of the reference image, when this was an edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    pub created_at: String,
    /// "done" | "error"
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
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
    let dir = session_dir(id)?;
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    Ok(())
}

/// `data:` URL of a library image (the UI cannot read files directly).
pub fn data_url(path: &str) -> anyhow::Result<String> {
    let p = Path::new(path);
    if !in_library(p) {
        bail!("not an image from the library");
    }
    let bytes = std::fs::read(p)?;
    Ok(format!(
        "data:{};base64,{}",
        mime_of(p),
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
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
    if !in_library(src) {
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
        _ => "image/png",
    }
}

/// `scheme://host[:port]` of a base URL.
fn origin_of(base_url: &str) -> Option<String> {
    let u = base_url.trim();
    let (scheme, rest) = u.split_once("://")?;
    let host = rest.split('/').next().filter(|h| !h.is_empty())?;
    Some(format!("{scheme}://{host}"))
}

/// Message shown when a provider has no image generation capability.
pub const UNSUPPORTED_MESSAGE: &str =
    "This provider does not support image generation. Currently only Qwen (DashScope) does.";

/// Native image API origin for a provider that declares the `dashscope`
/// image capability (preset or `image_generation = "dashscope"` in config).
/// The host is never sniffed.
pub fn dashscope_origin(provider: &ProviderConfig) -> Option<String> {
    if provider.effective_image_generation().as_deref() != Some("dashscope") {
        return None;
    }
    origin_of(&provider.base_url)
}

pub struct GenerateRequest<'a> {
    pub session_id: Option<&'a str>,
    pub provider_id: &'a str,
    pub provider: &'a ProviderConfig,
    pub api_key: Option<String>,
    pub model: &'a str,
    pub prompt: &'a str,
    pub size: &'a str,
    pub n: u32,
    pub reference: Option<&'a str>,
    /// The caller checked `reference` itself (a group's image member passes
    /// a file of the work folder); otherwise it must be a library image.
    pub trusted_reference: bool,
}

/// Generate images, save them, and append the generation to its session
/// (a new session when `session_id` is None). API failures are recorded as an
/// "error" generation rather than returned as `Err`, so they show in history.
pub async fn generate(req: GenerateRequest<'_>) -> anyhow::Result<(ImageSession, Generation)> {
    let mut session = match req.session_id {
        Some(id) => load(id)?,
        None => {
            let t = now();
            let title: String = req.prompt.trim().chars().take(48).collect();
            ImageSession {
                id: uuid::Uuid::new_v4().to_string(),
                title,
                created_at: t.clone(),
                updated_at: t,
                generations: vec![],
            }
        }
    };
    let gen_id = uuid::Uuid::new_v4().to_string();
    let started = Instant::now();
    let result = call_and_download(&req, &session.id, &gen_id).await;
    let mut generation = Generation {
        id: gen_id,
        prompt: req.prompt.to_string(),
        provider: req.provider_id.to_string(),
        model: req.model.to_string(),
        size: req.size.to_string(),
        n: req.n,
        reference: req.reference.map(str::to_string),
        created_at: now(),
        status: "done".into(),
        error: None,
        images: vec![],
        elapsed_ms: 0,
    };
    match result {
        Ok(paths) => generation.images = paths,
        Err(e) => {
            generation.status = "error".into();
            generation.error = Some(format!("{e:#}"));
        }
    }
    generation.elapsed_ms = started.elapsed().as_millis() as u64;
    session.updated_at = now();
    session.generations.push(generation.clone());
    save(&session)?;
    Ok((session, generation))
}

async fn call_and_download(
    req: &GenerateRequest<'_>,
    session_id: &str,
    gen_id: &str,
) -> anyhow::Result<Vec<String>> {
    let origin = dashscope_origin(req.provider).ok_or_else(|| anyhow!(UNSUPPORTED_MESSAGE))?;
    let key = req
        .api_key
        .clone()
        .filter(|k| !k.is_empty())
        .ok_or_else(|| anyhow!("no API key for provider {}", req.provider_id))?;
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        bail!("empty prompt");
    }
    let mut content = vec![];
    if let Some(r) = req.reference {
        let p = Path::new(r);
        if !req.trusted_reference && !in_library(p) {
            bail!("reference image must come from the image library");
        }
        let bytes = std::fs::read(p)?;
        content.push(json!({"image": format!("data:{};base64,{}", mime_of(p), base64::engine::general_purpose::STANDARD.encode(bytes))}));
    }
    content.push(json!({"text": prompt}));
    let mut params = json!({"n": req.n.clamp(1, 4)});
    if !req.size.is_empty() {
        params["size"] = json!(req.size);
    }
    let body = json!({"model": req.model, "input": {"messages": [{"role": "user", "content": content}]}, "parameters": params});
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(240))
        .build()?;
    let resp = client
        .post(format!(
            "{origin}/api/v1/services/aigc/multimodal-generation/generation"
        ))
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .context("image request failed")?;
    let status = resp.status();
    let v: Value = resp.json().await.context("image response was not JSON")?;
    if !status.is_success() || v.get("code").is_some_and(|c| !c.is_null() && c != "") {
        let msg = v
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("unknown error");
        let code = v.get("code").and_then(|m| m.as_str()).unwrap_or("");
        bail!("{} {code}: {msg}", status.as_u16());
    }
    let urls: Vec<String> = v
        .pointer("/output/choices")
        .and_then(|c| c.as_array())
        .into_iter()
        .flatten()
        .flat_map(|c| {
            c.pointer("/message/content")
                .and_then(|x| x.as_array())
                .cloned()
                .unwrap_or_default()
        })
        .filter_map(|it| it.get("image").and_then(|i| i.as_str()).map(str::to_string))
        .collect();
    if urls.is_empty() {
        bail!("the model returned no images");
    }
    let dir = session_dir(session_id)?;
    std::fs::create_dir_all(&dir)?;
    let mut saved = vec![];
    for (i, url) in urls.iter().enumerate() {
        let r = client
            .get(url)
            .send()
            .await
            .context("downloading image")?
            .error_for_status()?;
        let ext = match r
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
        {
            Some(ct) if ct.contains("jpeg") => "jpg",
            Some(ct) if ct.contains("webp") => "webp",
            _ => "png",
        };
        let bytes = r.bytes().await?;
        let path = dir.join(format!("{}-{}.{ext}", &gen_id[..8], i + 1));
        std::fs::write(&path, &bytes)?;
        saved.push(path.to_string_lossy().into_owned());
    }
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_capability_is_declared_not_sniffed() {
        let pc = |preset: Option<&str>, url: &str, cap: Option<&str>| ProviderConfig {
            preset: preset.map(str::to_string),
            base_url: url.into(),
            image_generation: cap.map(str::to_string),
            ..Default::default()
        };
        // Qwen preset declares the capability.
        assert_eq!(
            dashscope_origin(&pc(
                Some("qwen"),
                "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
                None
            ))
            .as_deref(),
            Some("https://token-plan.ap-southeast-1.maas.aliyuncs.com")
        );
        // A DashScope-looking host without the capability is not enough.
        assert_eq!(
            dashscope_origin(&pc(
                None,
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
                None
            )),
            None
        );
        // Explicit capability on a custom endpoint (e.g. a proxy).
        assert_eq!(
            dashscope_origin(&pc(None, "https://proxy.example.com/v1", Some("dashscope")))
                .as_deref(),
            Some("https://proxy.example.com")
        );
        assert_eq!(
            dashscope_origin(&pc(Some("openai"), "https://api.openai.com/v1", None)),
            None
        );
    }

    #[test]
    fn session_ids_are_validated() {
        assert!(session_dir("../etc").is_err());
        assert!(session_dir("").is_err());
        assert!(session_dir("0b6c2d0e-1f2a-4b3c-9d8e-7f6a5b4c3d2e").is_ok());
    }
}

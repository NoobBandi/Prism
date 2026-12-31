//! Pictures on disk: small previews, reference pictures the person adds, and
//! fitting references into one request.

use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{anyhow, bail, Context};
use base64::Engine as _;
use image::{codecs::jpeg::JpegEncoder, DynamicImage, ImageFormat, ImageReader};

use super::{in_library, mime_of, root, video::is_video};

/// Bytes of reference pictures one request may carry: DashScope's older hosts
/// take 16 MiB, and base64 adds a third.
const REFS_BUDGET: usize = 11 * 1024 * 1024;
/// A picture may not be larger than this once read (a crafted file).
const MAX_PIXELS: u64 = 100_000_000;

fn reader(bytes: &[u8]) -> anyhow::Result<ImageReader<Cursor<&[u8]>>> {
    ImageReader::new(Cursor::new(bytes)).with_guessed_format().context("not a picture")
}

/// Width and height, from the file's head.
pub fn dimensions(bytes: &[u8]) -> anyhow::Result<(u32, u32)> {
    reader(bytes)?.into_dimensions().context("not a picture Prism can read")
}

/// "png", by what the file is.
pub(super) fn extension(bytes: &[u8]) -> anyhow::Result<&'static str> {
    Ok(match reader(bytes)?.format() {
        Some(ImageFormat::Jpeg) => "jpg",
        Some(ImageFormat::Png) => "png",
        Some(ImageFormat::WebP) => "webp",
        Some(ImageFormat::Gif) => "gif",
        _ => bail!("not a picture Prism can read"),
    })
}

fn decode(bytes: &[u8]) -> anyhow::Result<DynamicImage> {
    let (w, h) = dimensions(bytes)?;
    if u64::from(w) * u64::from(h) > MAX_PIXELS {
        bail!("the picture is too large ({w}×{h})");
    }
    reader(bytes)?.decode().context("the picture could not be read")
}

/// JPEG on white, no side longer than `edge`.
fn jpeg(img: &DynamicImage, edge: u32, quality: u8) -> anyhow::Result<Vec<u8>> {
    let small = if img.width().max(img.height()) > edge { img.thumbnail(edge, edge) } else { img.clone() };
    let rgb = if small.color().has_alpha() {
        let mut px = small.to_rgba8();
        for p in px.pixels_mut() {
            let a = u32::from(p.0[3]);
            for c in &mut p.0[..3] {
                *c = ((u32::from(*c) * a + 255 * (255 - a)) / 255) as u8;
            }
        }
        DynamicImage::ImageRgba8(px).to_rgb8()
    } else {
        small.to_rgb8()
    };
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality).encode_image(&rgb)?;
    Ok(out)
}

pub fn data_url_of(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// `data:` URL of a library picture; with `edge`, a preview no larger than
/// that, made once and kept beside the picture.
pub fn data_url(path: &str, edge: Option<u32>) -> anyhow::Result<String> {
    let p = Path::new(path);
    if !in_library(p) {
        bail!("not an image from the library");
    }
    if is_video(p) && edge.is_none() {
        bail!("a video is played from its file");
    }
    let Some(edge) = edge.map(|e| e.clamp(64, 2048)) else {
        return Ok(data_url_of(mime_of(p), &std::fs::read(p)?));
    };
    let dir = p.parent().unwrap_or(p).join(".previews");
    let kept = dir.join(format!("{}-{edge}.jpg", p.file_name().unwrap_or_default().to_string_lossy()));
    if let Ok(b) = std::fs::read(&kept) {
        return Ok(data_url_of("image/jpeg", &b));
    }
    let bytes = if is_video(p) { std::fs::read(poster(p)).map_err(|_| anyhow!("no_poster"))? } else { std::fs::read(p)? };
    let (w, h) = dimensions(&bytes)?;
    if w.max(h) <= edge && bytes.len() < 400_000 {
        return Ok(data_url_of(if is_video(p) { "image/jpeg" } else { mime_of(p) }, &bytes));
    }
    let small = jpeg(&decode(&bytes)?, edge, 85)?;
    // Written aside first: two previews made at once never leave half a file.
    let tmp = dir.join(format!(".{}", uuid::Uuid::new_v4()));
    if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&tmp, &small).is_ok() {
        let _ = std::fs::rename(&tmp, &kept);
    }
    Ok(data_url_of("image/jpeg", &small))
}

fn poster(video: &Path) -> PathBuf {
    video.parent().unwrap_or(video).join(".previews").join(format!("{}-poster.jpg", video.file_name().unwrap_or_default().to_string_lossy()))
}

/// Keeps the picture that stands for a video. Prism has no decoder of its
/// own: the page draws a frame of it once and hands it over.
pub fn set_poster(video: &str, picture: &[u8]) -> anyhow::Result<()> {
    let p = Path::new(video);
    if !in_library(p) || !is_video(p) {
        bail!("not a video from the library");
    }
    let small = jpeg(&decode(picture)?, 1280, 86)?;
    let to = poster(p);
    std::fs::create_dir_all(to.parent().unwrap_or(p))?;
    let tmp = to.with_file_name(format!(".{}", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, small)?;
    std::fs::rename(tmp, to)?;
    Ok(())
}

/// Remove a picture and its previews.
pub(super) fn remove(p: &Path) {
    let _ = std::fs::remove_file(p);
    let name = format!("{}-", p.file_name().unwrap_or_default().to_string_lossy());
    for e in std::fs::read_dir(p.parent().unwrap_or(p).join(".previews")).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(&name) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

pub(super) fn refs_dir() -> PathBuf {
    root().join("refs")
}

/// Keep a picture the person added as a reference: `(path, width, height)`.
/// The same picture added twice is one file.
pub fn add_reference(bytes: &[u8]) -> anyhow::Result<(PathBuf, u32, u32)> {
    let (w, h) = dimensions(bytes)?;
    if w.min(h) < 240 {
        bail!("too_small: {w}×{h}; each side needs at least 240 px");
    }
    if w.max(h) > 8 * w.min(h) {
        bail!("too_narrow: {w}×{h}; no longer than 8 times its width");
    }
    let ext = extension(bytes)?;
    let hash: String = ring::digest::digest(&ring::digest::SHA256, bytes).as_ref()[..16].iter().map(|b| format!("{b:02x}")).collect();
    let dir = refs_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{hash}.{ext}"));
    if !path.exists() {
        let tmp = dir.join(format!(".{}", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(tmp, &path)?;
    }
    Ok((path, w, h))
}

/// Reference files no generation uses any more. A day's grace: one just added
/// may be waiting in the box.
pub(super) fn sweep_references(used: &std::collections::HashSet<PathBuf>) {
    let old = SystemTime::now() - Duration::from_secs(24 * 3600);
    for e in std::fs::read_dir(refs_dir()).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_file() && !used.contains(&p) && e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < old) {
            remove(&p);
        }
    }
}

/// The references as `data:` URLs, in order. A picture goes as it is where it
/// can; one the API doesn't take (transparent unless `clear`, GIF, too heavy) and
/// all of them when together they are too much for a request go as JPEG, smaller
/// if need be.
pub fn for_request(paths: &[&Path], each_mb: u32, clear: bool) -> anyhow::Result<Vec<String>> {
    let each = (each_mb.max(1) as usize) * 1024 * 1024;
    let mut files = Vec::new();
    for p in paths {
        let bytes = std::fs::read(p).with_context(|| format!("the reference image is gone: {}", p.file_name().unwrap_or_default().to_string_lossy()))?;
        let r = reader(&bytes)?;
        let format = r.format().ok_or_else(|| anyhow!("not a picture"))?;
        let mime = match format {
            ImageFormat::Jpeg => "image/jpeg",
            ImageFormat::WebP => "image/webp",
            // Colour types 4 and 6 (byte 25) have an alpha channel; a palette may.
            ImageFormat::Png if clear || matches!(bytes.get(25), Some(0 | 2)) => "image/png",
            _ => "",
        };
        files.push((bytes, mime));
    }
    let total = |f: &[(Vec<u8>, &str)]| f.iter().map(|(b, _)| b.len()).sum::<usize>();
    let heavy = total(&files) > REFS_BUDGET;
    let mut out: Vec<(Vec<u8>, &str)> = Vec::new();
    for (bytes, mime) in &files {
        if heavy || mime.is_empty() || bytes.len() > each {
            out.push((jpeg(&decode(bytes)?, 2048, 90)?, "image/jpeg"));
        } else {
            out.push((bytes.clone(), mime));
        }
    }
    for (edge, quality) in [(1536, 86), (1024, 82)] {
        if total(&out) <= REFS_BUDGET {
            break;
        }
        out = files.iter().map(|(b, _)| Ok((jpeg(&decode(b)?, edge, quality)?, "image/jpeg"))).collect::<anyhow::Result<_>>()?;
    }
    Ok(out.iter().map(|(b, m)| data_url_of(m, b)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    fn bytes(img: impl Into<DynamicImage>, f: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        img.into().write_to(&mut out, f).unwrap();
        out.into_inner()
    }

    /// The kind comes from what a file holds, whatever it is called.
    #[test]
    fn what_a_picture_is() {
        let png = bytes(RgbImage::new(30, 20), ImageFormat::Png);
        assert_eq!((extension(&png).unwrap(), dimensions(&png).unwrap()), ("png", (30, 20)));
        assert_eq!(extension(&bytes(RgbImage::new(3, 2), ImageFormat::Jpeg)).unwrap(), "jpg");
        assert!(extension(b"%PDF-1.7").is_err());
        assert!(dimensions(b"<svg/>").is_err() && decode(&png[..40]).is_err());
    }

    #[test]
    fn what_was_transparent_is_white() {
        let clear = DynamicImage::ImageRgba8(RgbaImage::from_pixel(16, 16, Rgba([255, 0, 0, 0])));
        let px = decode(&jpeg(&clear, 100, 90).unwrap()).unwrap().to_rgb8();
        assert!(px.get_pixel(8, 8).0.iter().all(|c| *c > 250), "{:?}", px.get_pixel(8, 8));
    }

    #[test]
    fn smaller_when_asked_never_larger() {
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(400, 200, Rgb([9, 9, 9])));
        assert_eq!(dimensions(&jpeg(&img, 100, 80).unwrap()).unwrap(), (100, 50));
        assert_eq!(dimensions(&jpeg(&img, 1000, 80).unwrap()).unwrap(), (400, 200));
    }

    #[test]
    fn references_go_as_they_are_where_they_can() {
        let d = tempfile::tempdir().unwrap();
        let file = |name: &str, b: Vec<u8>| {
            let p = d.path().join(name);
            std::fs::write(&p, b).unwrap();
            p
        };
        let plain = file("plain.png", bytes(RgbImage::new(8, 8), ImageFormat::Png));
        let clear = file("clear.png", bytes(RgbaImage::new(8, 8), ImageFormat::Png));
        let kinds = |clear_ok| {
            let urls = for_request(&[&plain, &clear], 10, clear_ok).unwrap();
            urls.iter().map(|u| u.split(';').next().unwrap().to_string()).collect::<Vec<_>>()
        };
        assert_eq!(kinds(true), ["data:image/png", "data:image/png"]);
        assert_eq!(kinds(false), ["data:image/png", "data:image/jpeg"]);
        let e = for_request(&[&d.path().join("gone.png")], 10, true).unwrap_err().to_string();
        assert!(e.contains("reference image is gone") && e.contains("gone.png") && !e.contains(&*d.path().to_string_lossy()), "{e}");
    }
}

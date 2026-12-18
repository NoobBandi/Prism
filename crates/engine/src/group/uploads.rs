//! Files the person attaches in a group's room. The UI sends them the way
//! the chat does (`app/ui/js/attachments.js`): documents as
//! `<attachment name=… type=…>text</attachment>` blocks in the message text,
//! pictures as `Op::UserMessage.images` with a one-line
//! `<attachment name=… type="image" />` marker each. In a group they are also
//! saved under Prism's home (`~/.prism/uploads/<group>/<date>/`, never in the
//! person's project), and the marker or block gets a `path="…"` attribute
//! (absolute), so the lead can pass them on with `assign(files)` and any member
//! can open them: `read_file` may read that folder ([`readable`]).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use prism_protocol::ImageInput;
use regex::Regex;

/// Where uploads go, under Prism's home.
pub const UPLOAD_DIR: &str = "uploads";
/// Most uploads saved from one message (the composer's own cap).
const MAX_UPLOADS: usize = 10;

/// One attachment found in a message.
#[derive(Debug, Clone, PartialEq)]
pub struct Upload {
    pub name: String,
    /// `image`, `pdf`, `docx`, `text`, …
    pub kind: String,
    /// Saved copy (absolute, under the uploads folder), when there is one.
    pub path: Option<String>,
    /// A document's text ('' for a picture).
    pub text: String,
    /// The whole block or marker, as written in the message.
    pub raw: String,
}

impl Upload {
    pub fn is_image(&self) -> bool {
        self.kind == "image"
    }
}

fn block_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<attachment ([^>\n]*?)(/>|>\n((?s:.*?))\n</attachment>)").expect("valid regex"))
}

fn attr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(\w+)="([^"]*)""#).expect("valid regex"))
}

fn unattr(v: &str) -> String {
    v.replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

fn attr(v: &str) -> String {
    v.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;").replace('\n', " ")
}

/// The attachments of `text`, in order.
pub fn parse(text: &str) -> Vec<Upload> {
    if !text.contains("<attachment ") {
        return vec![];
    }
    block_re()
        .captures_iter(text)
        .map(|c| {
            let mut name = String::from("file");
            let mut kind = String::from("text");
            let mut path = None;
            for a in attr_re().captures_iter(&c[1]) {
                match &a[1] {
                    "name" => name = unattr(&a[2]),
                    "type" => kind = unattr(&a[2]),
                    "path" => path = Some(unattr(&a[2])),
                    _ => {}
                }
            }
            Upload { name, kind, path, text: c.get(3).map(|m| m.as_str().to_string()).unwrap_or_default(), raw: c[0].to_string() }
        })
        .collect()
}

/// `text` with each attachment as one short line ("[attached report.pdf: .prism/uploads/…]"),
/// for the room's transcript windows and briefs.
pub fn shorten(text: &str) -> String {
    if !text.contains("<attachment ") {
        return text.to_string();
    }
    let out = block_re().replace_all(text, |c: &regex::Captures| {
        let u = &parse(&c[0])[0];
        let what = if u.is_image() { "picture" } else { "file" };
        match &u.path {
            Some(p) => format!("[attached {what} {}: {p}]", u.name),
            None => format!("[attached {what} {}]", u.name),
        }
    });
    out.trim().to_string()
}

/// The typed words of a message, without its attachments.
pub fn prompt_of(text: &str) -> String {
    block_re().replace_all(text, "").trim().to_string()
}

/// A file name that is safe inside the uploads folder.
fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let clean: String = base.chars().map(|c| if c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c }).collect();
    let clean = clean.trim().trim_start_matches('.').to_string();
    let clean: String = clean.chars().take(120).collect();
    if clean.is_empty() { "file".into() } else { clean }
}

/// A free path for `name` in `dir` ("a.png", "a-2.png", …).
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..).map(|k| dir.join(format!("{stem}-{k}{ext}"))).find(|p| !p.exists()).expect("some free name")
}

fn decode(data: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.decode(data.trim()).ok()
}

/// The uploads folder under Prism's home.
pub fn root(home: &Path) -> PathBuf {
    home.join(UPLOAD_DIR)
}

/// A group's uploads folder: `<home>/uploads/<group id>`.
pub fn group_dir(home: &Path, group_id: &str) -> PathBuf {
    root(home).join(safe_name(group_id))
}

/// A path a file tool may read although it is outside the workspace: a file
/// in the uploads folder of Prism's home (`$PRISM_HOME` or `~/.prism`).
pub fn readable(path: &str) -> Option<PathBuf> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return None;
    }
    let (canon, base) = (p.canonicalize().ok()?, root(&prism_config::prism_home()).canonicalize().ok()?);
    (canon.starts_with(&base) && canon.is_file()).then_some(canon)
}

/// Save the message's attachments into `dir/<date>/` (a group's uploads
/// folder, see [`group_dir`]) and return the text with an absolute `path` on
/// each saved marker or block. Pictures pair
/// with the image markers in order; documents are saved as their text
/// (`report.pdf` → `report.pdf.txt`). Anything that cannot be written keeps
/// its block as it was.
pub fn save(base: &Path, text: &str, images: &[ImageInput], date: &str) -> String {
    let found = parse(text);
    if found.is_empty() || found.iter().any(|u| u.path.is_some()) {
        return text.to_string();
    }
    let dir = base.join(date);
    let mut out = text.to_string();
    let mut pics = images.iter();
    for u in found.iter().take(MAX_UPLOADS) {
        let (bytes, name) = if u.is_image() {
            let Some(img) = pics.next() else { continue };
            let Some(b) = decode(&img.data) else { continue };
            let mut name = safe_name(&u.name);
            let ext = match img.mime.as_str() {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                "image/gif" => "gif",
                _ => "png",
            };
            // A scaled-down picture may have changed format (PNG → JPEG).
            if !name.to_ascii_lowercase().ends_with(&format!(".{ext}")) && !(ext == "jpg" && name.to_ascii_lowercase().ends_with(".jpeg")) {
                name = format!("{}.{ext}", name.rsplit_once('.').map(|(s, _)| s).unwrap_or(&name));
            }
            (b, name)
        } else {
            let mut name = safe_name(&u.name);
            if matches!(u.kind.as_str(), "pdf" | "docx") {
                name.push_str(".txt");
            }
            (u.text.clone().into_bytes(), name)
        };
        if std::fs::create_dir_all(&dir).is_err() {
            return text.to_string();
        }
        let path = free_path(&dir, &name);
        if std::fs::write(&path, bytes).is_err() {
            continue;
        }
        let shown = path.to_string_lossy().replace('\\', "/");
        // `<attachment name="…" …` → `<attachment path="…" name="…" …`
        let tagged = u.raw.replacen("<attachment ", &format!("<attachment path=\"{}\" ", attr(&shown)), 1);
        out = out.replacen(&u.raw, &tagged, 1);
    }
    out
}

/// A picture in the work folder (relative or absolute) or in an uploads
/// folder (`uploads`, absolute) as an image input (None: not a picture,
/// elsewhere, too big or unreadable).
pub fn image_input(cwd: &Path, uploads: Option<&Path>, path: &str) -> Option<ImageInput> {
    use base64::Engine as _;
    let p = cwd.join(path);
    let mime = match p.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };
    let canon = p.canonicalize().ok()?;
    if !allowed(&canon, cwd, uploads) {
        return None;
    }
    let bytes = std::fs::read(&canon).ok()?;
    // Providers take up to ~5 MB per picture as base64.
    if bytes.len() > 3_750_000 {
        return None;
    }
    Some(ImageInput { mime: mime.into(), data: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

/// `canon` (canonical) is a file inside the work folder or the uploads folder.
pub fn allowed(canon: &Path, cwd: &Path, uploads: Option<&Path>) -> bool {
    let inside = |root: &Path| root.canonicalize().is_ok_and(|r| canon.starts_with(r));
    canon.is_file() && (inside(cwd) || uploads.is_some_and(inside))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MSG: &str = "<attachment name=\"report.pdf\" type=\"pdf\" size=\"10\" pages=\"2\">\nHello report\n</attachment>\n\n<attachment name=\"shot.png\" type=\"image\" size=\"3\" />\n\n@Coder look at these";

    #[test]
    fn finds_documents_and_pictures() {
        let u = parse(MSG);
        assert_eq!(u.len(), 2);
        assert_eq!((u[0].name.as_str(), u[0].kind.as_str(), u[0].text.as_str()), ("report.pdf", "pdf", "Hello report"));
        assert!(u[1].is_image() && u[1].text.is_empty());
        assert_eq!(prompt_of(MSG), "@Coder look at these");
        assert_eq!(shorten(MSG), "[attached file report.pdf]\n\n[attached picture shot.png]\n\n@Coder look at these");
    }

    #[test]
    fn saves_into_the_uploads_folder_and_marks_the_paths() {
        let home = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let base = group_dir(home.path(), "../b70");
        assert_eq!(base, home.path().join("uploads/b70"));
        use base64::Engine as _;
        let png = ImageInput { mime: "image/png".into(), data: base64::engine::general_purpose::STANDARD.encode(b"PNGDATA") };
        let out = save(&base, MSG, &[png], "2026-12-18");
        let u = parse(&out);
        let at = |n: &str| base.join("2026-12-18").join(n).to_string_lossy().replace('\\', "/");
        assert_eq!(u[0].path.as_deref(), Some(at("report.pdf.txt").as_str()));
        assert_eq!(u[1].path.as_deref(), Some(at("shot.png").as_str()));
        assert_eq!(std::fs::read_to_string(base.join("2026-12-18/report.pdf.txt")).unwrap(), "Hello report");
        assert_eq!(std::fs::read(base.join("2026-12-18/shot.png")).unwrap(), b"PNGDATA");
        assert!(shorten(&out).contains(&format!("[attached picture shot.png: {}]", at("shot.png"))));
        assert_eq!(prompt_of(&out), "@Coder look at these");
        // Nothing lands in the project.
        assert!(std::fs::read_dir(work.path()).unwrap().next().is_none());
        // Saved once: a message that already has paths is left alone.
        assert_eq!(save(&base, &out, &[], "2026-12-18"), out);
        // The same name again gets its own file.
        let again = save(&base, MSG, &[], "2026-12-18");
        assert_eq!(parse(&again)[0].path.as_deref(), Some(at("report.pdf-2.txt").as_str()));
        // Pictures: from the uploads folder or the work folder, nowhere else.
        let uploads = root(home.path());
        assert_eq!(image_input(work.path(), Some(&uploads), &at("shot.png")).unwrap().mime, "image/png");
        assert!(image_input(work.path(), None, &at("shot.png")).is_none());
        std::fs::write(work.path().join("w.png"), b"W").unwrap();
        assert!(image_input(work.path(), None, "w.png").is_some());
        assert!(image_input(work.path(), Some(&uploads), "../outside.png").is_none());
    }

    #[test]
    fn names_stay_inside_the_folder() {
        assert_eq!(safe_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_name(".env"), "env");
        assert_eq!(safe_name("a:b?.txt"), "a_b_.txt");
    }
}

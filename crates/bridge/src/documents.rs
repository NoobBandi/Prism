//! Composer attachments: text extraction from PDF / Word (.docx) files and
//! reading dropped files by path (Tauri drag-drop hands the UI paths, not
//! bytes). Shared by the real and the mock bridge; pure Rust, no network.
//!
//! Commands (see `docs/BRIDGE.md`):
//! - `extract_document { path } | { name, data: base64 }` → [`Extracted`]
//! - `read_attachment { path }` → a ready-to-attach description of the file
//!
//! Failures reject with a JSON string `{"code", "message", "detail"?}` (the same
//! shape as `ProviderErrorInfo`), codes in [`DocError`].

use std::io::Read;
use std::path::Path;

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};

/// Most characters of text handed to the model per attachment.
pub const TEXT_CAP: usize = 100_000;
/// Largest PDF / DOCX accepted.
pub const MAX_DOC_BYTES: u64 = 50 * 1024 * 1024;
/// Largest image accepted by path (the UI downsizes big images before sending).
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// Largest text / code file read by path (the text is then capped at [`TEXT_CAP`]).
pub const MAX_TEXT_BYTES: u64 = 20 * 1024 * 1024;

/// Text pulled out of a document.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Extracted {
    /// `pdf` or `docx`.
    pub kind: &'static str,
    /// Extracted text, at most [`TEXT_CAP`] characters. PDF pages are separated
    /// by `--- page N ---` lines.
    pub text: String,
    /// Page count (PDF: always; DOCX: when the file records it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<u32>,
    /// Characters before truncation.
    pub chars: usize,
    /// `text` was cut at [`TEXT_CAP`].
    pub truncated: bool,
}

/// Why a file could not be read. `code` is stable (the UI localises it).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DocError {
    /// `no_text` (scanned PDF / image-only document: nothing to extract),
    /// `encrypted` (password-protected), `unsupported` (not a PDF / DOCX / image /
    /// text file), `too_large`, `bad_file` (corrupt or not what its name says),
    /// `not_found`, `read_failed`.
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl DocError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
        }
    }
    fn detail(mut self, d: impl std::fmt::Display) -> Self {
        self.detail = Some(d.to_string());
        self
    }
    /// The bridge's error string: this error as JSON.
    pub fn to_bridge(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| self.message.clone())
    }
}

impl std::fmt::Display for DocError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

// ── Classification ──────────────────────────────────────────────────────────

const TEXT_EXT: &[&str] = &[
    "txt",
    "text",
    "md",
    "markdown",
    "mdx",
    "rst",
    "adoc",
    "org",
    "tex",
    "csv",
    "tsv",
    "log",
    "json",
    "jsonl",
    "ndjson",
    "json5",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "env",
    "properties",
    "xml",
    "html",
    "htm",
    "css",
    "scss",
    "sass",
    "less",
    "svg",
    "js",
    "mjs",
    "cjs",
    "jsx",
    "ts",
    "mts",
    "cts",
    "tsx",
    "vue",
    "svelte",
    "astro",
    "rs",
    "py",
    "pyi",
    "rb",
    "go",
    "java",
    "kt",
    "kts",
    "scala",
    "swift",
    "m",
    "mm",
    "c",
    "h",
    "cc",
    "cpp",
    "cxx",
    "hpp",
    "hh",
    "cs",
    "fs",
    "php",
    "pl",
    "lua",
    "r",
    "jl",
    "dart",
    "zig",
    "nim",
    "ex",
    "exs",
    "erl",
    "hs",
    "ml",
    "clj",
    "sql",
    "graphql",
    "gql",
    "proto",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "bat",
    "cmd",
    "dockerfile",
    "makefile",
    "cmake",
    "gradle",
    "lock",
    "gitignore",
    "editorconfig",
    "diff",
    "patch",
    "srt",
    "vtt",
    "bib",
    "ipynb",
];

pub(crate) fn ext_of(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => ext.to_ascii_lowercase(),
        // Dotfiles and bare names ("Makefile", ".env") are classified by name.
        _ => base.trim_start_matches('.').to_ascii_lowercase(),
    }
}

/// Image MIME type from the file's magic bytes (PNG, JPEG, WebP, GIF only).
pub fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// `pdf` / `docx` when the bytes are one (by magic, the name only breaks ties).
pub fn doc_kind(name: &str, bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"%PDF-")
        || (bytes.len() > 1024 && bytes[..1024].windows(5).any(|w| w == b"%PDF-"))
    {
        return Some("pdf");
    }
    if bytes.starts_with(b"PK\x03\x04")
        && (ext_of(name) == "docx" || bytes.windows(17).any(|w| w == b"word/document.xml"))
    {
        return Some("docx");
    }
    None
}

/// Whether `bytes` look like text: no NUL in the first 8 KiB and valid UTF-8
/// (a cut multi-byte sequence at the very end is fine).
fn looks_like_text(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(8192)];
    if head.contains(&0) {
        return false;
    }
    match std::str::from_utf8(head) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none() && head.len() == 8192,
    }
}

/// Decode a text file: UTF-8 (BOM stripped) or UTF-16 with a BOM.
fn decode_text(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    let utf16 = |le: bool| {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| {
                if le {
                    u16::from_le_bytes([c[0], c[1]])
                } else {
                    u16::from_be_bytes([c[0], c[1]])
                }
            })
            .collect();
        String::from_utf16_lossy(&units)
    };
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return utf16(true);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return utf16(false);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// Cut `text` to [`TEXT_CAP`] characters: (text, chars before, truncated).
fn cap(text: String) -> (String, usize, bool) {
    let chars = text.chars().count();
    if chars <= TEXT_CAP {
        return (text, chars, false);
    }
    let end = text
        .char_indices()
        .nth(TEXT_CAP)
        .map(|(i, _)| i)
        .unwrap_or(text.len());
    (text[..end].to_string(), chars, true)
}

/// Tidy extracted text: trailing spaces off, runs of blank lines collapsed.
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank = 0;
    for line in text.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(line);
        out.push('\n');
    }
    out.trim().to_string()
}

/// Letters and digits (any script): what counts as "real" text.
fn meaningful(text: &str) -> usize {
    text.chars().filter(|c| c.is_alphanumeric()).count()
}

// ── PDF ─────────────────────────────────────────────────────────────────────

/// Text of a PDF, page by page. A PDF without a text layer (scanned pages,
/// images only) fails with `no_text`.
pub fn extract_pdf(bytes: &[u8]) -> Result<Extracted, DocError> {
    use pdf_extract::{output_doc_page, Document, PlainTextOutput};
    let mut doc = Document::load_mem(bytes)
        .map_err(|e| DocError::new("bad_file", "This PDF could not be opened.").detail(e))?;
    if doc.is_encrypted() && doc.decrypt("").is_err() {
        return Err(DocError::new(
            "encrypted",
            "This PDF is password-protected.",
        ));
    }
    let pages: Vec<u32> = doc.get_pages().keys().copied().collect();
    let mut text = String::new();
    let mut failed = 0usize;
    for (i, &n) in pages.iter().enumerate() {
        // The extractor is not hardened against odd fonts / broken streams and
        // may panic; a bad page is skipped instead of failing the document.
        let page = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut s = String::new();
            let mut out = PlainTextOutput::new(&mut s);
            output_doc_page(&doc, &mut out, n).map(|_| s)
        }));
        let page = match page {
            Ok(Ok(s)) => tidy(&s),
            _ => {
                failed += 1;
                continue;
            }
        };
        if page.is_empty() {
            continue;
        }
        if pages.len() > 1 {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&format!("--- page {} ---\n", i + 1));
        }
        text.push_str(&page);
        if text.len() > TEXT_CAP * 4 {
            break; // enough for the cap; skip the rest of a huge document
        }
    }
    let n = pages.len().max(1);
    let real = meaningful(&text);
    if real == 0 || (real < 8 * n && real < 64) {
        let e = if failed == pages.len() && failed > 0 {
            DocError::new("bad_file", "No page of this PDF could be read.")
        } else {
            DocError::new(
                "no_text",
                "This PDF has no text layer (probably scanned); its text cannot be extracted.",
            )
        };
        return Err(e.detail(format!("{} pages, {} characters found", pages.len(), real)));
    }
    let (text, chars, truncated) = cap(text);
    Ok(Extracted {
        kind: "pdf",
        text,
        pages: Some(pages.len() as u32),
        chars,
        truncated,
    })
}

// ── DOCX ────────────────────────────────────────────────────────────────────

/// Read one zip entry, decompressing at most `limit` bytes (zip-bomb guard).
pub(crate) fn zip_entry(
    archive: &mut zip::ZipArchive<std::io::Cursor<&[u8]>>,
    name: &str,
    limit: u64,
) -> Option<Vec<u8>> {
    let f = archive.by_name(name).ok()?;
    let mut buf = Vec::new();
    f.take(limit).read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// Paragraph text of a Word document (body, tables as tab-separated rows).
pub fn extract_docx(bytes: &[u8]) -> Result<Extracted, DocError> {
    let bad = |e: &dyn std::fmt::Display| {
        DocError::new("bad_file", "This Word file could not be opened.").detail(e)
    };
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| bad(&e))?;
    if archive.by_name("EncryptionInfo").is_ok() {
        return Err(DocError::new(
            "encrypted",
            "This Word file is password-protected.",
        ));
    }
    let xml = zip_entry(&mut archive, "word/document.xml", 256 * 1024 * 1024)
        .ok_or_else(|| bad(&"word/document.xml missing"))?;
    let text = docx_text(&xml).map_err(|e| bad(&e))?;
    let pages =
        zip_entry(&mut archive, "docProps/app.xml", 1024 * 1024).and_then(|x| app_pages(&x));
    let text = tidy(&text);
    if meaningful(&text) == 0 {
        return Err(DocError::new(
            "no_text",
            "This Word file has no text to extract (only images or empty).",
        ));
    }
    let (text, chars, truncated) = cap(text);
    Ok(Extracted {
        kind: "docx",
        text,
        pages,
        chars,
        truncated,
    })
}

pub(crate) fn entity(name: &str) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        _ => return None,
    })
}

fn docx_text(xml: &[u8]) -> Result<String, quick_xml::Error> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_reader(xml);
    let mut buf = Vec::new();
    let mut out = String::new();
    let mut in_text = false;
    loop {
        match reader.read_event_into(&mut buf)? {
            Event::Start(e) => match e.local_name().as_ref() {
                "t" => in_text = true,
                "tab" => out.push('\t'),
                _ => {}
            },
            Event::Empty(e) => match e.local_name().as_ref() {
                "tab" => out.push('\t'),
                "br" | "cr" => out.push('\n'),
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                "t" => in_text = false,
                "p" => out.push('\n'),
                "tc" => {
                    while out.ends_with('\n') {
                        out.pop();
                    }
                    out.push('\t');
                }
                "tr" => {
                    while out.ends_with('\t') || out.ends_with('\n') {
                        out.pop();
                    }
                    out.push('\n');
                }
                _ => {}
            },
            Event::Text(t) if in_text => out.push_str(&t.xml10_content()),
            Event::CData(t) if in_text => out.push_str(&t),
            Event::GeneralRef(r) if in_text => {
                if let Ok(Some(c)) = r.resolve_char_ref() {
                    out.push(c);
                } else if let Some(c) = entity(&r) {
                    out.push(c);
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(out)
}

/// `<Pages>` from `docProps/app.xml` (written by Word when it saved the file).
fn app_pages(xml: &[u8]) -> Option<u32> {
    let s = String::from_utf8_lossy(xml);
    let start = s.find("<Pages>")? + "<Pages>".len();
    let end = s[start..].find("</Pages>")? + start;
    s[start..end].trim().parse().ok().filter(|n| *n > 0)
}

// ── Entry points ────────────────────────────────────────────────────────────

/// Extract the text of a PDF or DOCX given its bytes (`name` only helps tell a
/// DOCX from other zip files).
pub fn extract_document(name: &str, bytes: &[u8]) -> Result<Extracted, DocError> {
    if bytes.len() as u64 > MAX_DOC_BYTES {
        return Err(DocError::new(
            "too_large",
            format!(
                "Documents up to {} MB can be attached.",
                MAX_DOC_BYTES / 1024 / 1024
            ),
        ));
    }
    match doc_kind(name, bytes) {
        Some("pdf") => extract_pdf(bytes),
        Some("docx") => extract_docx(bytes),
        _ => match ext_of(name).as_str() {
            "pdf" | "docx" => Err(DocError::new(
                "bad_file",
                "The file's contents do not match its type.",
            )),
            "doc" => Err(DocError::new(
                "unsupported",
                "Old Word (.doc) files are not supported; save as .docx.",
            )),
            _ => Err(DocError::new(
                "unsupported",
                "Only PDF and Word (.docx) documents can be extracted.",
            )),
        },
    }
}

fn read_file(path: &Path, limit: u64) -> Result<(Vec<u8>, u64), DocError> {
    let meta = std::fs::metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            DocError::new("not_found", "File not found.")
        } else {
            DocError::new("read_failed", "The file could not be read.").detail(e)
        }
    })?;
    if meta.is_dir() {
        return Err(DocError::new("unsupported", "Folders cannot be attached."));
    }
    let size = meta.len();
    let f = std::fs::File::open(path)
        .map_err(|e| DocError::new("read_failed", "The file could not be read.").detail(e))?;
    let mut buf = Vec::new();
    f.take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| DocError::new("read_failed", "The file could not be read.").detail(e))?;
    Ok((buf, size))
}

/// Read a file the user dropped (by path) into an attachment description:
///
/// `{ name, path, size, kind: "image"|"text"|"pdf"|"docx", mime,
///    data?  (image: base64),
///    text?, chars?, truncated?  (text / pdf / docx),
///    pages? (pdf / docx) }`
pub fn read_attachment(path: &Path) -> Result<Value, DocError> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    // Sniff the head first so a big file is only read once we know its kind.
    let (head, size) = read_file(path, 8192)?;
    let base = json!({ "name": name, "path": path.to_string_lossy(), "size": size });
    let with = |mut v: Value, extra: Value| {
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        v
    };
    if let Some(mime) = image_mime(&head) {
        if size > MAX_IMAGE_BYTES {
            return Err(DocError::new(
                "too_large",
                format!(
                    "Images up to {} MB can be attached.",
                    MAX_IMAGE_BYTES / 1024 / 1024
                ),
            ));
        }
        let (bytes, _) = read_file(path, MAX_IMAGE_BYTES)?;
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        return Ok(with(
            base,
            json!({ "kind": "image", "mime": mime, "data": data }),
        ));
    }
    let ext = ext_of(&name);
    let docish = head.starts_with(b"%PDF-")
        || head.starts_with(b"PK\x03\x04")
        || ext == "pdf"
        || ext == "docx"
        || ext == "doc";
    if docish {
        if size > MAX_DOC_BYTES {
            return Err(DocError::new(
                "too_large",
                format!(
                    "Documents up to {} MB can be attached.",
                    MAX_DOC_BYTES / 1024 / 1024
                ),
            ));
        }
        let (bytes, _) = read_file(path, MAX_DOC_BYTES)?;
        let x = extract_document(&name, &bytes)?;
        let mime = if x.kind == "pdf" {
            "application/pdf"
        } else {
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        };
        return Ok(with(
            base,
            json!({ "kind": x.kind, "mime": mime, "text": x.text, "chars": x.chars, "truncated": x.truncated, "pages": x.pages }),
        ));
    }
    if TEXT_EXT.contains(&ext.as_str()) || looks_like_text(&head) {
        if head.contains(&0)
            && !(head.starts_with(&[0xFF, 0xFE]) || head.starts_with(&[0xFE, 0xFF]))
        {
            return Err(DocError::new("unsupported", "This file is not text."));
        }
        let (bytes, _) = read_file(path, MAX_TEXT_BYTES)?;
        let (text, chars, truncated) = cap(decode_text(&bytes));
        let truncated = truncated || size > MAX_TEXT_BYTES;
        return Ok(with(
            base,
            json!({ "kind": "text", "mime": "text/plain", "text": text, "chars": chars, "truncated": truncated }),
        ));
    }
    Err(DocError::new(
        "unsupported",
        "Only images, text / code files, PDF and Word (.docx) can be attached.",
    ))
}

/// `extract_document` / `read_attachment` for both bridges (`None` for other
/// commands). Extraction runs on a blocking thread.
pub async fn call(cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    if cmd != "extract_document" && cmd != "read_attachment" {
        return None;
    }
    let cmd = cmd.to_string();
    let args = args.clone();
    let job = move || -> Result<Value, DocError> {
        let path = args
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if cmd == "read_attachment" {
            let path =
                path.ok_or_else(|| DocError::new("bad_file", "missing string argument 'path'"))?;
            return read_attachment(Path::new(path));
        }
        let (name, bytes) = match path {
            Some(p) => {
                let (bytes, size) = read_file(Path::new(p), MAX_DOC_BYTES + 1)?;
                if size > MAX_DOC_BYTES {
                    return Err(DocError::new(
                        "too_large",
                        format!(
                            "Documents up to {} MB can be attached.",
                            MAX_DOC_BYTES / 1024 / 1024
                        ),
                    ));
                }
                (
                    Path::new(p)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    bytes,
                )
            }
            None => {
                let data = args
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DocError::new("bad_file", "give 'path' or 'data' (base64)"))?;
                let data = data.split_once("base64,").map(|(_, d)| d).unwrap_or(data);
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data.trim())
                    .map_err(|e| {
                        DocError::new("bad_file", "'data' is not valid base64").detail(e)
                    })?;
                (
                    args.get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    bytes,
                )
            }
        };
        extract_document(&name, &bytes).map(|x| serde_json::to_value(x).unwrap_or(Value::Null))
    };
    let res = tokio::task::spawn_blocking(job).await.unwrap_or_else(|e| {
        Err(DocError::new("bad_file", "The file could not be read.").detail(e))
    });
    Some(res.map_err(|e| e.to_bridge()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ext_and_kind() {
        assert_eq!(ext_of("a/b/Report.PDF"), "pdf");
        assert_eq!(ext_of("Makefile"), "makefile");
        assert_eq!(ext_of(".env"), "env");
        assert_eq!(doc_kind("x.pdf", b"%PDF-1.7\n"), Some("pdf"));
        assert_eq!(doc_kind("x.zip", b"PK\x03\x04abc"), None);
        assert_eq!(image_mime(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(image_mime(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
    }

    #[test]
    fn cap_counts_chars_not_bytes() {
        let s = "字".repeat(TEXT_CAP + 5);
        let (t, n, cut) = cap(s);
        assert!(cut);
        assert_eq!(n, TEXT_CAP + 5);
        assert_eq!(t.chars().count(), TEXT_CAP);
    }

    #[test]
    fn tidy_collapses_blank_runs() {
        assert_eq!(tidy("a  \n\n\n\nb\n"), "a\n\nb");
    }

    #[test]
    fn docx_xml_paragraphs_tables_entities() {
        let xml = br#"<w:document xmlns:w="w"><w:body>
            <w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> &amp; world</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            <w:p><w:r><w:t>line</w:t><w:br/><w:t>two&#x4E2D;</w:t></w:r></w:p>
        </w:body></w:document>"#;
        let t = tidy(&docx_text(xml).unwrap());
        assert!(t.starts_with("Hello & world\n"), "{t:?}");
        assert!(t.contains("\nA1\tB1\n"), "{t:?}");
        assert!(t.ends_with("line\ntwo中"), "{t:?}");
    }
}

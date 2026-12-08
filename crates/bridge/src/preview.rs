//! Side-panel previews: Word / Excel / PowerPoint bytes → JSON the UI renders.
//!
//! - [`preview_docx`] → `{ kind:"docx", html, images, truncated }`. `html` is a
//!   fragment this module builds itself: every text run is escaped and only a
//!   fixed allow-list of tags / attributes is emitted, so the UI can drop it
//!   into `innerHTML` as-is. Images are inlined as data URIs.
//! - [`preview_sheet`] → `{ kind:"sheet", sheets:[{ name, rows, n_rows, n_cols,
//!   truncated }] }` (`.xlsx` / `.xlsm` / `.xls` / `.ods` through `calamine`);
//!   every cell is a display string.
//! - [`preview_pptx`] → `{ kind:"slides", width, height, slides:[…] }` with each
//!   shape's bounding box in EMU so the UI can lay the slide out itself.
//! - [`preview_document`] dispatches on the file extension.
//!
//! Rules kept everywhere: pure Rust, no panics on malformed input (bad files
//! give [`PreviewError::Corrupt`]), every decompressed entry capped, and the
//! payload handed to the UI capped.

use std::collections::HashMap;
use std::io::Cursor;

use base64::Engine as _;
use calamine::Reader as _;
use quick_xml::events::attributes::Attribute;
use quick_xml::events::BytesStart;
use quick_xml::events::Event;
use serde_json::{json, Value};

use crate::documents;

// ── Limits ──────────────────────────────────────────────────────────────────

/// Largest container accepted for a preview (bigger files are rejected whole).
pub const MAX_PREVIEW_BYTES: usize = 100 * 1024 * 1024;
/// Cap of the DOCX `html` field.
pub const MAX_HTML_BYTES: usize = 4 * 1024 * 1024;
/// One embedded image, raw bytes.
pub const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
/// All embedded images of one file, raw bytes.
pub const MAX_IMAGES_TOTAL_BYTES: u64 = 25 * 1024 * 1024;
/// Rows / columns / sheets of one sheet preview.
pub const MAX_SHEET_ROWS: usize = 2_000;
/// See [`MAX_SHEET_ROWS`].
pub const MAX_SHEET_COLS: usize = 100;
/// See [`MAX_SHEET_ROWS`].
pub const MAX_SHEETS: usize = 20;
/// Slides of one slide-deck preview.
pub const MAX_SLIDES: usize = 300;

/// Cap of an XML part we parse (`word/document.xml`, `ppt/slides/slide7.xml`, …).
const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;
/// Cap of the small side parts (rels, styles, numbering).
const MAX_SIDE_BYTES: u64 = 8 * 1024 * 1024;
/// Table cells rendered per DOCX table.
const MAX_TABLE_CELLS: usize = 20_000;
/// Shapes rendered per slide.
const MAX_SHAPES: usize = 500;
/// Characters kept per slide paragraph.
const MAX_PARA_CHARS: usize = 20_000;

// ── Errors ──────────────────────────────────────────────────────────────────

/// Why a file cannot be previewed.
#[derive(Debug)]
pub enum PreviewError {
    /// Not a Word / Excel / PowerPoint file this module can render.
    Unsupported(String),
    /// Malformed, truncated or password-protected file.
    Corrupt(String),
    /// Bigger than [`MAX_PREVIEW_BYTES`].
    TooLarge,
}

impl PreviewError {
    /// Stable machine-readable code (the UI localises the message).
    pub fn code(&self) -> &'static str {
        match self {
            PreviewError::Unsupported(_) => "unsupported",
            PreviewError::Corrupt(_) => "bad_file",
            PreviewError::TooLarge => "too_large",
        }
    }
    /// Human-readable part of the error.
    pub fn message(&self) -> String {
        match self {
            PreviewError::Unsupported(m) | PreviewError::Corrupt(m) => m.clone(),
            PreviewError::TooLarge => format!(
                "Files up to {} MB can be previewed.",
                MAX_PREVIEW_BYTES / 1024 / 1024
            ),
        }
    }
    /// The bridge's error string, same shape as `documents::DocError`.
    pub fn to_bridge(&self) -> String {
        json!({ "code": self.code(), "message": self.message() }).to_string()
    }
}

impl std::fmt::Display for PreviewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PreviewError::Unsupported(_) | PreviewError::Corrupt(_) => {
                write!(f, "{} ({})", self.message(), self.code())
            }
            PreviewError::TooLarge => write!(f, "{} ({})", self.message(), self.code()),
        }
    }
}

impl std::error::Error for PreviewError {}

fn corrupt(msg: impl Into<String>) -> PreviewError {
    PreviewError::Corrupt(msg.into())
}

fn unsupported(msg: impl Into<String>) -> PreviewError {
    PreviewError::Unsupported(msg.into())
}

// ── Container helpers ───────────────────────────────────────────────────────

type Zip<'a> = zip::ZipArchive<Cursor<&'a [u8]>>;

fn check_size(bytes: &[u8]) -> Result<(), PreviewError> {
    if bytes.len() > MAX_PREVIEW_BYTES {
        return Err(PreviewError::TooLarge);
    }
    Ok(())
}

fn open_zip(bytes: &[u8]) -> Result<Zip<'_>, PreviewError> {
    check_size(bytes)?;
    zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| corrupt(format!("This Office file could not be opened: {e}")))
}

/// One XML part, decompressed bytes capped at `limit`.
fn part(ar: &mut Zip<'_>, path: &str, limit: u64) -> Option<Vec<u8>> {
    documents::zip_entry(ar, path, limit)
}

/// `ppt/slides/slide2.xml` → `ppt/slides/`.
fn dir_of(path: &str) -> String {
    match path.rfind('/') {
        Some(i) => path[..=i].to_string(),
        None => String::new(),
    }
}

/// `ppt/slides/slide2.xml` → `ppt/slides/_rels/slide2.xml.rels`.
fn rels_of(path: &str) -> String {
    let (dir, file) = match path.rfind('/') {
        Some(i) => (path[..=i].to_string(), path[i + 1..].to_string()),
        None => (String::new(), path.to_string()),
    };
    format!("{dir}_rels/{file}.rels")
}

/// Relationship of a part: `{ Id, Type, Target }`.
#[derive(Debug, Clone)]
struct Rel {
    typ: String,
    target: String,
}

fn parse_rels(xml: &[u8]) -> HashMap<String, Rel> {
    let mut out = HashMap::new();
    scan_events(xml, |ev| {
        if let Event::Empty(e) | Event::Start(e) = &ev {
            if is_local(e, "Relationship") && out.len() < 20_000 {
                if let (Some(id), Some(target)) = (attr(e, "Id"), attr(e, "Target")) {
                    out.insert(
                        id,
                        Rel {
                            typ: attr(e, "Type").unwrap_or_default(),
                            target,
                        },
                    );
                }
            }
        }
        true
    });
    out
}

/// Whether `rel` (relative to `base`, e.g. `"ppt/slides/"`) points at a part
/// inside the container. External targets (`https://…`) give `None`.
fn rel_path(base: &str, rel: &str) -> Option<String> {
    let rel = rel.replace('\\', "/");
    if rel.contains("://") || rel.contains(':') {
        return None;
    }
    let joined = if let Some(abs) = rel.strip_prefix('/') {
        abs.to_string()
    } else {
        format!("{base}{rel}")
    };
    let mut stack: Vec<&str> = Vec::new();
    for seg in joined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            s => stack.push(s),
        }
    }
    if stack.is_empty() {
        return None;
    }
    Some(stack.join("/"))
}

/// Targets of the relationships whose type ends with `suffix`
/// (`"/slideLayout"` → all layouts), resolved to container paths.
fn rel_targets(rels: &HashMap<String, Rel>, base: &str, suffix: &str) -> Vec<String> {
    let mut out = Vec::new();
    for r in rels.values() {
        if !r.typ.ends_with(suffix) {
            continue;
        }
        if let Some(p) = rel_path(base, &r.target) {
            out.push(p);
        }
    }
    out
}

// ── XML helpers ─────────────────────────────────────────────────────────────

/// Walk `xml`'s events, calling `f` until it returns `false`, the document is
/// malformed or the end is reached. `false` is how a parser says "enough".
fn scan_events<F>(xml: &[u8], mut f: F) -> bool
where
    F: for<'e> FnMut(Event<'e>) -> bool,
{
    let mut reader = quick_xml::Reader::from_reader(Cursor::new(xml));
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Eof) => return true,
            Ok(ev) => {
                if !f(ev) {
                    return false;
                }
            }
            Err(_) => return false,
        }
        buf.clear();
    }
}

fn is_local(e: &BytesStart<'_>, name: &str) -> bool {
    e.local_name().into_inner() == name
}

fn end_is(e: &quick_xml::events::BytesEnd<'_>, name: &str) -> bool {
    e.local_name().into_inner() == name
}

fn attr(e: &BytesStart<'_>, key: &str) -> Option<String> {
    e.attributes()
        .flatten()
        .find(|a: &Attribute| a.key.local_name().into_inner() == key)
        .and_then(|a| attr_value(&a))
}

/// An attribute's value, entities resolved.
fn attr_value(a: &Attribute<'_>) -> Option<String> {
    let raw = a.value.as_ref();
    Some(match quick_xml::escape::unescape(raw) {
        Ok(c) => c.into_owned(),
        Err(_) => raw.to_string(),
    })
}

/// Relationship attribute (`r:id`, `r:embed`): the prefixed one wins, so
/// `<p:sldId id="256" r:id="rId2"/>` cannot be read as the wrong `id`.
fn attr_rel(e: &BytesStart<'_>, key: &str) -> Option<String> {
    let mut plain = None;
    for a in e.attributes().flatten() {
        if a.key.local_name().into_inner() != key {
            continue;
        }
        if let Some(s) = attr_value(&a) {
            if a.key.prefix().is_some() {
                return Some(s);
            }
            if plain.is_none() {
                plain = Some(s);
            }
        }
    }
    plain
}

fn attr_u64(e: &BytesStart<'_>, key: &str) -> Option<u64> {
    attr(e, key).and_then(|v| v.trim().parse().ok())
}

fn attr_i64(e: &BytesStart<'_>, key: &str) -> Option<i64> {
    attr(e, key).and_then(|v| v.trim().parse().ok())
}

/// Whether an OOXML switch attribute means ON (`w:b w:val="0"` is OFF).
fn flag_on(val: Option<String>) -> bool {
    match val {
        None => true,
        Some(v) => {
            let v = v.trim().to_ascii_lowercase();
            !(v.is_empty() || v == "0" || v == "false" || v == "none" || v == "off")
        }
    }
}

// ── HTML fragment helpers (DOCX) ────────────────────────────────────────────

/// Escape text so it can only ever be content, never markup.
fn esc(out: &mut String, s: &str) {
    for c in s.chars() {
        match c {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
}

fn esc_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    esc(&mut out, s);
    out
}

/// Only `http` / `https` links survive, everything else (`javascript:`,
/// `file:`, `data:` …) is dropped.
/// An entity reference inside text: quick-xml reports `&lt;`, `&#x2026;` … as
/// separate events rather than as part of the text.
fn resolved_ref(r: &quick_xml::events::BytesRef<'_>) -> Option<String> {
    if let Ok(Some(c)) = r.resolve_char_ref() {
        return Some(c.to_string());
    }
    documents::entity(r).map(|c| c.to_string())
}

fn safe_href(url: &str) -> Option<String> {
    let u = url.trim();
    let low = u.to_ascii_lowercase();
    if low.starts_with("http://") || low.starts_with("https://") {
        Some(esc_str(u))
    } else {
        None
    }
}

// ── Images ──────────────────────────────────────────────────────────────────

/// Data URI of an image part, `None` when it is over the caps or a format we
/// do not inline (SVG, EMF, WMF, TIFF …).
fn image_data_uri(ar: &mut Zip<'_>, path: &str, used: &mut u64) -> Option<String> {
    let bytes = part(ar, path, MAX_IMAGE_BYTES + 1)?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return None;
    }
    let mime = image_mime(path, &bytes)?;
    let next = used.saturating_add(bytes.len() as u64);
    if next > MAX_IMAGES_TOTAL_BYTES {
        return None;
    }
    *used = next;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:{mime};base64,{b64}"))
}

/// Image MIME type from the magic bytes, falling back to the extension.
fn image_mime(path: &str, bytes: &[u8]) -> Option<&'static str> {
    let ext = match path.rfind('.') {
        Some(i) => path[i + 1..].to_ascii_lowercase(),
        None => String::new(),
    };
    // Vector / legacy formats are skipped, not inlined.
    if matches!(
        ext.as_str(),
        "svg" | "emf" | "wmf" | "tif" | "tiff" | "ico" | "pcx" | "eps" | "cdr"
    ) {
        return None;
    }
    if let Some(m) = documents::image_mime(bytes) {
        return Some(m);
    }
    match ext.as_str() {
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

/// `r:embed` ids of the images `xml` references, in document order.
fn embed_ids(xml: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    scan_events(xml, |ev| {
        if let Event::Empty(e) | Event::Start(e) = &ev {
            if is_local(e, "blip") && out.len() < 5_000 {
                if let Some(id) = attr_rel(e, "embed") {
                    if !out.contains(&id) {
                        out.push(id);
                    }
                }
            }
        }
        true
    });
    out
}

/// rel ids → data URIs, for the images `xml` uses, honouring the caps.
fn load_images(
    ar: &mut Zip<'_>,
    xml: &[u8],
    rels: &HashMap<String, Rel>,
    base: &str,
    used: &mut u64,
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for id in embed_ids(xml) {
        let Some(rel) = rels.get(&id) else { continue };
        let Some(path) = rel_path(base, &rel.target) else {
            continue;
        };
        if let Some(uri) = image_data_uri(ar, &path, used) {
            out.insert(id, uri);
        }
    }
    out
}

// ── Dispatch ────────────────────────────────────────────────────────────────

/// Preview `bytes`, choosing the converter from `name`'s extension.
pub fn preview_document(name: &str, bytes: &[u8]) -> Result<Value, PreviewError> {
    let ext = documents::ext_of(name);
    match ext.as_str() {
        "docx" => preview_docx(bytes),
        "pptx" => preview_pptx(bytes),
        "xlsx" | "xlsm" | "xls" | "ods" => preview_sheet(name, bytes),
        "doc" | "dot" => Err(unsupported(
            "Old Word (.doc) files have no preview; save as .docx.",
        )),
        "ppt" | "pps" => Err(unsupported(
            "Old PowerPoint (.ppt) files have no preview; save as .pptx.",
        )),
        "xlsb" => Err(unsupported(
            "PowerPoint/Excel binary workbooks (.xlsb) have no preview.",
        )),
        other => Err(unsupported(format!("No preview for .{other} files."))),
    }
}

pub fn preview_docx(bytes: &[u8]) -> Result<Value, PreviewError> {
    let mut ar = open_zip(bytes)?;
    if ar.by_name("EncryptionInfo").is_ok() {
        return Err(unsupported("This Word file is password-protected."));
    }
    let xml = part(&mut ar, "word/document.xml", MAX_PART_BYTES)
        .ok_or_else(|| corrupt("This Word file has no document part."))?;
    let rels_xml = part(&mut ar, "word/_rels/document.xml.rels", MAX_SIDE_BYTES);
    let styles_xml = part(&mut ar, "word/styles.xml", MAX_SIDE_BYTES);
    let numbering_xml = part(&mut ar, "word/numbering.xml", MAX_SIDE_BYTES);
    let rels = rels_xml.as_deref().map(parse_rels).unwrap_or_default();
    let styles = styles_xml
        .as_deref()
        .map(parse_style_names)
        .unwrap_or_default();
    let numbering = numbering_xml
        .as_deref()
        .map(parse_numbering)
        .unwrap_or_default();
    let mut used = 0u64;
    let images = load_images(&mut ar, &xml, &rels, "word/", &mut used);
    let (html, shown, truncated) = docx_html(&xml, &rels, &styles, &numbering, &images);
    Ok(json!({
        "kind": "docx",
        "html": html,
        "images": shown,
        "truncated": truncated,
    }))
}

/// `word/styles.xml`: style id → style name (`Heading1` may be localised).
/// Also records, under [`STYLE_NUM`] / [`STYLE_BASE`] keys, a style's own
/// list numbering (`w:pPr/w:numPr`, e.g. Word's "List Bullet") and its
/// `w:basedOn` parent, so paragraphs that are lists only through their style
/// still become list items.
fn parse_style_names(xml: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut cur: Option<String> = None;
    let mut num: (Option<u64>, Option<u64>) = (None, None);
    scan_events(xml, |ev| {
        match ev {
            Event::Start(e) | Event::Empty(e) => {
                if is_local(&e, "style") {
                    cur = attr(&e, "styleId");
                    num = (None, None);
                } else if is_local(&e, "name") {
                    if let (Some(id), Some(name)) = (cur.clone(), attr(&e, "val")) {
                        if out.len() < 5_000 {
                            out.insert(id, name);
                        }
                    }
                } else if is_local(&e, "basedOn") {
                    if let (Some(id), Some(base)) = (cur.clone(), attr(&e, "val")) {
                        if out.len() < 5_000 {
                            out.insert(format!("{STYLE_BASE}{id}"), base);
                        }
                    }
                } else if is_local(&e, "numId") {
                    num.0 = attr_u64(&e, "val");
                } else if is_local(&e, "ilvl") {
                    num.1 = attr_u64(&e, "val");
                }
            }
            Event::End(e) if end_is(&e, "numPr") => {
                if let (Some(id), Some(n)) = (cur.clone(), num.0) {
                    if out.len() < 5_000 {
                        out.insert(format!("{STYLE_NUM}{id}"), format!("{n}:{}", num.1.unwrap_or(0)));
                    }
                }
            }
            Event::End(e) if end_is(&e, "style") => cur = None,
            _ => {}
        }
        true
    });
    out
}

/// Key prefixes for the extra entries of [`parse_style_names`].
const STYLE_NUM: &str = "\u{0}num:";
const STYLE_BASE: &str = "\u{0}base:";

/// List numbering a paragraph style carries (directly or through `basedOn`).
fn style_numbering(styles: &HashMap<String, String>, style: &str) -> Option<(u32, u32)> {
    let mut id = style.to_string();
    for _ in 0..8 {
        if let Some(v) = styles.get(&format!("{STYLE_NUM}{id}")) {
            let (n, l) = v.split_once(':')?;
            let n: u32 = n.parse().ok()?;
            // numId 0 switches numbering off.
            return (n != 0).then(|| (n, l.parse().unwrap_or(0)));
        }
        id = styles.get(&format!("{STYLE_BASE}{id}"))?.clone();
    }
    None
}

/// `word/numbering.xml`: `numId → ilvl → numFmt`.
fn parse_numbering(xml: &[u8]) -> HashMap<u32, HashMap<u32, String>> {
    let mut by_abstract: HashMap<u32, HashMap<u32, String>> = HashMap::new();
    let mut num_to_abstract: HashMap<u32, u32> = HashMap::new();
    let mut abstract_id: Option<u32> = None;
    let mut num_id: Option<u32> = None;
    let mut lvl: Option<u32> = None;
    scan_events(xml, |ev| {
        match ev {
            Event::Start(e) | Event::Empty(e) => match e.local_name().into_inner().as_bytes() {
                b"abstractNum" => {
                    abstract_id = attr_u64(&e, "abstractNumId").map(|v| v as u32);
                    lvl = None;
                }
                b"num" => num_id = attr_u64(&e, "numId").map(|v| v as u32),
                b"abstractNumId" => {
                    if let (Some(n), Some(a)) = (num_id, attr_u64(&e, "val")) {
                        num_to_abstract.insert(n, a as u32);
                    }
                }
                b"lvl" => lvl = attr_u64(&e, "ilvl").map(|v| v as u32),
                b"numFmt" => {
                    if let (Some(a), Some(l), Some(fmt)) = (abstract_id, lvl, attr(&e, "val")) {
                        if by_abstract.len() < 2_000 {
                            by_abstract.entry(a).or_default().insert(l, fmt);
                        }
                    }
                }
                _ => {}
            },
            Event::End(e) => {
                let n = e.local_name().into_inner().as_bytes();
                if n == b"abstractNum" {
                    abstract_id = None;
                    lvl = None;
                } else if n == b"num" {
                    num_id = None;
                }
            }
            _ => {}
        }
        true
    });
    let mut out = HashMap::new();
    for (n, a) in num_to_abstract {
        if let Some(levels) = by_abstract.get(&a) {
            out.insert(n, levels.clone());
        }
    }
    out
}

/// Style id / name → heading level (1..=6), after normalising away spaces,
/// dots and case (`"heading 1"` → `heading1`).
fn style_heading(raw: &str) -> Option<usize> {
    let norm: String = raw
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect();
    if norm == "title" {
        return Some(1);
    }
    let rest = norm.strip_prefix("heading")?;
    let n: u32 = rest.parse().ok()?;
    (1..=6).contains(&n).then_some(n as usize)
}

// ── DOCX: HTML fragment builder ─────────────────────────────────────────────

/// What a buffer on the output stack holds (used to close dangling tags of a
/// truncated document without emitting unbalanced markup).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Body,
    Para,
    Cell,
}

#[derive(Debug, Default, Clone, Copy)]
struct RunFmt {
    b: bool,
    i: bool,
    u: bool,
    s: bool,
    sup: bool,
    sub: bool,
}

#[derive(Debug)]
struct Tc {
    colspan: usize,
    restart: bool,
    cont: bool,
    html: String,
}

#[derive(Debug)]
struct Tr {
    cells: Vec<Tc>,
    header: bool,
}

#[derive(Debug, Default)]
struct DocxTable {
    rows: Vec<Tr>,
}

const OL: &[&str] = &[
    "decimal",
    "decimalZero",
    "lowerLetter",
    "upperLetter",
    "lowerRoman",
    "upperRoman",
    "decimalEnclosedParen",
    "chineseCounting",
    "chineseCountingThousand",
    "japaneseCounting",
    "koreanCounting",
];

struct Docx<'a> {
    rels: &'a HashMap<String, Rel>,
    styles: &'a HashMap<String, String>,
    numbering: &'a HashMap<u32, HashMap<u32, String>>,
    images: &'a HashMap<String, String>,
    bufs: Vec<(Kind, String)>,
    tables: Vec<DocxTable>,
    pstyle: Option<String>,
    outline: Option<u32>,
    jc: Option<String>,
    num_id: Option<u32>,
    num_lvl: Option<u32>,
    fmt: RunFmt,
    open_inline: Vec<&'static str>,
    anchors: usize,
    in_text: bool,
    in_props: usize,
    in_ppr: usize,
    list: Vec<(&'static str, u32)>,
    images_shown: usize,
    truncated: bool,
    stop: bool,
}

fn docx_html(
    xml: &[u8],
    rels: &HashMap<String, Rel>,
    styles: &HashMap<String, String>,
    numbering: &HashMap<u32, HashMap<u32, String>>,
    images: &HashMap<String, String>,
) -> (String, usize, bool) {
    let mut d = Docx {
        rels,
        styles,
        numbering,
        images,
        bufs: vec![(Kind::Body, String::new())],
        tables: Vec::new(),
        pstyle: None,
        outline: None,
        jc: None,
        num_id: None,
        num_lvl: None,
        fmt: RunFmt::default(),
        open_inline: Vec::new(),
        anchors: 0,
        in_text: false,
        in_props: 0,
        in_ppr: 0,
        list: Vec::new(),
        images_shown: 0,
        truncated: false,
        stop: false,
    };
    scan_events(xml, |ev| d.on_event(ev));
    d.finish()
}

impl<'a> Docx<'a> {
    fn on_event(&mut self, ev: Event<'_>) -> bool {
        match ev {
            Event::Start(e) => self.on_start(&e, false),
            Event::Empty(e) => self.on_start(&e, true),
            Event::End(e) => self.on_end(e.local_name().into_inner().as_bytes()),
            Event::Text(t) if self.in_text => self.text(&t.xml10_content()),
            Event::CData(t) if self.in_text => {
                let s = t.as_ref().to_string();
                self.text(&s);
            }
            Event::GeneralRef(r) if self.in_text => {
                if let Some(s) = resolved_ref(&r) {
                    self.text(&s);
                }
            }
            _ => {}
        }
        !self.stop
    }

    fn on_start(&mut self, e: &BytesStart<'_>, empty: bool) {
        match e.local_name().into_inner().as_bytes() {
            b"p" => {
                self.pstyle = None;
                self.outline = None;
                self.jc = None;
                self.num_id = None;
                self.num_lvl = None;
                self.bufs.push((Kind::Para, String::new()));
                if empty {
                    self.para_end();
                }
            }
            b"pPr" => {
                self.in_props += 1;
                self.in_ppr += 1;
            }
            b"rPr" => self.in_props += 1,
            b"pStyle" => self.pstyle = attr(e, "val"),
            b"outlineLvl" if self.in_ppr > 0 => {
                // A custom style can declare an outline level; that is a heading too.
                self.outline = attr_u64(e, "val").map(|v| v.min(5) as u32);
            }
            b"jc" => self.jc = attr(e, "val"),
            b"numId" => self.num_id = attr_u64(e, "val").map(|v| v as u32),
            b"ilvl" => self.num_lvl = attr_u64(e, "val").map(|v| v as u32),
            b"r" => self.fmt = RunFmt::default(),
            b"b" => self.fmt.b = flag_on(attr(e, "val")),
            b"i" => self.fmt.i = flag_on(attr(e, "val")),
            b"u" => self.fmt.u = flag_on(attr(e, "val")),
            b"strike" => self.fmt.s = flag_on(attr(e, "val")),
            b"vertAlign" => {
                let v = attr(e, "val");
                self.fmt.sup = v.as_deref() == Some("superscript");
                self.fmt.sub = v.as_deref() == Some("subscript");
            }
            b"t" => self.in_text = true,
            b"tab" if self.in_props == 0 => {
                self.ensure_fmt();
                self.emit(" ");
            }
            b"br" | b"cr" if self.in_props == 0 => {
                self.ensure_fmt();
                self.emit("<br>");
            }
            b"hyperlink" => self.open_link(e),
            b"blip" => self.emit_image(e),
            b"tbl" => {
                self.close_lists();
                self.tables.push(DocxTable::default());
            }
            b"tr" => {
                if let Some(t) = self.tables.last_mut() {
                    t.rows.push(Tr {
                        cells: Vec::new(),
                        header: false,
                    });
                }
            }
            b"trPr" => {}
            b"tblHeader" => {
                if let Some(row) = self.tables.last_mut().and_then(|t| t.rows.last_mut()) {
                    row.header = flag_on(attr(e, "val"));
                }
            }
            b"tc" => {
                if self.tables.last().is_some() {
                    let full = self
                        .tables
                        .last()
                        .map(|t| {
                            t.rows.iter().map(|r| r.cells.len()).sum::<usize>() >= MAX_TABLE_CELLS
                        })
                        .unwrap_or(false);
                    if full {
                        self.truncated = true;
                    } else {
                        if let Some(row) = self.tables.last_mut().and_then(|t| t.rows.last_mut()) {
                            row.cells.push(Tc {
                                colspan: 1,
                                restart: false,
                                cont: false,
                                html: String::new(),
                            });
                        }
                        self.bufs.push((Kind::Cell, String::new()));
                        if empty {
                            self.cell_end();
                        }
                    }
                }
            }
            b"gridSpan" => {
                if let Some(cell) = self.cur_cell_mut() {
                    if let Some(n) = attr_u64(e, "val") {
                        cell.colspan = (n as usize).clamp(1, 1_000);
                    }
                }
            }
            b"vMerge" => {
                let restart = attr(e, "val").as_deref() == Some("restart");
                if let Some(cell) = self.cur_cell_mut() {
                    cell.restart = restart;
                    cell.cont = !restart;
                }
            }
            _ => {}
        }
        if empty {
            match e.local_name().into_inner().as_bytes() {
                b"tbl" => {
                    if let Some(t) = self.tables.pop() {
                        let html = render_table(&t);
                        self.emit(&html);
                    }
                }
                b"tr" | b"tblPr" | b"tcPr" | b"tblGrid" => {}
                _ => {}
            }
        }
    }

    fn on_end(&mut self, name: &[u8]) {
        match name {
            b"p" => self.para_end(),
            b"t" => self.in_text = false,
            b"r" => self.close_fmt(),
            b"hyperlink" => {
                if self.anchors > 0 {
                    self.emit("</a>");
                    self.anchors -= 1;
                }
            }
            b"tc" => self.cell_end(),
            b"tbl" => {
                if let Some(t) = self.tables.pop() {
                    let html = render_table(&t);
                    self.emit(&html);
                }
            }
            b"pPr" => {
                self.in_props = self.in_props.saturating_sub(1);
                self.in_ppr = self.in_ppr.saturating_sub(1);
            }
            b"rPr" => self.in_props = self.in_props.saturating_sub(1),
            _ => {}
        }
    }

    fn cur_cell_mut(&mut self) -> Option<&mut Tc> {
        self.tables
            .last_mut()
            .and_then(|t| t.rows.last_mut())?
            .cells
            .last_mut()
    }

    /// Append to the buffer on top of the stack (body, paragraph or cell).
    fn emit(&mut self, s: &str) {
        if let Some((_, buf)) = self.bufs.last_mut() {
            buf.push_str(s);
        }
    }

    fn emit_escaped(&mut self, s: &str) {
        if let Some((_, buf)) = self.bufs.last_mut() {
            esc(buf, s);
        }
    }

    fn text(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        self.ensure_fmt();
        self.emit_escaped(s);
    }

    /// Open the inline tags of the current run (before its first piece of text).
    fn ensure_fmt(&mut self) {
        if !self.open_inline.is_empty() {
            return;
        }
        let f = self.fmt;
        for (tag, on) in [
            ("strong", f.b),
            ("em", f.i),
            ("u", f.u),
            ("s", f.s),
            ("sup", f.sup),
            ("sub", f.sub),
        ] {
            if on {
                self.emit(&format!("<{tag}>"));
                self.open_inline.push(tag);
            }
        }
    }

    fn close_fmt(&mut self) {
        while let Some(tag) = self.open_inline.pop() {
            self.emit(&format!("</{tag}>"));
        }
    }

    fn open_link(&mut self, e: &BytesStart<'_>) {
        let Some(id) = attr_rel(e, "id") else { return };
        let Some(rel) = self.rels.get(&id) else {
            return;
        };
        let Some(href) = safe_href(&rel.target) else {
            return;
        };
        self.emit(&format!("<a href=\"{href}\" rel=\"noopener\">"));
        self.anchors += 1;
    }

    fn emit_image(&mut self, e: &BytesStart<'_>) {
        let Some(id) = attr_rel(e, "embed") else {
            return;
        };
        let Some(uri) = self.images.get(&id) else {
            return;
        };
        self.ensure_fmt();
        self.emit(&format!("<img src=\"{uri}\" alt=\"\">"));
        self.images_shown += 1;
    }

    /// Emitting `extra` more bytes of top-level content would cross the cap.
    fn over_cap(&self, extra: usize) -> bool {
        self.bufs.len() == 1
            && self.tables.is_empty()
            && self.bufs.iter().map(|(_, b)| b.len()).sum::<usize>() + extra + 16 > MAX_HTML_BYTES
    }

    fn para_end(&mut self) {
        self.close_fmt();
        while self.anchors > 0 {
            self.emit("</a>");
            self.anchors -= 1;
        }
        let Some((Kind::Para, html)) = self.bufs.pop() else {
            // Dangling `</w:p>`: nothing of ours to close.
            if self.bufs.is_empty() {
                self.bufs.push((Kind::Body, String::new()));
            }
            return;
        };
        // Cut at a paragraph boundary: the paragraph that would cross the cap
        // is left out, so what is emitted stays balanced.
        if self.over_cap(html.len()) {
            self.truncated = true;
            self.stop = true;
            return;
        }
        let list = match self.num_id {
            Some(0) => None,
            Some(id) => Some((id, self.num_lvl.unwrap_or(0).min(8))),
            // A list only through its paragraph style ("List Bullet", "List Number"…).
            None => self
                .pstyle
                .as_deref()
                .and_then(|ps| style_numbering(self.styles, ps))
                .map(|(id, lvl)| (id, self.num_lvl.unwrap_or(lvl).min(8))),
        };
        if let Some((id, lvl)) = list {
            let kind = self.list_kind(id, lvl);
            self.open_list(lvl, kind);
            self.emit(&html);
        } else {
            self.close_lists();
            let heading = self
                .pstyle
                .as_deref()
                .and_then(|id| {
                    style_heading(id)
                        .or_else(|| self.styles.get(id).and_then(|name| style_heading(name)))
                })
                .or(self.outline.map(|l| l as usize + 1))
                .unwrap_or(0);
            if heading > 0 {
                self.emit(&format!("<h{heading}>"));
                self.emit(&html);
                self.emit(&format!("</h{heading}>"));
            } else {
                match self.align_class() {
                    Some(cls) => {
                        self.emit(&format!("<p class=\"{cls}\">"));
                    }
                    None => self.emit("<p>"),
                }
                self.emit(&html);
                self.emit("</p>");
            }
        }
    }

    fn align_class(&self) -> Option<&'static str> {
        match self.jc.as_deref() {
            Some("center") => Some("al-center"),
            Some("right") => Some("al-right"),
            Some("both") | Some("justify") | Some("distribute") => Some("al-justify"),
            _ => None,
        }
    }

    fn list_kind(&self, num_id: u32, lvl: u32) -> &'static str {
        let fmt = self
            .numbering
            .get(&num_id)
            .and_then(|m| m.get(&lvl))
            .map(String::as_str)
            .unwrap_or("");
        if OL.contains(&fmt) {
            "ol"
        } else {
            "ul"
        }
    }

    fn close_lists(&mut self) {
        while !self.list.is_empty() {
            self.emit("</li>");
            self.close_list();
        }
    }

    fn close_list(&mut self) {
        if let Some((kind, _)) = self.list.pop() {
            self.emit(if kind == "ul" { "</ul>" } else { "</ol>" });
        }
    }

    /// Make sure a list of `kind` exists at `lvl` and open the `<li>` of this
    /// paragraph. A parent `<li>` is left open while a deeper list is emitted,
    /// so a nested list lands *inside* the parent item (how browsers nest them).
    fn open_list(&mut self, lvl: u32, kind: &'static str) {
        // Items deeper than this paragraph end here.
        while self.list.len() > lvl as usize + 1 {
            self.emit("</li>");
            self.close_list();
        }
        // The previous item at the same level ends here; a list of the other kind
        // (bullets ↔ numbers) is replaced.
        if self.list.len() == lvl as usize + 1 {
            self.emit("</li>");
            if self.list.last().is_some_and(|(k, _)| *k != kind) {
                self.close_list();
            }
        }
        while self.list.len() < lvl as usize + 1 {
            self.emit(if kind == "ul" { "<ul>" } else { "<ol>" });
            self.list.push((kind, lvl));
        }
        self.emit("<li>");
    }

    fn cell_end(&mut self) {
        let Some((Kind::Cell, html)) = self.bufs.pop() else {
            return;
        };
        if let Some(cell) = self.cur_cell_mut() {
            cell.html = html;
        }
    }

    /// Close whatever the (possibly truncated) XML left open.
    fn finish(mut self) -> (String, usize, bool) {
        // Paragraphs / cells whose end tag never arrived.
        let mut guard = 0usize;
        while self.bufs.len() > 1 && guard < 100 {
            guard += 1;
            match self.bufs.last() {
                Some((Kind::Para, _)) => self.para_end(),
                Some((Kind::Cell, _)) => self.cell_end(),
                _ => break,
            }
        }
        self.close_lists();
        while let Some(t) = self.tables.pop() {
            let html = render_table(&t);
            if self.over_cap(html.len()) {
                self.truncated = true;
                break;
            }
            self.emit(&html);
        }
        let html = match self.bufs.pop() {
            Some((_, s)) => s,
            None => String::new(),
        };
        let html = if html.len() > MAX_HTML_BYTES {
            self.truncated = true;
            let mut end = MAX_HTML_BYTES;
            while end > 0 && !html.is_char_boundary(end) {
                end -= 1;
            }
            // never end in the middle of a tag
            if let Some(gt) = html[..end].rfind('>') {
                end = gt + 1;
            }
            html[..end].to_string()
        } else {
            html
        };
        (html, self.images_shown, self.truncated)
    }
}

/// `<table>` of a `w:tbl`, resolving `w:gridSpan` (colspan) and `w:vMerge`
/// (rowspan; continued cells are folded into the restarting cell).
fn render_table(t: &DocxTable) -> String {
    if t.rows.is_empty() {
        return String::new();
    }
    let rows = &t.rows;
    let mut starts: Vec<Vec<usize>> = Vec::with_capacity(rows.len());
    for row in rows {
        let mut col = 0usize;
        let mut v = Vec::with_capacity(row.cells.len());
        for c in &row.cells {
            v.push(col);
            col += c.colspan.max(1);
        }
        starts.push(v);
    }
    let mut skip: Vec<Vec<bool>> = rows.iter().map(|r| vec![false; r.cells.len()]).collect();
    let mut rowspan: Vec<Vec<usize>> = rows.iter().map(|r| vec![1usize; r.cells.len()]).collect();
    for r in 0..rows.len() {
        for i in 0..rows[r].cells.len() {
            if skip[r][i] || !rows[r].cells[i].restart {
                continue;
            }
            let col = starts[r][i];
            let mut rr = r + 1;
            while rr < rows.len() {
                let next = (0..rows[rr].cells.len())
                    .find(|j| !skip[rr][*j] && starts[rr][*j] == col && rows[rr].cells[*j].cont);
                match next {
                    Some(j) => {
                        skip[rr][j] = true;
                        rowspan[r][i] += 1;
                        rr += 1;
                    }
                    None => break,
                }
            }
        }
    }
    let mut out = String::from("<table>");
    // Leading rows marked `w:tblHeader` become `<thead>`.
    let head_rows = rows.iter().take_while(|r| r.header).count();
    for (r, row) in rows.iter().enumerate() {
        if r == 0 {
            out.push_str(if head_rows > 0 { "<thead>" } else { "<tbody>" });
        } else if r == head_rows {
            out.push_str("</thead><tbody>");
        }
        out.push_str("<tr>");
        for (i, c) in row.cells.iter().enumerate() {
            if skip[r][i] {
                continue;
            }
            let tag = if r < head_rows { "th" } else { "td" };
            let mut attrs = String::new();
            if c.colspan > 1 {
                attrs.push_str(&format!(" colspan=\"{}\"", c.colspan));
            }
            if rowspan[r][i] > 1 {
                attrs.push_str(&format!(" rowspan=\"{}\"", rowspan[r][i]));
            }
            out.push_str(&format!("<{tag}{attrs}>{}", c.html));
            out.push_str(&format!("</{tag}>"));
        }
        out.push_str("</tr>");
        if r + 1 == rows.len() {
            out.push_str(if r + 1 == head_rows {
                "</thead>"
            } else {
                "</tbody>"
            });
        }
    }
    out.push_str("</table>");
    out
}

// ── Spreadsheets (.xlsx / .xlsm / .xls / .ods) ──────────────────────────────

/// Workbook → `{ kind:"sheet", sheets:[…], n_sheets, truncated }`.
pub fn preview_sheet(name: &str, bytes: &[u8]) -> Result<Value, PreviewError> {
    let ext = documents::ext_of(name);
    if !matches!(ext.as_str(), "xlsx" | "xlsm" | "xls" | "ods") {
        return Err(unsupported(format!(".{ext} is not a spreadsheet.")));
    }
    check_size(bytes)?;
    // `calamine` is hardened against malformed workbooks, but a panic in a
    // desktop app is worse than a preview error, so the whole read runs inside
    // a guard (same pattern as the PDF reader in `documents`).
    let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        read_sheet(bytes).map_err(|e| corrupt(format!("This spreadsheet could not be opened: {e}")))
    }));
    match built {
        Ok(res) => res,
        Err(_) => Err(corrupt("This spreadsheet could not be opened.")),
    }
}

fn read_sheet(bytes: &[u8]) -> Result<Value, calamine::Error> {
    let mut wb = calamine::open_workbook_auto_from_rs(Cursor::new(bytes))?;
    let names = wb.sheet_names();
    let mut sheets: Vec<Value> = Vec::new();
    for (i, name) in names.iter().enumerate().take(MAX_SHEETS) {
        let range = match wb.worksheet_range_at(i) {
            Some(Ok(r)) => r,
            // A sheet that cannot be read is reported as empty, the rest of the
            // workbook is still previewed.
            _ => calamine::Range::empty(),
        };
        sheets.push(sheet_json(name, &range));
    }
    Ok(json!({
        "kind": "sheet",
        "sheets": sheets,
        "n_sheets": names.len(),
        "truncated": names.len() > MAX_SHEETS,
    }))
}

fn sheet_json(name: &str, range: &calamine::Range<calamine::Data>) -> Value {
    let wide = range.width() > MAX_SHEET_COLS;
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut tall = false;
    for row in range.rows() {
        if rows.len() >= MAX_SHEET_ROWS {
            tall = true;
            break;
        }
        rows.push(row.iter().take(MAX_SHEET_COLS).map(cell_text).collect());
    }
    // Trailing empty rows / columns carry no information.
    while rows.last().is_some_and(|r| r.iter().all(|s| s.is_empty())) {
        rows.pop();
    }
    let mut last_col = 0usize;
    for r in &rows {
        for (j, s) in r.iter().enumerate() {
            if !s.is_empty() {
                last_col = last_col.max(j + 1);
            }
        }
    }
    let out_w = last_col.min(MAX_SHEET_COLS);
    for r in rows.iter_mut() {
        r.resize(out_w, String::new());
    }
    json!({
        "name": name,
        "rows": rows,
        // Real size of the sheet, even when the caps below cut it.
        "n_rows": if tall { range.height() } else { rows.len() },
        "n_cols": if wide { range.width() } else { out_w },
        "truncated": tall || wide,
    })
}

/// One cell as the string the UI shows.
fn cell_text(d: &calamine::Data) -> String {
    use calamine::Data;
    match d {
        Data::Empty => String::new(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => fmt_float(*f),
        Data::Bool(b) => (if *b { "TRUE" } else { "FALSE" }).to_string(),
        Data::String(s) => s.clone(),
        Data::DateTime(dt) => fmt_datetime(dt),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => e.to_string(),
    }
}

/// Integers without a `.0`, otherwise up to 10 significant digits, trimmed.
fn fmt_float(f: f64) -> String {
    if !f.is_finite() {
        return "#NUM!".to_string();
    }
    if f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e6 {
        return format!("{}", f as i64);
    }
    let mag = f.abs().log10().floor() as i32;
    if !(-10..15).contains(&mag) {
        let s = format!("{:.9e}", f);
        return match s.split_once('e') {
            Some((mant, exp)) => {
                format!("{}e{exp}", mant.trim_end_matches('0').trim_end_matches('.'))
            }
            None => s,
        };
    }
    let dec = (10 - (mag + 1)).max(0) as usize;
    let mut s = format!("{:.*}", dec, f);
    if s.contains('.') {
        s = s.trim_end_matches('0').trim_end_matches('.').to_string();
    }
    s
}

/// Excel serial date: `2024-05-01`, `2024-05-01 13:45` (`:SS` when the seconds
/// are set) and `h:mm:ss` for a time / duration format.
fn fmt_datetime(dt: &calamine::ExcelDateTime) -> String {
    if dt.is_duration() {
        let v = dt.as_f64();
        let total = (v * 86_400.0).round().abs() as i64;
        let sign = if v < 0.0 { "-" } else { "" };
        return format!(
            "{sign}{}:{:02}:{:02}",
            total / 3_600,
            (total % 3_600) / 60,
            total % 60
        );
    }
    let (y, mo, d, h, mi, se, ms) = dt.to_ymd_hms_milli();
    let date = format!("{y:04}-{mo:02}-{d:02}");
    if h == 0 && mi == 0 && se == 0 && ms == 0 {
        date
    } else if se == 0 && ms == 0 {
        format!("{date} {h:02}:{mi:02}")
    } else {
        format!("{date} {h:02}:{mi:02}:{se:02}")
    }
}

// ── PowerPoint ──────────────────────────────────────────────────────────────

/// Slide deck → `{ kind:"slides", width, height, slides:[…] }` (EMU units).
pub fn preview_pptx(bytes: &[u8]) -> Result<Value, PreviewError> {
    let mut ar = open_zip(bytes)?;
    let pres = part(&mut ar, "ppt/presentation.xml", MAX_PART_BYTES)
        .ok_or_else(|| corrupt("This PowerPoint file has no presentation part."))?;
    let prels_xml = part(&mut ar, "ppt/_rels/presentation.xml.rels", MAX_SIDE_BYTES);
    let prels = prels_xml.as_deref().map(parse_rels).unwrap_or_default();
    let (width, height, order) = presentation_meta(&pres);
    let mut paths: Vec<String> = Vec::new();
    for id in &order {
        if let Some(r) = prels.get(id) {
            if let Some(p) = rel_path("ppt/", &r.target) {
                paths.push(p);
            }
        }
    }
    if paths.is_empty() {
        // No `p:sldIdLst` (or no rels): fall back to the slide parts themselves.
        paths = slide_parts(&mut ar);
    }
    let mut cache: HashMap<String, PhGeoms> = HashMap::new();
    let mut used = 0u64;
    let mut slides: Vec<Value> = Vec::new();
    for (i, path) in paths.iter().enumerate().take(MAX_SLIDES) {
        let Some(xml) = part(&mut ar, path, MAX_PART_BYTES) else {
            continue;
        };
        let base = dir_of(path);
        let rels_xml = part(&mut ar, &rels_of(path), MAX_SIDE_BYTES);
        let srels = rels_xml.as_deref().map(parse_rels).unwrap_or_default();
        let images = load_images(&mut ar, &xml, &srels, &base, &mut used);
        // Placeholder geometry is defined by the slide layout, then the master.
        let layout = rel_targets(&srels, &base, "/slideLayout")
            .into_iter()
            .next();
        let geoms = match layout {
            Some(l) => ph_geoms(&mut ar, &l, &mut cache, 0),
            None => PhGeoms::default(),
        };
        let notes = notes_of(&mut ar, &srels, &base);
        slides.push(json!({
            "n": i + 1,
            "shapes": slide_shapes(&xml, &images, &geoms),
            "notes": notes,
        }));
    }
    Ok(json!({
        "kind": "slides",
        "width": width,
        "height": height,
        "slides": slides,
    }))
}

/// Slide size and the slide order (`p:sldIdLst` → `r:id`).
fn presentation_meta(xml: &[u8]) -> (Option<i64>, Option<i64>, Vec<String>) {
    let mut w = None;
    let mut h = None;
    let mut order: Vec<String> = Vec::new();
    let mut in_lst = false;
    scan_events(xml, |ev| {
        match ev {
            Event::Start(e) | Event::Empty(e) => match e.local_name().into_inner().as_bytes() {
                b"sldSz" => {
                    w = attr_i64(&e, "cx");
                    h = attr_i64(&e, "cy");
                }
                b"sldIdLst" => in_lst = true,
                b"sldId" if in_lst && order.len() < MAX_SLIDES => {
                    if let Some(id) = attr_rel(&e, "id") {
                        order.push(id);
                    }
                }
                _ => {}
            },
            Event::End(e) if end_is(&e, "sldIdLst") => in_lst = false,
            _ => {}
        }
        true
    });
    (w, h, order)
}

/// `ppt/slides/slideN.xml` parts, numerically ordered (fallback only).
fn slide_parts(ar: &mut Zip<'_>) -> Vec<String> {
    let mut found: Vec<(u64, String)> = Vec::new();
    for i in 0..ar.len() {
        let Ok(f) = ar.by_index(i) else { continue };
        if let Ok(name) = f.name() {
            let name = name.to_string();
            let Some(stem) = name
                .strip_prefix("ppt/slides/slide")
                .and_then(|s| s.strip_suffix(".xml"))
            else {
                continue;
            };
            if let Ok(n) = stem.parse::<u64>() {
                found.push((n, name));
            }
        }
    }
    found.sort();
    found.into_iter().map(|(_, p)| p).collect()
}

/// Placeholder geometry of a slide layout (`own`) plus its master (`master`).
#[derive(Debug, Default, Clone)]
struct PhGeoms {
    own: HashMap<String, Geom>,
    master: HashMap<String, Geom>,
}

impl PhGeoms {
    fn find(&self, ph_type: Option<&str>, idx: Option<&str>) -> Option<Geom> {
        let keys = [
            idx.map(|i| format!("i{i}")),
            ph_type.map(|t| format!("t{t}")),
        ];
        for map in [&self.own, &self.master] {
            for k in keys.iter().flatten() {
                if let Some(g) = map.get(k) {
                    return Some(*g);
                }
            }
        }
        None
    }
}

#[derive(Debug, Default, Clone, Copy)]
struct Geom {
    x: i64,
    y: i64,
    w: i64,
    h: i64,
}

/// The two pieces of an `a:xfrm`: `<a:off x y/>` and `<a:ext cx cy/>`.
type OffExt = (Option<(i64, i64)>, Option<(i64, i64)>);

fn ph_geoms(
    ar: &mut Zip<'_>,
    path: &str,
    cache: &mut HashMap<String, PhGeoms>,
    depth: u32,
) -> PhGeoms {
    if let Some(g) = cache.get(path) {
        return g.clone();
    }
    let mut geoms = PhGeoms::default();
    if depth < 3 {
        if let Some(xml) = part(ar, path, MAX_SIDE_BYTES) {
            geoms.own = parse_ph_geoms(&xml);
            let rels_xml = part(ar, &rels_of(path), MAX_SIDE_BYTES);
            let rels = rels_xml.as_deref().map(parse_rels).unwrap_or_default();
            if let Some(master) = rel_targets(&rels, &dir_of(path), "/slideMaster").first() {
                let m = ph_geoms(ar, master, cache, depth + 1);
                geoms.master = m.own;
            }
        }
    }
    cache.insert(path.to_string(), geoms.clone());
    geoms
}

/// `ph type/idx → a:xfrm` of every placeholder defined by a layout / master.
fn parse_ph_geoms(xml: &[u8]) -> HashMap<String, Geom> {
    let mut out = HashMap::new();
    let mut ph_type: Option<String> = None;
    let mut ph_idx: Option<String> = None;
    let mut geom: Option<OffExt> = None;
    let mut in_sp = false;
    let mut in_xfrm = false;
    scan_events(xml, |ev| {
        match ev {
            Event::Start(e) | Event::Empty(e) => match e.local_name().into_inner().as_bytes() {
                b"sp" => {
                    in_sp = true;
                    ph_type = None;
                    ph_idx = None;
                    geom = None;
                }
                b"ph" if in_sp => {
                    ph_type = attr(&e, "type");
                    ph_idx = attr(&e, "idx");
                }
                b"xfrm" if in_sp => {
                    in_xfrm = true;
                    geom = Some((None, None));
                }
                b"off" if in_xfrm => {
                    if let (Some(x), Some(y)) = (attr_i64(&e, "x"), attr_i64(&e, "y")) {
                        if let Some(g) = geom.as_mut() {
                            g.0 = Some((x, y))
                        }
                    }
                }
                b"ext" if in_xfrm => {
                    if let (Some(cx), Some(cy)) = (attr_i64(&e, "cx"), attr_i64(&e, "cy")) {
                        if let Some(g) = geom.as_mut() {
                            g.1 = Some((cx, cy))
                        }
                    }
                }
                _ => {}
            },
            Event::End(e) => {
                let n = e.local_name().into_inner().as_bytes();
                if n == b"xfrm" {
                    in_xfrm = false;
                } else if n == b"sp" && in_sp {
                    if let Some((Some((x, y)), Some((w, h)))) = geom {
                        let g = Geom { x, y, w, h };
                        if let Some(i) = ph_idx.as_deref() {
                            out.insert(format!("i{i}"), g);
                        }
                        if let Some(t) = ph_type.as_deref() {
                            out.entry(format!("t{t}")).or_insert(g);
                        }
                    }
                    in_sp = false;
                    geom = None;
                }
            }
            _ => {}
        }
        true
    });
    out
}

/// Notes text of the slide (body placeholder only), `""` when it has none.
fn notes_of(ar: &mut Zip<'_>, rels: &HashMap<String, Rel>, base: &str) -> String {
    for p in rel_targets(rels, base, "/notesSlide") {
        if let Some(xml) = part(ar, &p, MAX_SIDE_BYTES) {
            return notes_text(&xml);
        }
    }
    String::new()
}

fn notes_text(xml: &[u8]) -> String {
    let mut body = String::new();
    let mut other = String::new();
    let mut cur: Option<(bool, bool, String)> = None; // (is body, is slide image, text)
    let mut in_text = false;
    scan_events(xml, |ev| {
        match ev {
            Event::Start(e) => match e.local_name().into_inner().as_bytes() {
                b"sp" => cur = Some((false, false, String::new())),
                b"ph" => {
                    if let Some(c) = cur.as_mut() {
                        let t = attr(&e, "type").unwrap_or_default();
                        c.0 = t == "body";
                        c.1 = t == "sldImg";
                    }
                }
                b"t" => in_text = true,
                b"br" => {
                    if let Some(c) = cur.as_mut() {
                        c.2.push('\n');
                    }
                }
                _ => {}
            },
            Event::Empty(e) if is_local(&e, "br") => {
                if let Some(c) = cur.as_mut() {
                    c.2.push('\n');
                }
            }
            Event::End(e) => match e.local_name().into_inner().as_bytes() {
                b"t" => in_text = false,
                b"p" => {
                    if let Some(c) = cur.as_mut() {
                        if !c.2.is_empty() {
                            c.2.push('\n');
                        }
                    }
                }
                b"sp" => {
                    if let Some((is_body, is_img, text)) = cur.take() {
                        let text = text.trim_matches('\n').to_string();
                        if is_body {
                            if body.is_empty() {
                                body = text;
                            }
                        } else if !is_img && other.is_empty() {
                            other = text;
                        }
                    }
                }
                _ => {}
            },
            Event::Text(t) if in_text => {
                if let Some(c) = cur.as_mut() {
                    c.2.push_str(&t.xml10_content());
                }
            }
            Event::GeneralRef(r) if in_text => {
                if let (Some(s), Some(c)) = (resolved_ref(&r), cur.as_mut()) {
                    c.2.push_str(&s);
                }
            }
            _ => {}
        }
        true
    });
    if body.is_empty() {
        other
    } else {
        body
    }
}

// ── PPTX: shape walk ────────────────────────────────────────────────────────

/// Child → slide affine map of the open `<p:grpSp>` chain (EMU, scale + shift).
#[derive(Debug, Clone, Copy)]
struct Map {
    sx: f64,
    sy: f64,
    tx: f64,
    ty: f64,
}

impl Map {
    const ID: Map = Map {
        sx: 1.0,
        sy: 1.0,
        tx: 0.0,
        ty: 0.0,
    };
    fn point(&self, x: i64, y: i64) -> (i64, i64) {
        (
            (x as f64 * self.sx + self.tx).round() as i64,
            (y as f64 * self.sy + self.ty).round() as i64,
        )
    }
    fn size(&self, w: i64, h: i64) -> (i64, i64) {
        (
            (w as f64 * self.sx).round() as i64,
            (h as f64 * self.sy).round() as i64,
        )
    }
}

#[derive(Debug, Default, Clone)]
struct GrpXfrm {
    off: Option<(i64, i64)>,
    ext: Option<(i64, i64)>,
    ch_off: Option<(i64, i64)>,
    ch_ext: Option<(i64, i64)>,
}

/// Compose a group's child-space transform with the parent's.
fn compose(parent: Map, g: &GrpXfrm) -> Map {
    let (offx, offy) = g.off.unwrap_or((0, 0));
    let (extx, exty) = g.ext.unwrap_or((0, 0));
    let (choffx, choffy) = g.ch_off.unwrap_or((0, 0));
    let (chextx, chexty) = g.ch_ext.unwrap_or((0, 0));
    let kx = if chextx > 0 && extx > 0 {
        extx as f64 / chextx as f64
    } else {
        1.0
    };
    let ky = if chexty > 0 && exty > 0 {
        exty as f64 / chexty as f64
    } else {
        1.0
    };
    // child c → group space: off + (c - chOff) * (ext / chExt)
    Map {
        sx: kx * parent.sx,
        sy: ky * parent.sy,
        tx: (offx as f64 - kx * choffx as f64) * parent.sx + parent.tx,
        ty: (offy as f64 - ky * choffy as f64) * parent.sy + parent.ty,
    }
}

#[derive(Debug, Default)]
struct Run {
    text: String,
    bold: Option<bool>,
    size: Option<f64>,
}

#[derive(Debug, Default)]
struct SlidePara {
    text: String,
    level: u32,
    align: Option<String>,
    bullet: Option<bool>,
    bold_any: bool,
    bold_set: bool,
    size: Option<f64>,
    end_bold: Option<bool>,
    end_size: Option<f64>,
}

impl SlidePara {
    fn push_run(&mut self, r: &Run) {
        if self.text.len() < MAX_PARA_CHARS {
            self.text.push_str(&r.text);
        }
        if let Some(b) = r.bold {
            self.bold_set = true;
            if b {
                self.bold_any = true;
            }
        }
        if self.size.is_none() {
            self.size = r.size;
        }
    }

    fn into_json(self) -> Value {
        let bold = if self.bold_set {
            self.bold_any
        } else {
            self.end_bold.unwrap_or(false)
        };
        let size = self.size.or(self.end_size);
        let size = match size {
            Some(s) => {
                if s.fract() == 0.0 {
                    json!(s as i64)
                } else {
                    json!(s)
                }
            }
            None => Value::Null,
        };
        json!({
            "text": self.text,
            "level": self.level,
            "bold": bold,
            "size": size,
            "align": self.align,
            "bullet": self.bullet.unwrap_or(false),
        })
    }
}

#[derive(Debug, Default)]
struct SpAcc {
    /// `"text"` or `"image"`.
    kind: &'static str,
    off: Option<(i64, i64)>,
    ext: Option<(i64, i64)>,
    ph_type: Option<String>,
    ph_idx: Option<String>,
    paras: Vec<SlidePara>,
    src: Option<String>,
    has_body: bool,
}

struct Walk<'a> {
    images: &'a HashMap<String, String>,
    geoms: &'a PhGeoms,
    shapes: Vec<Value>,
    maps: Vec<Map>,
    grp: Option<GrpXfrm>,
    sp: Option<SpAcc>,
    frame: Option<OffExt>,
    table: Option<Vec<Vec<String>>>,
    row: Option<Vec<String>>,
    cell: Option<String>,
    para: Option<SlidePara>,
    run: Option<Run>,
    in_text: bool,
    in_xfrm: usize,
}

fn slide_shapes(xml: &[u8], images: &HashMap<String, String>, geoms: &PhGeoms) -> Vec<Value> {
    let mut w = Walk {
        images,
        geoms,
        shapes: Vec::new(),
        maps: Vec::new(),
        grp: None,
        sp: None,
        frame: None,
        table: None,
        row: None,
        cell: None,
        para: None,
        run: None,
        in_text: false,
        in_xfrm: 0,
    };
    scan_events(xml, |ev| w.on_event(ev));
    w.shapes
}

impl<'a> Walk<'a> {
    fn on_event(&mut self, ev: Event<'_>) -> bool {
        match ev {
            Event::Start(e) => self.on_start(&e),
            Event::Empty(e) => self.on_start(&e),
            Event::End(e) => self.on_end(e.local_name().into_inner().as_bytes()),
            Event::Text(t) if self.in_text => self.text(&t.xml10_content()),
            Event::GeneralRef(r) if self.in_text => {
                if let Some(s) = resolved_ref(&r) {
                    self.text(&s);
                }
            }
            _ => {}
        }
        true
    }

    fn map(&self) -> Map {
        self.maps.last().copied().unwrap_or(Map::ID)
    }

    fn on_start(&mut self, e: &BytesStart<'_>) {
        match e.local_name().into_inner().as_bytes() {
            b"grpSp" => {
                self.maps.push(Map::ID);
                self.grp = Some(GrpXfrm::default());
            }
            b"sp" | b"cxnSp" => {
                self.sp = Some(SpAcc {
                    kind: "text",
                    ..SpAcc::default()
                })
            }
            b"pic" => {
                self.sp = Some(SpAcc {
                    kind: "image",
                    ..SpAcc::default()
                })
            }
            b"graphicFrame" => self.frame = Some((None, None)),
            b"xfrm" => self.in_xfrm += 1,
            b"off" if self.in_xfrm > 0 => {
                let xy = match (attr_i64(e, "x"), attr_i64(e, "y")) {
                    (Some(x), Some(y)) => Some((x, y)),
                    _ => None,
                };
                self.set_off(xy);
            }
            b"ext" if self.in_xfrm > 0 => {
                let xy = match (attr_i64(e, "cx"), attr_i64(e, "cy")) {
                    (Some(x), Some(y)) => Some((x, y)),
                    _ => None,
                };
                self.set_ext(xy);
            }
            b"chOff" if self.in_xfrm > 0 => {
                if let Some(g) = self.grp.as_mut() {
                    g.ch_off = match (attr_i64(e, "x"), attr_i64(e, "y")) {
                        (Some(x), Some(y)) => Some((x, y)),
                        _ => None,
                    };
                }
            }
            b"chExt" if self.in_xfrm > 0 => {
                if let Some(g) = self.grp.as_mut() {
                    g.ch_ext = match (attr_i64(e, "cx"), attr_i64(e, "cy")) {
                        (Some(x), Some(y)) => Some((x, y)),
                        _ => None,
                    };
                }
            }
            b"ph" => {
                if let Some(sp) = self.sp.as_mut() {
                    sp.ph_type = attr(e, "type");
                    sp.ph_idx = attr(e, "idx");
                }
            }
            b"txBody" => {
                if let Some(sp) = self.sp.as_mut() {
                    sp.has_body = true;
                }
            }
            b"blip" => {
                if let (Some(sp), Some(id)) = (self.sp.as_mut(), attr_rel(e, "embed")) {
                    sp.src = self.images.get(&id).cloned();
                }
            }
            b"tbl" => self.table = Some(Vec::new()),
            b"tr" => {
                if self.table.is_some() {
                    self.row = Some(Vec::new());
                }
            }
            b"tc" => self.cell = Some(String::new()),
            b"p" => self.para = Some(SlidePara::default()),
            b"pPr" => {
                if let Some(p) = self.para.as_mut() {
                    p.level = attr_u64(e, "lvl").unwrap_or(0) as u32;
                    p.align = attr(e, "algn");
                }
            }
            b"buNone" => {
                if let Some(p) = self.para.as_mut() {
                    p.bullet = Some(false);
                }
            }
            b"buChar" | b"buAutoNum" => {
                if let Some(p) = self.para.as_mut() {
                    p.bullet = Some(true);
                }
            }
            b"r" | b"fld" => self.run = Some(Run::default()),
            b"rPr" => self.read_run_props(e, false),
            b"endParaRPr" => self.read_run_props(e, true),
            b"t" => self.in_text = true,
            b"br" => {
                if let Some(p) = self.para.as_mut() {
                    p.text.push('\n');
                }
            }
            _ => {}
        }
    }

    fn read_run_props(&mut self, e: &BytesStart<'_>, end: bool) {
        let bold = attr(e, "b").map(|v| flag_on(Some(v)));
        let size = attr_u64(e, "sz").map(|v| v as f64 / 100.0);
        if end {
            if let Some(p) = self.para.as_mut() {
                p.end_bold = bold;
                p.end_size = size;
            }
        } else if let Some(r) = self.run.as_mut() {
            r.bold = bold;
            r.size = size;
        }
    }

    fn set_off(&mut self, xy: Option<(i64, i64)>) {
        if let Some(sp) = self.sp.as_mut() {
            sp.off = xy;
        } else if let Some(f) = self.frame.as_mut() {
            f.0 = xy;
        } else if let Some(g) = self.grp.as_mut() {
            g.off = xy;
        }
    }

    fn set_ext(&mut self, xy: Option<(i64, i64)>) {
        if let Some(sp) = self.sp.as_mut() {
            sp.ext = xy;
        } else if let Some(f) = self.frame.as_mut() {
            f.1 = xy;
        } else if let Some(g) = self.grp.as_mut() {
            g.ext = xy;
        }
    }

    fn text(&mut self, s: &str) {
        if self.run.is_none() && self.para.is_some() {
            self.run = Some(Run::default());
        }
        if let Some(r) = self.run.as_mut() {
            r.text.push_str(s);
        }
    }

    fn on_end(&mut self, name: &[u8]) {
        match name {
            b"xfrm" => {
                self.in_xfrm = self.in_xfrm.saturating_sub(1);
                // A group's transform is complete: children that follow are
                // mapped through it. `maps.last()` holds the parent's map when
                // the group itself has just been pushed.
                if self.in_xfrm == 0 && self.grp.is_some() && self.sp.is_none() {
                    let g = self.grp.clone().unwrap_or_default();
                    let parent = if self.maps.len() >= 2 {
                        self.maps[self.maps.len() - 2]
                    } else {
                        Map::ID
                    };
                    let composed = compose(parent, &g);
                    if let Some(m) = self.maps.last_mut() {
                        *m = composed;
                    }
                }
            }
            b"grpSp" => {
                self.maps.pop();
                self.grp = None;
            }
            b"r" | b"fld" => {
                if let (Some(p), Some(r)) = (self.para.as_mut(), self.run.take()) {
                    p.push_run(&r);
                }
            }
            b"p" => {
                if let Some(p) = self.para.take() {
                    if let Some(c) = self.cell.as_mut() {
                        if !c.is_empty() {
                            c.push('\n');
                        }
                        c.push_str(&p.text);
                    } else if let Some(sp) = self.sp.as_mut() {
                        if sp.paras.len() < 500 {
                            sp.paras.push(p);
                        }
                    }
                }
            }
            b"tc" => {
                if let (Some(row), Some(cell)) = (self.row.as_mut(), self.cell.take()) {
                    row.push(cell.trim_matches('\n').to_string());
                }
            }
            b"tr" => {
                if let (Some(tbl), Some(row)) = (self.table.as_mut(), self.row.take()) {
                    if tbl.len() < 500 {
                        tbl.push(row);
                    }
                }
            }
            b"sp" | b"cxnSp" | b"pic" => {
                if let Some(sp) = self.sp.take() {
                    self.push_shape(sp);
                }
            }
            b"graphicFrame" => {
                let geom = self.frame.take();
                if let Some(tbl) = self.table.take() {
                    let (off, ext) = geom.unwrap_or((None, None));
                    self.push_geom_shape("table", off, ext, |o| {
                        o["rows"] = json!(tbl);
                    });
                }
            }
            _ => {}
        }
    }

    fn push_shape(&mut self, sp: SpAcc) {
        // A placeholder with no geometry of its own inherits the layout's.
        let (off, ext) = match (sp.off, sp.ext) {
            (Some(o), Some(e)) => (Some(o), Some(e)),
            _ => match self.geoms.find(sp.ph_type.as_deref(), sp.ph_idx.as_deref()) {
                Some(g) => (Some((g.x, g.y)), Some((g.w, g.h))),
                None => (None, None),
            },
        };
        if sp.kind == "text" && (!sp.has_body || sp.paras.iter().all(|p| p.text.is_empty())) {
            return;
        }
        // Body placeholders (`<p:ph idx="1"/>`, type body/obj) are bulleted by
        // the master's bodyStyle unless a paragraph says `a:buNone`; the
        // master's own bullet definitions aren't read, so assume the default.
        let body_ph = (sp.ph_type.is_some() || sp.ph_idx.is_some())
            && matches!(sp.ph_type.as_deref(), None | Some("body") | Some("obj"));
        let paras: Vec<Value> = sp
            .paras
            .into_iter()
            .map(|mut p| {
                if body_ph && p.bullet.is_none() {
                    p.bullet = Some(true);
                }
                p.into_json()
            })
            .collect();
        let kind = sp.kind;
        self.push_geom_shape(kind, off, ext, |o| {
            if kind == "image" {
                o["src"] = json!(sp.src);
            } else {
                o["paras"] = json!(paras);
                o["ph"] = json!(sp.ph_type);
            }
        });
    }

    /// Emit `{ type, x, y, w, h, … }` with the map of the open group chain.
    fn push_geom_shape<F: FnOnce(&mut Value)>(
        &mut self,
        kind: &str,
        off: Option<(i64, i64)>,
        ext: Option<(i64, i64)>,
        fill: F,
    ) {
        if self.shapes.len() >= MAX_SHAPES {
            return;
        }
        let m = self.map();
        let mut o = serde_json::Map::new();
        o.insert("type".into(), json!(kind));
        match (off, ext) {
            (Some((x, y)), Some((w, h))) => {
                let (x, y) = m.point(x, y);
                let (w, h) = m.size(w, h);
                o.insert("x".into(), json!(x));
                o.insert("y".into(), json!(y));
                o.insert("w".into(), json!(w));
                o.insert("h".into(), json!(h));
            }
            _ => {
                for k in ["x", "y", "w", "h"] {
                    o.insert(k.into(), Value::Null);
                }
            }
        }
        let mut v = Value::Object(o);
        fill(&mut v);
        self.shapes.push(v);
    }
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A real 1×1 PNG, embedded by the fixtures as `…/media/image1.png`.
    const PNG: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 240,
        31, 0, 5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];

    const XML_NS: &str = r#"xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture""#;
    const P_NS: &str = r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main""#;
    const PKG_NS: &str = r#"xmlns="http://schemas.openxmlformats.org/package/2006/relationships""#;
    const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

    /// Build a zip in memory (test fixtures only).
    fn zip_build(texts: &[(&str, &str)], bins: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opt = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, body) in texts {
            w.start_file(*name, opt).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        for (name, body) in bins {
            w.start_file(*name, opt).unwrap();
            w.write_all(body).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    const DOCX_RELS: &str = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/x" TargetMode="External"/>
        <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
        <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/vector.svg"/>
    </Relationships>"#;

    const DOCX_STYLES: &str = r#"<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="Loc1"><w:name w:val="heading 1"/></w:style>
        <w:style w:type="paragraph" w:styleId="Loc3"><w:name w:val="heading 3"/></w:style>
    </w:styles>"#;

    const DOCX_NUMBERING: &str = r#"<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>"#;

    fn docx(body: &str) -> Vec<u8> {
        let doc = format!("<w:document {XML_NS}><w:body>{body}</w:body></w:document>");
        zip_build(
            &[
                ("word/document.xml", doc.as_str()),
                ("word/_rels/document.xml.rels", DOCX_RELS),
                ("word/styles.xml", DOCX_STYLES),
                ("word/numbering.xml", DOCX_NUMBERING),
            ],
            &[
                ("word/media/image1.png", PNG),
                ("word/media/vector.svg", b"<svg/>"),
            ],
        )
    }

    #[test]
    fn docx_headings_bold_and_escaping() {
        let body = r#"
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="Loc1"/></w:pPr><w:r><w:t>Localized</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="Loc3"/></w:pPr><w:r><w:t>Third</w:t></w:r></w:p>
            <w:p><w:r><w:rPr><w:b/><w:i w:val="0"/><w:u w:val="single"/><w:strike/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:rPr><w:b w:val="false"/></w:rPr><w:t> plain &lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r></w:p>
            <w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Outlined</w:t></w:r></w:p>
            <w:p><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>x</w:t></w:r><w:r><w:t>a</w:t><w:br/><w:t>b</w:t><w:tab/><w:t>c</w:t></w:r></w:p>
        "#;
        let v = preview_docx(&docx(body)).unwrap();
        assert_eq!(v["kind"], "docx");
        let html = v["html"].as_str().unwrap();
        assert!(html.contains("<h1>Title</h1>"), "{html}");
        assert!(html.contains("<h1>Localized</h1>"), "{html}");
        assert!(html.contains("<h3>Third</h3>"), "{html}");
        // a custom style that only declares an outline level is a heading too
        assert!(html.contains("<h2>Outlined</h2>"), "{html}");
        // bold + underline + strike on, italic off (`w:i w:val="0"`).
        assert!(
            html.contains("<strong><u><s>Bold</s></u></strong>"),
            "{html}"
        );
        assert!(!html.contains("<em>"), "{html}");
        // text can never become markup
        assert!(
            html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"),
            "{html}"
        );
        assert!(!html.contains("<script"), "{html}");
        assert!(html.contains("<sup>x</sup>"), "{html}");
        assert!(html.contains("a<br>b c"), "{html}");
        assert_eq!(v["truncated"], false);
    }

    #[test]
    fn docx_lists_from_paragraph_styles() {
        let styles: &[u8] = br#"<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:style w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
            <w:style w:styleId="MyList"><w:name w:val="My List"/><w:basedOn w:val="ListNumber"/></w:style>
            <w:style w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
        </w:styles>"#;
        let styles = parse_style_names(styles);
        assert_eq!(style_numbering(&styles, "ListBullet"), Some((1, 0)));
        assert_eq!(style_numbering(&styles, "MyList"), Some((2, 0)));
        assert_eq!(style_numbering(&styles, "Normal"), None);
        let numbering = parse_numbering(DOCX_NUMBERING.as_bytes());
        let body = r#"<w:p><w:pPr><w:pStyle w:val="ListBullet"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="ListBullet"/></w:pPr><w:r><w:t>b</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="MyList"/></w:pPr><w:r><w:t>one</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="ListBullet"/><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr><w:r><w:t>off</w:t></w:r></w:p>"#;
        let xml = format!("<w:document {XML_NS}><w:body>{body}</w:body></w:document>");
        let (html, _, _) = docx_html(xml.as_bytes(), &HashMap::new(), &styles, &numbering, &HashMap::new());
        assert_eq!(html, "<ul><li>a</li><li>b</li></ul><ol><li>one</li></ol><p>off</p>", "{html}");
    }

    #[test]
    fn docx_alignment_and_lists() {
        let body = r#"
            <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>Centered</w:t></w:r></w:p>
            <w:p><w:pPr><w:jc w:val="both"/></w:pPr><w:r><w:t>Justified</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>sub</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>bullet</w:t></w:r></w:p>
            <w:p><w:r><w:t>after</w:t></w:r></w:p>
        "#;
        let html = preview_docx(&docx(body)).unwrap()["html"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            html.contains("<p class=\"al-center\">Centered</p>"),
            "{html}"
        );
        assert!(
            html.contains("<p class=\"al-justify\">Justified</p>"),
            "{html}"
        );
        // decimal → ol, bullet → ul; nesting follows w:ilvl and lands inside the
        // parent item, lists stay balanced.
        assert!(
            html.contains(
                "<ol><li>one<ol><li>sub</li></ol></li></ol><ul><li>bullet</li></ul><p>after</p>"
            ),
            "{html}"
        );
    }

    #[test]
    fn docx_table_colspan_rowspan_and_header() {
        let body = r#"
            <w:tbl>
              <w:tr><w:trPr><w:tblHeader/></w:trPr>
                <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>M</w:t></w:r></w:p></w:tc>
                <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Wide</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:tcPr><w:vMerge/></w:tcPr></w:tc>
                <w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
        "#;
        let html = preview_docx(&docx(body)).unwrap()["html"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(html.starts_with("<table><thead><tr>"), "{html}");
        assert!(html.contains("<th rowspan=\"2\"><p>M</p></th>"), "{html}");
        assert!(
            html.contains("<th colspan=\"2\"><p>Wide</p></th>"),
            "{html}"
        );
        assert!(
            html.contains("<tbody><tr><td><p>b</p></td><td><p>c</p></td></tr>"),
            "{html}"
        );
        assert!(html.ends_with("</tbody></table>"), "{html}");
    }

    #[test]
    fn docx_links_images_and_escapes() {
        let body = r#"
            <w:p><w:hyperlink r:id="rId2"><w:r><w:t>link</w:t></w:r></w:hyperlink><w:hyperlink r:id="rId3"><w:r><w:t>bad</w:t></w:r></w:hyperlink></w:p>
            <w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
            <w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId4"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
        "#;
        let v = preview_docx(&docx(body)).unwrap();
        let html = v["html"].as_str().unwrap();
        assert!(
            html.contains("<a href=\"https://example.com/x\" rel=\"noopener\">link</a>bad"),
            "{html}"
        );
        assert!(!html.contains("javascript"), "{html}");
        assert!(html.contains("<img src=\"data:image/png;base64,"), "{html}");
        assert!(html.contains("alt=\"\">"), "{html}");
        // svg is skipped, so only the png is inlined
        assert_eq!(v["images"], 1);
        assert_eq!(html.matches("<img ").count(), 1, "{html}");
    }

    #[test]
    fn docx_skips_oversized_images() {
        let big = vec![0u8; (MAX_IMAGE_BYTES + 1024) as usize];
        let mut png = PNG.to_vec();
        png.extend_from_slice(&big);
        let doc = r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body></w:document>"#;
        let bytes = zip_build(
            &[
                ("word/document.xml", doc),
                ("word/_rels/document.xml.rels", DOCX_RELS),
            ],
            &[("word/media/image1.png", &png)],
        );
        let v = preview_docx(&bytes).unwrap();
        assert_eq!(v["images"], 0);
        assert!(!v["html"].as_str().unwrap().contains("<img"));
    }

    #[test]
    fn docx_html_is_capped_at_a_paragraph_boundary() {
        let mut body = String::new();
        for i in 0..200_000 {
            body.push_str(&format!(
                "<w:p><w:r><w:t>line {i} xxxxxxxxxxxxxxxxxxxx</w:t></w:r></w:p>"
            ));
        }
        let v = preview_docx(&docx(&body)).unwrap();
        let html = v["html"].as_str().unwrap();
        assert_eq!(v["truncated"], true, "expected truncation");
        assert!(html.len() <= MAX_HTML_BYTES, "{}", html.len());
        // cut at a paragraph end: every opened tag is closed again
        assert!(html.ends_with("</p>"), "{}", &html[html.len() - 20..]);
        assert_eq!(html.matches("<p>").count(), html.matches("</p>").count());
    }

    #[test]
    fn docx_encrypted_is_unsupported() {
        let bytes = zip_build(
            &[
                ("EncryptionInfo", "x"),
                ("word/document.xml", "<w:document/>"),
            ],
            &[],
        );
        match preview_docx(&bytes) {
            Err(PreviewError::Unsupported(m)) => assert!(m.contains("password"), "{m}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn docx_nested_tables_and_tab_stops() {
        let body = r#"
            <w:tbl><w:tr><w:tc>
                <w:tbl><w:tr><w:tc><w:p><w:r><w:t>inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
                <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t></w:r></w:p>
            </w:tc></w:tr></w:tbl>
        "#;
        let html = preview_docx(&docx(body)).unwrap()["html"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            html.contains("<table><tbody><tr><td><table><tbody><tr><td><p>inner</p></td></tr></tbody></table><p>a b</p></td></tr></tbody></table>"),
            "{html}"
        );
    }

    #[test]
    fn docx_hyperlink_without_a_safe_target_stays_text() {
        let body = r#"<w:p><w:hyperlink w:anchor="_Toc1"><w:r><w:t>internal</w:t></w:r></w:hyperlink></w:p>"#;
        let html = preview_docx(&docx(body)).unwrap()["html"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(html.contains("<p>internal</p>"), "{html}");
        assert!(!html.contains("<a "), "{html}");
    }

    #[test]
    fn docx_unclosed_markup_still_gives_balanced_html() {
        // a truncated `word/document.xml` must not leak unbalanced tags
        let html = preview_docx(&docx("<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>cut")).unwrap()["html"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(html, "<p><strong>cut</strong></p>");
    }

    // ── spreadsheets ────────────────────────────────────────────────────────

    fn xlsx(sheet_xml: &str, sheets: &str, rels: &str) -> Vec<u8> {
        zip_build(
            &[
                (
                    "[Content_Types].xml",
                    r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>"#,
                ),
                (
                    "_rels/.rels",
                    &format!(
                        r#"<Relationships {PKG_NS}><Relationship Id="rId1" Type="{REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>"#
                    ),
                ),
                (
                    "xl/workbook.xml",
                    &format!(
                        r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>{sheets}</sheets></workbook>"#
                    ),
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    &format!(r#"<Relationships {PKG_NS}>{rels}</Relationships>"#),
                ),
                (
                    "xl/styles.xml",
                    r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0"/><xf numFmtId="14" fontId="0" fillId="0"/></cellXfs></styleSheet>"#,
                ),
                ("xl/worksheets/sheet1.xml", sheet_xml),
            ],
            &[],
        )
    }

    const SHEET1: &str = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
        <row r="1"><c r="A1" t="str"><v>name</v></c><c r="B1"><v>42</v></c><c r="C1" t="b"><v>1</v></c><c r="D1" t="e"><v>#DIV/0!</v></c></row>
        <row r="2"><c r="A2" s="1"><v>45413</v></c><c r="B2" s="1"><v>45413.572916666664</v></c><c r="D2"><v>1.23456789012345</v></c></row>
        <row r="3"><c r="B3"><v>3.5</v></c></row>
        <row r="7"></row>
    </sheetData></worksheet>"#;

    #[test]
    fn sheet_renders_numbers_dates_bools_and_errors() {
        let book = xlsx(
            SHEET1,
            r#"<sheet name="Sheet1" sheetId="1" r:id="rId1"/>"#,
            &format!(
                r#"<Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/>"#
            ),
        );
        let v = preview_sheet("book.xlsx", &book).unwrap();
        assert_eq!(v["kind"], "sheet");
        let sheet = &v["sheets"][0];
        assert_eq!(sheet["name"], "Sheet1");
        assert_eq!(
            sheet["rows"],
            json!([
                ["name", "42", "TRUE", "#DIV/0!"],
                ["2024-05-01", "2024-05-01 13:45", "", "1.23456789"],
                ["", "3.5", "", ""]
            ])
        );
        // trailing empty rows / columns trimmed, nothing capped
        assert_eq!(sheet["n_rows"], 3);
        assert_eq!(sheet["n_cols"], 4);
        assert_eq!(sheet["truncated"], false);
        assert_eq!(v["n_sheets"], 1);
    }

    #[test]
    fn sheet_is_capped_and_reports_the_real_size() {
        let mut xml = String::from(
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
        );
        for r in 1..=(MAX_SHEET_ROWS + 1) {
            xml.push_str(&format!(
                "<row r=\"{r}\"><c r=\"A{r}\"><v>{r}</v></c></row>"
            ));
        }
        xml.push_str("</sheetData></worksheet>");
        let book = xlsx(
            &xml,
            r#"<sheet name="Big" sheetId="1" r:id="rId1"/>"#,
            &format!(
                r#"<Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/>"#
            ),
        );
        let v = preview_sheet("big.xlsx", &book).unwrap();
        let sheet = &v["sheets"][0];
        assert_eq!(sheet["rows"].as_array().unwrap().len(), MAX_SHEET_ROWS);
        assert_eq!(sheet["n_rows"], MAX_SHEET_ROWS + 1);
        assert_eq!(sheet["n_cols"], 1);
        assert_eq!(sheet["truncated"], true);
    }

    #[test]
    fn sheet_previews_at_most_twenty_sheets() {
        let mut texts = vec![
            (
                "[Content_Types].xml".to_string(),
                r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>"#.to_string(),
            ),
            (
                "_rels/.rels".to_string(),
                format!(r#"<Relationships {PKG_NS}><Relationship Id="rId1" Type="{REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>"#),
            ),
            (
                "xl/workbook.xml".to_string(),
                format!(
                    r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>{}</sheets></workbook>"#,
                    (1..=21)
                        .map(|i| format!(r#"<sheet name="S{i}" sheetId="{i}" r:id="rId{i}"/>"#))
                        .collect::<String>()
                ),
            ),
            (
                "xl/_rels/workbook.xml.rels".to_string(),
                format!(
                    r#"<Relationships {PKG_NS}>{}</Relationships>"#,
                    (1..=21)
                        .map(|i| format!(r#"<Relationship Id="rId{i}" Type="{REL}/worksheet" Target="worksheets/sheet{i}.xml"/>"#))
                        .collect::<String>()
                ),
            ),
        ];
        for i in 1..=21 {
            texts.push((
                format!("xl/worksheets/sheet{i}.xml"),
                format!(r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>{i}</v></c></row></sheetData></worksheet>"#),
            ));
        }
        let owned: Vec<(&str, &str)> = texts
            .iter()
            .map(|(n, b)| (n.as_str(), b.as_str()))
            .collect();
        let v = preview_sheet("many.xlsx", &zip_build(&owned, &[])).unwrap();
        assert_eq!(v["sheets"].as_array().unwrap().len(), MAX_SHEETS);
        assert_eq!(v["n_sheets"], 21);
        assert_eq!(v["truncated"], true);
    }

    #[test]
    fn sheet_number_formatting() {
        assert_eq!(fmt_float(42.0), "42");
        assert_eq!(fmt_float(-3.5), "-3.5");
        assert_eq!(fmt_float(1.0 / 3.0), "0.3333333333");
        assert_eq!(fmt_float(123456789012345678.0), "1.23456789e17");
        assert_eq!(fmt_float(1e20), "1e20");
        assert_eq!(fmt_float(2e-15), "2e-15");
        assert_eq!(fmt_float(f64::NAN), "#NUM!");
    }

    #[test]
    fn sheet_rejects_non_spreadsheets() {
        assert!(matches!(
            preview_sheet("notes.txt", b"hello"),
            Err(PreviewError::Unsupported(_))
        ));
        assert!(matches!(
            preview_sheet("book.xlsx", b"definitely not a workbook"),
            Err(PreviewError::Corrupt(_))
        ));
    }

    // ── PowerPoint ──────────────────────────────────────────────────────────

    fn deck() -> Vec<u8> {
        let slide1 = format!(
            r#"<p:sld {P_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>
                <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title" idx="0"/></p:nvPr></p:nvSpPr><p:spPr/>
                  <p:txBody><a:p><a:pPr algn="ctr"/><a:r><a:rPr b="1" sz="4400"/><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>
                <p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
                  <p:spPr><a:xfrm><a:off x="100" y="200"/><a:ext cx="300" cy="400"/></a:xfrm></p:spPr>
                  <p:txBody><a:p><a:pPr lvl="1"><a:buChar char="-"/></a:pPr><a:r><a:rPr sz="1800"/><a:t>Bullet</a:t></a:r></a:p></p:txBody></p:sp>
                <p:sp><p:nvSpPr><p:cNvPr id="6" name="Date"/><p:nvPr><p:ph type="dt" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/>
                  <p:txBody><a:p><a:r><a:t>Date</a:t></a:r></a:p></p:txBody></p:sp>
                <p:grpSp><p:nvGrpSpPr/><p:grpSpPr><a:xfrm><a:off x="1000" y="1000"/><a:ext cx="2000" cy="2000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>
                  <p:sp><p:nvSpPr><p:cNvPr id="4" name="G"/><p:nvPr/></p:nvSpPr>
                    <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr>
                    <p:txBody><a:p><a:r><a:t>Grouped</a:t></a:r></a:p></p:txBody></p:sp>
                </p:grpSp>
                <p:pic><p:nvPicPr><p:cNvPr id="5" name="P"/><p:nvPr/></p:nvPicPr>
                  <p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill>
                  <p:spPr><a:xfrm><a:off x="7" y="8"/><a:ext cx="9" cy="10"/></a:xfrm></p:spPr></p:pic>
                <p:graphicFrame><p:nvGraphicFramePr/><p:xfrm><a:off x="1" y="2"/><a:ext cx="3" cy="4"/></p:xfrm>
                  <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid/>
                    <a:tr><a:tc><a:txBody><a:p><a:r><a:t>H1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>H2</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
                  </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
            </p:spTree></p:cSld></p:sld>"#
        );
        let slide2 = format!(
            r#"<p:sld {P_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>
                <p:sp><p:nvSpPr><p:cNvPr id="1" name="T"/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:spPr/>
                  <p:txBody><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:txBody></p:sp>
            </p:spTree></p:cSld></p:sld>"#
        );
        let layout1 = format!(
            r#"<p:sldLayout {P_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>
                <p:sp><p:nvSpPr><p:cNvPr id="1" name="T"/><p:nvPr><p:ph type="title" idx="0"/></p:nvPr></p:nvSpPr>
                  <p:spPr><a:xfrm><a:off x="500" y="100"/><a:ext cx="8000" cy="700"/></a:xfrm></p:spPr>
                  <p:txBody><a:p/></p:txBody></p:sp>
            </p:spTree></p:cSld></p:sldLayout>"#
        );
        let master = format!(
            r#"<p:sldMaster {P_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>
                <p:sp><p:nvSpPr><p:cNvPr id="9" name="D"/><p:nvPr><p:ph type="dt" idx="2"/></p:nvPr></p:nvSpPr>
                  <p:spPr><a:xfrm><a:off x="10" y="20"/><a:ext cx="30" cy="40"/></a:xfrm></p:spPr>
                  <p:txBody><a:p/></p:txBody></p:sp>
            </p:spTree></p:cSld></p:sldMaster>"#
        );
        let notes = format!(
            r#"<p:notesSlide {P_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>
                <p:sp><p:nvSpPr><p:cNvPr id="1" name="S"/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>
                <p:sp><p:nvSpPr><p:cNvPr id="2" name="N"/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>
                  <p:txBody><a:p><a:r><a:t>Speaker notes</a:t></a:r></a:p><a:p><a:r><a:t>second line</a:t></a:r></a:p></p:txBody></p:sp>
            </p:spTree></p:cSld></p:notesSlide>"#
        );
        zip_build(
            &[
                (
                    "ppt/presentation.xml",
                    &format!(
                        r#"<p:presentation {P_NS}><p:sldIdLst><p:sldId id="2" r:id="rIdB"/><p:sldId id="3" r:id="rIdA"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>"#
                    ),
                ),
                (
                    "ppt/_rels/presentation.xml.rels",
                    &format!(
                        r#"<Relationships {PKG_NS}><Relationship Id="rIdA" Type="{REL}/slide" Target="slides/slide1.xml"/><Relationship Id="rIdB" Type="{REL}/slide" Target="slides/slide2.xml"/></Relationships>"#
                    ),
                ),
                (
                    "ppt/slides/_rels/slide1.xml.rels",
                    &format!(
                        r#"<Relationships {PKG_NS}><Relationship Id="rIdL" Type="{REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN" Type="{REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/><Relationship Id="rIdImg" Type="{REL}/image" Target="../media/image1.png"/></Relationships>"#
                    ),
                ),
                (
                    "ppt/slides/_rels/slide2.xml.rels",
                    &format!(
                        r#"<Relationships {PKG_NS}><Relationship Id="rIdL" Type="{REL}/slideLayout" Target="../slideLayouts/slideLayout9.xml"/></Relationships>"#
                    ),
                ),
                (
                    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
                    &format!(
                        r#"<Relationships {PKG_NS}><Relationship Id="rIdM" Type="{REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>"#
                    ),
                ),
                ("ppt/slides/slide1.xml", &slide1),
                ("ppt/slides/slide2.xml", &slide2),
                ("ppt/slideLayouts/slideLayout1.xml", &layout1),
                ("ppt/slideMasters/slideMaster1.xml", &master),
                ("ppt/notesSlides/notesSlide1.xml", &notes),
            ],
            &[("ppt/media/image1.png", PNG)],
        )
    }

    /// The shape of `slide` whose first text paragraph is `needle`.
    fn shape_with_text(slide: &Value, needle: &str) -> Value {
        slide["shapes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| {
                s["paras"]
                    .as_array()
                    .map(|ps| ps.iter().any(|p| p["text"].as_str() == Some(needle)))
                    .unwrap_or(false)
            })
            .cloned()
            .unwrap_or(Value::Null)
    }

    fn shape_of_type(slide: &Value, kind: &str) -> Value {
        slide["shapes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["type"].as_str() == Some(kind))
            .cloned()
            .unwrap_or(Value::Null)
    }

    #[test]
    fn pptx_body_placeholders_are_bulleted_by_default() {
        let xml = format!(
            r#"<p:sld {P_NS}><p:cSld><p:spTree>
                <p:sp><p:nvSpPr><p:cNvPr id="2" name="B"/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>
                  <p:txBody><a:p><a:r><a:t>inherited</a:t></a:r></a:p><a:p><a:pPr><a:buNone/></a:pPr><a:r><a:t>none</a:t></a:r></a:p></p:txBody></p:sp>
                <p:sp><p:nvSpPr><p:cNvPr id="3" name="T"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="10" cy="10"/></a:xfrm></p:spPr>
                  <p:txBody><a:p><a:r><a:t>textbox</a:t></a:r></a:p></p:txBody></p:sp>
            </p:spTree></p:cSld></p:sld>"#
        );
        let shapes = slide_shapes(xml.as_bytes(), &HashMap::new(), &PhGeoms::default());
        assert_eq!(shapes[0]["paras"][0]["bullet"], true, "{shapes:?}");
        assert_eq!(shapes[0]["paras"][1]["bullet"], false, "{shapes:?}");
        assert_eq!(shapes[1]["paras"][0]["bullet"], false, "{shapes:?}");
    }

    #[test]
    fn pptx_size_slide_order_and_shapes() {
        let v = preview_pptx(&deck()).unwrap();
        assert_eq!(v["kind"], "slides");
        assert_eq!(v["width"], 9144000);
        assert_eq!(v["height"], 6858000);
        let slides = v["slides"].as_array().unwrap();
        assert_eq!(slides.len(), 2);
        // `p:sldIdLst` lists rIdB (slide2) first, so that is slide 1.
        assert_ne!(shape_with_text(&slides[0], "Second"), Value::Null);
        assert_eq!(slides[0]["n"], 1);
        assert_eq!(slides[1]["n"], 2);
        let s1 = &slides[1];
        // notes come through the slide's rels
        assert_eq!(s1["notes"], "Speaker notes\nsecond line");
        assert_eq!(slides[0]["notes"], "");
        // explicit geometry of a text shape
        let body = shape_with_text(s1, "Bullet");
        assert_eq!(body["type"], "text");
        assert_eq!(body["x"], 100);
        assert_eq!(body["y"], 200);
        assert_eq!(body["w"], 300);
        assert_eq!(body["h"], 400);
        assert_eq!(body["ph"], "body");
        assert_eq!(body["paras"][0]["level"], 1);
        assert_eq!(body["paras"][0]["bullet"], true);
        assert_eq!(body["paras"][0]["size"], 18);
        assert_eq!(body["paras"][0]["bold"], false);
        // no geometry and no placeholder in the layout → null coordinates
        let second = shape_with_text(&slides[0], "Second");
        assert_eq!(second["x"], Value::Null);
        // image through the slide's rels
        let pic = shape_of_type(s1, "image");
        assert_eq!(pic["x"], 7);
        assert!(pic["src"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        // a table inside a graphicFrame
        let table = shape_of_type(s1, "table");
        assert_eq!(table["rows"], json!([["H1", "H2"]]));
        assert_eq!(table["x"], 1);
        assert_eq!(table["w"], 3);
    }

    #[test]
    fn pptx_placeholder_inherits_layout_then_master() {
        let v = preview_pptx(&deck()).unwrap();
        let s1 = &v["slides"][1];
        // geometry only defined in the slide layout
        let title = shape_with_text(s1, "Hello");
        assert_eq!(title["ph"], "title");
        assert_eq!(title["x"], 500);
        assert_eq!(title["y"], 100);
        assert_eq!(title["w"], 8000);
        assert_eq!(title["h"], 700);
        assert_eq!(title["paras"][0]["bold"], true);
        assert_eq!(title["paras"][0]["size"], 44);
        assert_eq!(title["paras"][0]["align"], "ctr");
        assert_eq!(title["paras"][0]["bullet"], false);
        // geometry only defined in the slide master
        let dt = shape_with_text(s1, "Date");
        assert_eq!(dt["x"], 10);
        assert_eq!(dt["h"], 40);
    }

    #[test]
    fn pptx_group_children_are_mapped_through_the_transform() {
        let v = preview_pptx(&deck()).unwrap();
        let s1 = &v["slides"][1];
        let g = shape_with_text(s1, "Grouped");
        // group: off (1000,1000), ext (2000,2000), chOff (0,0), chExt (1000,1000)
        // child: off (0,0), ext (100,100) → 2× scale, shifted by the group's off
        assert_eq!(g["x"], 1000);
        assert_eq!(g["y"], 1000);
        assert_eq!(g["w"], 200);
        assert_eq!(g["h"], 200);
    }

    // ── errors and dispatch ─────────────────────────────────────────────────

    #[test]
    fn corrupt_input_gives_an_error_not_a_panic() {
        for f in [
            preview_docx(b"this is not a zip at all"),
            preview_pptx(b"\x50\x4b\x03\x04garbage"),
            preview_docx(&[]),
            preview_document("x.docx", b"\x00\x01\x02"),
        ] {
            assert!(matches!(f, Err(PreviewError::Corrupt(_))), "{f:?}");
        }
        // a zip whose parts are junk
        let junk = zip_build(&[("word/document.xml", "<w:document><w:body><w:p")], &[]);
        assert!(matches!(
            preview_docx(&junk),
            Ok(_) | Err(PreviewError::Corrupt(_))
        ));
        // truncated container: the central directory is gone
        let mut docx = docx("<w:p><w:r><w:t>x</w:t></w:r></w:p>");
        let cut = docx.len() / 2;
        docx.truncate(cut);
        assert!(matches!(preview_docx(&docx), Err(PreviewError::Corrupt(_))));
    }

    #[test]
    fn dispatch_by_extension() {
        let d = docx("<w:p><w:r><w:t>hi</w:t></w:r></w:p>");
        assert_eq!(
            preview_document("a/b/Note.DOCX", &d).unwrap()["kind"],
            "docx"
        );
        assert_eq!(
            preview_document("deck.pptx", &deck()).unwrap()["kind"],
            "slides"
        );
        let book = xlsx(
            SHEET1,
            r#"<sheet name="S" sheetId="1" r:id="rId1"/>"#,
            &format!(
                r#"<Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/>"#
            ),
        );
        assert_eq!(preview_document("b.xlsx", &book).unwrap()["kind"], "sheet");
        assert!(matches!(
            preview_document("old.doc", &d),
            Err(PreviewError::Unsupported(_))
        ));
        assert!(matches!(
            preview_document("notes.txt", b"hi"),
            Err(PreviewError::Unsupported(_))
        ));
        let e = preview_document("notes.txt", b"hi").unwrap_err();
        assert_eq!(e.code(), "unsupported");
        assert!(
            e.to_bridge().starts_with("{\"code\":\"unsupported\""),
            "{}",
            e.to_bridge()
        );
    }

    /// Truncations and byte mutations of every fixture must give an error or a
    /// preview — never a panic.
    #[test]
    fn no_panic_on_truncated_or_mutated_files() {
        let good = docx("<w:p><w:r><w:t>x</w:t></w:r></w:p>");
        let fixtures = vec![
            good,
            xlsx(
                SHEET1,
                r#"<sheet name="S" sheetId="1" r:id="rId1"/>"#,
                &format!(
                    r#"<Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/>"#
                ),
            ),
            deck(),
        ];
        for f in &fixtures {
            let step = (f.len() / 40).max(1);
            let mut at = 1;
            while at <= f.len() {
                let cut = &f[..at];
                let _ = preview_docx(cut);
                let _ = preview_pptx(cut);
                let _ = preview_sheet("x.xlsx", cut);
                let _ = preview_document("a.pptx", cut);
                at += step;
            }
            // flip bytes through the (stored, so uncompressed) parts
            let mut m = f.clone();
            for i in (0..m.len()).step_by(7) {
                m[i] ^= 0xA5;
            }
            let _ = preview_docx(&m);
            let _ = preview_pptx(&m);
            let _ = preview_sheet("x.xlsx", &m);
        }
        // A valid container whose `document.xml` is cut at many points: what is
        // produced must still be balanced HTML, whatever the parser survived.
        let long_body = concat!(
            r#"<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>"#,
            r#"<w:r><w:rPr><w:b/><w:u/></w:rPr><w:t>one</w:t></w:r></w:p>"#,
            r#"<w:tbl><w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc>"#,
            r#"<w:tc><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc></w:tr>"#,
            r#"<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr></w:tc><w:tc><w:p><w:r><w:t>y</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"#,
            r#"<w:p><w:hyperlink r:id="rId2"><w:r><w:t>two</w:t></w:r></w:hyperlink></w:p>"#,
        );
        for end in 0..=long_body.len() {
            let bytes = docx(&long_body[..end]);
            let Ok(v) = preview_docx(&bytes) else {
                continue;
            };
            let html = v["html"].as_str().unwrap().to_string();
            for (open, close) in [
                ("<p>", "</p>"),
                ("<table", "</table>"),
                ("<ul>", "</ul>"),
                ("<ol>", "</ol>"),
                ("<li>", "</li>"),
                ("<td", "</td>"),
                ("<strong>", "</strong>"),
                ("<u>", "</u>"),
                ("<a ", "</a>"),
            ] {
                assert_eq!(
                    html.matches(open).count(),
                    html.matches(close).count(),
                    "cut at {end}: {html}"
                );
            }
            assert!(!html.contains("<w:"), "raw OOXML leaked: {html}");
        }
        // pseudo-random noise
        let mut state = 0x1234_5678_u32;
        let mut rnd = |n: usize| {
            (0..n)
                .map(|_| {
                    state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    (state >> 16) as u8
                })
                .collect::<Vec<u8>>()
        };
        for _ in 0..200 {
            let junk = rnd(600);
            let _ = preview_docx(&junk);
            let _ = preview_pptx(&junk);
            let _ = preview_sheet("x.xlsx", &junk);
        }
    }

    #[test]
    fn href_and_escaping_helpers() {
        assert_eq!(
            safe_href("https://x.example/a?b=1&c=2").as_deref(),
            Some("https://x.example/a?b=1&amp;c=2")
        );
        assert_eq!(safe_href("javascript:alert(1)"), None);
        assert_eq!(safe_href("data:text/html,x"), None);
        assert_eq!(safe_href("file:///etc/passwd"), None);
        assert_eq!(
            esc_str("<b>&\"x\"</b>"),
            "&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;"
        );
        assert_eq!(
            rel_path("ppt/slides/", "../media/a.png").as_deref(),
            Some("ppt/media/a.png")
        );
        assert_eq!(
            rel_path("word/", "media/a.png").as_deref(),
            Some("word/media/a.png")
        );
        assert_eq!(
            rel_path("word/", "/word/media/a.png").as_deref(),
            Some("word/media/a.png")
        );
        assert_eq!(rel_path("word/", "https://x.example/a"), None);
        assert_eq!(rel_path("word/", "../../outside.png"), None);
    }
}

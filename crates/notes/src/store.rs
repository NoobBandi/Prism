//! The documents folder: its tree, and every change to the files in it.
//!
//! Rules every change keeps:
//! - nothing outside the folder is touched, however a path is written;
//! - an existing file is never written over by making, renaming or moving;
//! - a save that would undo somebody else's change is refused (`changed_on_disk`);
//! - the text a save replaces is kept outside the folder ([`Docs::versions`]).
//!
//! Errors are short codes the UI puts into words.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::index::{apply_edits, NoteEdits};
use crate::{is_note, mtime_ms, walk, Entry};

/// The largest note opened as text.
const TEXT_LIMIT: u64 = 8 * 1024 * 1024;
/// A file name, in bytes: room is left for the name of the temporary file.
const NAME_BYTES: usize = 200;
/// While somebody types, one old version per this long is enough.
const VERSION_GAP_MS: u64 = 5 * 60 * 1000;
/// Old versions kept of one note.
const VERSIONS_KEPT: usize = 60;

/// One change at a time: two saves of a note share the temporary file's name.
static CHANGING: Mutex<()> = Mutex::new(());

pub type Res<T> = Result<T, String>;

/// The names in a folder as somebody arranged them, by the folder's path.
pub type Order = BTreeMap<String, Vec<String>>;

/// A documents folder, and where the old versions of its notes are kept.
#[derive(Debug, Clone)]
pub struct Docs {
    root: PathBuf,
    versions: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Note {
    pub path: String,
    /// Always with `\n` between the lines.
    pub text: String,
    pub eol: &'static str,
    pub size: u64,
    pub mtime_ms: u64,
    /// Not valid UTF-8, or write-protected: saving would harm it or fail.
    pub readonly: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Save<'a> {
    pub path: &'a str,
    pub text: &'a str,
    pub crlf: bool,
    /// The file's time when its text was read. `None`: whatever is there is replaced.
    pub expected_mtime_ms: Option<u64>,
    /// Keep the replaced text even when a version was kept a moment ago.
    pub keep: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Version {
    pub at_ms: u64,
    pub size: u64,
}

fn io(e: std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound => "not_found".into(),
        std::io::ErrorKind::PermissionDenied => "permission_denied".into(),
        std::io::ErrorKind::AlreadyExists => "exists".into(),
        _ => e.to_string(),
    }
}

/// A name a file can have on every system and a `[[link]]` can hold; empty
/// when nothing of it is left.
pub fn clean_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        let c = if c.is_control() || r#"/\:*?"<>|#^[]"#.contains(c) { ' ' } else { c };
        if !(c == ' ' && (out.is_empty() || out.ends_with(' '))) {
            out.push(c);
        }
    }
    let mut s = out.trim_start_matches(['.', ' ']);
    if s.len() > NAME_BYTES {
        let mut end = NAME_BYTES;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s = &s[..end];
    }
    let s = s.trim_end_matches(['.', ' ']);
    let stem = s.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let port = |p: &str| stem.strip_prefix(p).is_some_and(|n| n.len() == 1 && matches!(n.as_bytes()[0], b'1'..=b'9'));
    if ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str()) || port("COM") || port("LPT") {
        return format!("{s}_"); // Windows gives these names to devices
    }
    s.to_string()
}

/// What picture these bytes are: its MIME type and the endings a file of it
/// may have. Only what every system Prism runs on can show.
pub fn picture_kind(bytes: &[u8]) -> Option<(&'static str, &'static [&'static str])> {
    let at = |i: usize, s: &[u8]| bytes.get(i..i + s.len()) == Some(s);
    Some(if at(0, b"\x89PNG\r\n\x1a\n") {
        ("image/png", &["png"])
    } else if at(0, b"\xff\xd8\xff") {
        ("image/jpeg", &["jpg", "jpeg"])
    } else if at(0, b"GIF87a") || at(0, b"GIF89a") {
        ("image/gif", &["gif"])
    } else if at(0, b"RIFF") && at(8, b"WEBP") {
        ("image/webp", &["webp"])
    } else if at(4, b"ftypavif") || at(4, b"ftypavis") {
        ("image/avif", &["avif"])
    } else if at(0, b"BM") && at(6, &[0; 4]) {
        ("image/bmp", &["bmp"])
    } else if is_svg(bytes) {
        ("image/svg+xml", &["svg"])
    } else {
        return None;
    })
}

/// An SVG's first element is `<svg`, after what XML allows before it.
fn is_svg(bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
    let mut s = head.trim_start_matches('\u{feff}').trim_start();
    loop {
        let end = match s {
            _ if s.starts_with("<!--") => "-->",
            _ if s.starts_with("<?") => "?>",
            _ if s.starts_with("<!DOCTYPE svg") => ">",
            _ => return s.strip_prefix("<svg").is_some_and(|r| r.starts_with([' ', '\t', '\r', '\n', '>'])),
        };
        match s.split_once(end) {
            Some((_, rest)) => s = rest.trim_start(),
            None => return false,
        }
    }
}

/// The parts of a path inside the folder; `None` for one that leaves it or
/// names something hidden.
fn parts(rel: &str) -> Option<Vec<&str>> {
    let v: Vec<&str> = rel.split('/').collect();
    let plain = |p: &&str| {
        !p.is_empty() && !p.starts_with('.') && !p.contains(['\\', '\0']) && matches!(Path::new(p).components().collect::<Vec<_>>()[..], [Component::Normal(_)])
    };
    v.iter().all(plain).then_some(v)
}

fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

/// What is arranged follows a new path; `false`: nothing was. A new name stays
/// in its place, what comes from another folder has none yet.
fn follow(order: &mut Order, from: &str, to: &str) -> bool {
    let ((dir, old), (new_dir, new)) = (split(from), split(to));
    let mut any = false;
    if let Some(names) = order.get_mut(dir) {
        if let Some(i) = names.iter().position(|n| n == old) {
            any = true;
            if dir == new_dir {
                names[i] = new.to_string();
            } else {
                names.remove(i);
            }
        }
    }
    let inside = format!("{from}/");
    let moved: Vec<String> = order.keys().filter(|k| *k == from || k.starts_with(&inside)).cloned().collect();
    for k in moved {
        any = true;
        if let Some(names) = order.remove(&k) {
            order.insert(format!("{to}{}", &k[from.len()..]), names);
        }
    }
    any
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Two paths that lead to one file (a name that differs only in case, on macOS and Windows).
fn same_file(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// Something is there, a link to nowhere included.
fn taken(p: &Path) -> bool {
    p.symlink_metadata().is_ok()
}

impl Docs {
    /// `versions`: a folder of Prism's own, outside `root`.
    pub fn new(root: impl Into<PathBuf>, versions: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), versions: versions.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Where `rel` is on the disk. The folder it is in must exist and really be
    /// inside the documents folder (a link to another place is not).
    pub fn place(&self, rel: &str) -> Res<PathBuf> {
        let p = parts(rel).ok_or("bad_path")?;
        let root = self.root.canonicalize().map_err(|_| "no_folder")?;
        let abs = p.iter().fold(root.clone(), |a, x| a.join(x));
        let parent = abs.parent().ok_or("bad_path")?.canonicalize().map_err(io)?;
        if !parent.starts_with(&root) || abs.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
            return Err("bad_path".into());
        }
        Ok(abs)
    }

    fn dir(&self, rel: &str) -> Res<PathBuf> {
        let abs = if rel.is_empty() { self.root.canonicalize().map_err(|_| "no_folder")? } else { self.place(rel)? };
        if abs.is_dir() { Ok(abs) } else { Err("not_found".into()) }
    }

    pub fn entry(&self, rel: &str) -> Res<Entry> {
        let m = std::fs::metadata(self.place(rel)?).map_err(io)?;
        Ok(Entry { path: rel.to_string(), dir: m.is_dir(), size: if m.is_dir() { 0 } else { m.len() }, mtime_ms: mtime_ms(&m) })
    }

    /// Everything in the folder; `true` when there is more than is listed.
    pub fn tree(&self) -> Res<(Vec<Entry>, bool)> {
        if !self.root.is_dir() {
            return Err("no_folder".into());
        }
        Ok(walk(&self.root))
    }

    pub fn read(&self, path: &str) -> Res<Note> {
        if !is_note(path) {
            return Err("not_a_note".into());
        }
        let abs = self.place(path)?;
        let m = std::fs::metadata(&abs).map_err(io)?;
        if !m.is_file() {
            return Err("not_found".into());
        }
        if m.len() > TEXT_LIMIT {
            return Err("too_large".into());
        }
        let (text, lossy) = match String::from_utf8(std::fs::read(&abs).map_err(io)?) {
            Ok(s) => (s, false),
            Err(e) => (String::from_utf8_lossy(e.as_bytes()).into_owned(), true),
        };
        // Lines that end in both ways cannot be put back as they were: such a
        // file keeps its `\r` in the text, and is saved with it.
        let pairs = text.matches("\r\n").count();
        let crlf = pairs > 0 && pairs == text.matches('\n').count();
        let text = if crlf { text.replace("\r\n", "\n") } else { text };
        Ok(Note { path: path.into(), text, eol: if crlf { "crlf" } else { "lf" }, size: m.len(), mtime_ms: mtime_ms(&m), readonly: lossy || m.permissions().readonly() })
    }

    pub fn save(&self, s: &Save) -> Res<Entry> {
        if !is_note(s.path) {
            return Err("not_a_note".into());
        }
        let abs = self.place(s.path)?;
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        match std::fs::metadata(&abs) {
            Ok(m) if m.is_dir() => return Err("exists".into()),
            Ok(m) => {
                if s.expected_mtime_ms.is_some_and(|t| t != mtime_ms(&m)) {
                    return Err("changed_on_disk".into());
                }
                self.keep_version(s.path, &abs, s.keep)?;
            }
            // Removed since it was opened: only a save that says so makes it again.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && s.expected_mtime_ms.is_some() => return Err("not_found".into()),
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(io(e)),
            Err(_) => {}
        }
        let body = if s.crlf { s.text.replace('\n', "\r\n") } else { s.text.to_string() };
        self.write(&abs, body.as_bytes())?;
        self.entry(s.path)
    }

    /// Makes the edits a rename asks for in one note, and keeps its old text.
    /// They are for the text it had when they were worked out: a note that was
    /// changed since is left alone (`changed_on_disk`).
    pub fn edit(&self, n: &NoteEdits) -> Res<()> {
        let abs = self.place(&n.new_path)?;
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let m = std::fs::metadata(&abs).map_err(io)?;
        if (mtime_ms(&m), m.len()) != (n.mtime_ms, n.size) {
            return Err("changed_on_disk".into());
        }
        // As it is on the disk: the ranges count its `\r` as well.
        let old = String::from_utf8(std::fs::read(&abs).map_err(io)?).map_err(|_| "not_a_note")?;
        let new = apply_edits(&old, &n.edits);
        if new == old {
            return Err("changed_on_disk".into());
        }
        self.keep_version(&n.new_path, &abs, true)?;
        self.write(&abs, new.as_bytes())
    }

    /// Beside the file first, then in its place: a crash leaves the old text or the new.
    fn write(&self, abs: &Path, body: &[u8]) -> Res<()> {
        let name = abs.file_name().ok_or("bad_path")?.to_string_lossy();
        let tmp = abs.with_file_name(format!(".{name}.prism-save"));
        let done = (|| {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(body)?;
            f.sync_all()?;
            if let Ok(m) = std::fs::metadata(abs) {
                std::fs::set_permissions(&tmp, m.permissions())?;
            }
            std::fs::rename(&tmp, abs)
        })();
        done.map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            io(e)
        })
    }

    /// A free name in `dir` made from `name`: "計畫", "計畫 2", "計畫 3" …
    fn free(&self, dir: &str, name: &str, ext: &str) -> Res<(String, PathBuf)> {
        let base = self.dir(dir)?;
        for n in 1..10_000 {
            let file = if n == 1 { format!("{name}{ext}") } else { format!("{name} {n}{ext}") };
            let abs = base.join(&file);
            if !taken(&abs) {
                return Ok((join(dir, &file), abs));
            }
        }
        Err("exists".into())
    }

    /// A new note in `dir` (empty: the folder itself); its name gets a number when it is taken.
    pub fn create(&self, dir: &str, title: &str, text: &str) -> Res<Entry> {
        let title = clean_name(title);
        if title.is_empty() {
            return Err("bad_name".into());
        }
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let (rel, abs) = self.free(dir, &title, ".md")?;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(abs).map_err(io)?;
        f.write_all(text.as_bytes()).map_err(io)?;
        drop(f);
        self.entry(&rel)
    }

    pub fn create_folder(&self, dir: &str, name: &str) -> Res<Entry> {
        let name = clean_name(name);
        if name.is_empty() {
            return Err("bad_name".into());
        }
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let (rel, abs) = self.free(dir, &name, "")?;
        std::fs::create_dir(abs).map_err(io)?;
        self.entry(&rel)
    }

    /// Puts a picture into `dir`, which is made when it is not there. One with
    /// the same bytes under this name is used again; another of the name gives
    /// this one a number. What it is comes from the bytes, not from the name.
    /// `from`: the file on this computer that has them. Both then share their
    /// place on a disk that can do that (APFS), so it takes no room twice, and
    /// the picture stays when that file is thrown away.
    pub fn add_picture(&self, dir: &str, name: &str, bytes: &[u8], from: Option<&Path>) -> Res<Entry> {
        let kinds = picture_kind(bytes).ok_or("not_a_picture")?.1;
        let (stem, ext) = match name.rsplit_once('.') {
            Some((stem, ext)) if kinds.contains(&ext.to_ascii_lowercase().as_str()) => (stem, ext),
            Some((stem, ext)) if ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"].contains(&ext.to_ascii_lowercase().as_str()) => (stem, kinds[0]),
            _ => (name, kinds[0]),
        };
        let stem = clean_name(stem);
        if stem.is_empty() {
            return Err("bad_name".into());
        }
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        if !dir.is_empty() && !taken(&self.place(dir)?) {
            std::fs::create_dir(self.place(dir)?).map_err(io)?;
        }
        let ext = format!(".{ext}");
        let same = join(dir, &format!("{stem}{ext}"));
        let there = self.place(&same)?;
        if std::fs::metadata(&there).is_ok_and(|m| m.is_file() && m.len() == bytes.len() as u64) && std::fs::read(&there).is_ok_and(|b| b == bytes) {
            return self.entry(&same);
        }
        let (rel, abs) = self.free(dir, &stem, &ext)?;
        // std's copy asks the disk to share the contents first.
        if let Some(from) = from {
            if std::fs::copy(from, &abs).is_ok_and(|n| n == bytes.len() as u64) {
                return self.entry(&rel);
            }
            let _ = std::fs::remove_file(&abs);
        }
        let done = std::fs::OpenOptions::new().write(true).create_new(true).open(&abs).and_then(|mut f| f.write_all(bytes));
        if let Err(e) = done {
            let _ = std::fs::remove_file(&abs); // half a picture is none
            return Err(io(e));
        }
        self.entry(&rel)
    }

    /// The path inside the folder of a file somewhere on this computer; `None`
    /// when it is not in there, or hidden.
    pub fn inside(&self, abs: &Path) -> Option<String> {
        let (root, abs) = (self.root.canonicalize().ok()?, abs.canonicalize().ok()?);
        let rel = abs.strip_prefix(root).ok()?.to_str()?.replace(std::path::MAIN_SEPARATOR, "/");
        parts(&rel).is_some().then_some(rel)
    }

    /// The path `rename` gives.
    pub fn renamed(&self, path: &str, name: &str) -> Res<String> {
        let (dir, old) = split(path);
        let ext = match old.rsplit_once('.') {
            Some((stem, ext)) if !stem.is_empty() && !self.place(path)?.is_dir() => format!(".{ext}"),
            _ => String::new(),
        };
        let stem = clean_name(name.strip_suffix(&ext).unwrap_or(name));
        if stem.is_empty() {
            return Err("bad_name".into());
        }
        Ok(join(dir, &format!("{stem}{ext}")))
    }

    /// The path `move_to` gives.
    pub fn moved(&self, path: &str, dir: &str) -> Res<String> {
        self.dir(dir)?;
        Ok(join(dir, split(path).1))
    }

    /// Gives a note, file or folder another name in the place it is in. A
    /// file keeps its ending.
    pub fn rename(&self, path: &str, name: &str) -> Res<Entry> {
        self.relocate(path, &self.renamed(path, name)?)
    }

    /// Moves a note, file or folder into `dir` (empty: the folder itself).
    pub fn move_to(&self, path: &str, dir: &str) -> Res<Entry> {
        self.relocate(path, &self.moved(path, dir)?)
    }

    /// Gives a note, file or folder another path. Nothing is ever replaced.
    pub fn relocate(&self, from: &str, to: &str) -> Res<Entry> {
        if from == to {
            return self.entry(from);
        }
        if to.starts_with(&format!("{from}/")) {
            return Err("into_itself".into());
        }
        let (a, b) = (self.place(from)?, self.place(to)?);
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        if !taken(&a) {
            return Err("not_found".into());
        }
        if taken(&b) && !same_file(&a, &b) {
            return Err("exists".into());
        }
        std::fs::rename(&a, &b).map_err(io)?;
        // The old versions go along; without them the note is still whole.
        let (va, vb) = (self.versions.join(from), self.versions.join(to));
        if va.is_dir() {
            let _ = vb.parent().map(std::fs::create_dir_all);
            let _ = std::fs::rename(va, vb);
        }
        let mut order = self.order();
        if follow(&mut order, from, to) {
            let _ = self.write_order(&order);
        }
        self.entry(to)
    }

    // ── The order of the list: `<versions>/.order.json`, a name no note has ──

    /// Folders that somebody arranged by hand. A name that is not in it comes
    /// after those that are.
    pub fn order(&self) -> Order {
        std::fs::read(self.versions.join(".order.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    /// Arranges `dir` (empty: the folder itself); no names: by name again.
    pub fn arrange(&self, dir: &str, names: Vec<String>) -> Res<()> {
        self.dir(dir)?;
        if names.iter().any(|n| n.is_empty() || n.contains('/')) {
            return Err("bad_name".into());
        }
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let mut order = self.order();
        if names.is_empty() {
            order.remove(dir);
        } else {
            order.insert(dir.to_string(), names);
        }
        self.write_order(&order)
    }

    fn write_order(&self, order: &Order) -> Res<()> {
        let tmp = self.versions.join(".order.json.tmp");
        let text = serde_json::to_vec(order).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&self.versions).and_then(|()| std::fs::write(&tmp, text)).and_then(|()| std::fs::rename(&tmp, self.versions.join(".order.json"))).map_err(io)
    }

    /// Moves a note, file or folder to the system's Trash.
    pub fn trash(&self, path: &str) -> Res<()> {
        let abs = self.place(path)?;
        if !taken(&abs) {
            return Err("not_found".into());
        }
        #[allow(unused_mut)]
        let mut t = trash::TrashContext::default();
        #[cfg(target_os = "macos")]
        {
            // Without asking to control the Finder.
            use trash::macos::{DeleteMethod, TrashContextExtMacos};
            t.set_delete_method(DeleteMethod::NsFileManager);
        }
        t.delete(abs).map_err(|e| e.to_string())
    }

    // ── Old versions: `<versions>/<path of the note>/<time>.md` ──

    fn versions_of(&self, path: &str) -> Res<PathBuf> {
        Ok(parts(path).ok_or("bad_path")?.iter().fold(self.versions.clone(), |a, x| a.join(x)))
    }

    /// Copies the file at `abs` before it is replaced. A copy that cannot be
    /// made stops the save: the text it would replace has no other place.
    fn keep_version(&self, path: &str, abs: &Path, always: bool) -> Res<()> {
        let last = self.versions(path)?.first().map_or(0, |v| v.at_ms);
        if !always && now_ms().saturating_sub(last) < VERSION_GAP_MS {
            return Ok(());
        }
        self.add_version(path, |to| std::fs::copy(abs, to).map(|_| ()))
    }

    /// Keeps a text that will not be saved in the note: the other side of a conflict.
    pub fn keep_text(&self, path: &str, text: &str) -> Res<()> {
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        self.add_version(path, |to| std::fs::write(to, text))
    }

    fn add_version(&self, path: &str, put: impl FnOnce(&Path) -> std::io::Result<()>) -> Res<()> {
        let (dir, all) = (self.versions_of(path)?, self.versions(path)?);
        let at = now_ms().max(all.first().map_or(0, |v| v.at_ms + 1));
        std::fs::create_dir_all(&dir).and_then(|()| put(&dir.join(format!("{at}.md")))).map_err(|e| format!("no_version: {e}"))?;
        for v in all.iter().skip(VERSIONS_KEPT - 1) {
            let _ = std::fs::remove_file(dir.join(format!("{}.md", v.at_ms)));
        }
        Ok(())
    }

    /// The old versions of a note, newest first.
    pub fn versions(&self, path: &str) -> Res<Vec<Version>> {
        let Ok(rd) = std::fs::read_dir(self.versions_of(path)?) else { return Ok(Vec::new()) };
        let mut all: Vec<Version> = rd
            .flatten()
            .filter_map(|e| {
                let at_ms = e.file_name().to_string_lossy().strip_suffix(".md")?.parse().ok()?;
                let m = e.metadata().ok().filter(|m| m.is_file())?;
                Some(Version { at_ms, size: m.len() })
            })
            .collect();
        all.sort_by_key(|v| std::cmp::Reverse(v.at_ms));
        Ok(all)
    }

    pub fn version_text(&self, path: &str, at_ms: u64) -> Res<String> {
        let bytes = std::fs::read(self.versions_of(path)?.join(format!("{at_ms}.md"))).map_err(io)?;
        Ok(String::from_utf8_lossy(&bytes).replace("\r\n", "\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docs() -> (tempfile::TempDir, Docs) {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir(d.path().join("docs")).unwrap();
        let docs = Docs::new(d.path().join("docs"), d.path().join("versions"));
        (d, docs)
    }
    fn save<'a>(path: &'a str, text: &'a str, at: Option<u64>) -> Save<'a> {
        Save { path, text, expected_mtime_ms: at, ..Default::default() }
    }

    #[test]
    fn names_every_system_takes() {
        for (a, b) in [("菜單 設計", "菜單 設計"), ("a/b: c?", "a b c"), ("  ..x.. ", "x"), ("[[甲]]#乙", "甲 乙"), ("con", "con_"), ("COM1.x", "COM1.x_"), ("///", ""), ("v1.2", "v1.2")] {
            assert_eq!(clean_name(a), b, "{a}");
        }
        let long = clean_name(&"字".repeat(300));
        assert!(long.len() <= NAME_BYTES && long.chars().all(|c| c == '字'));
    }

    #[test]
    fn the_order_by_hand_follows_what_is_moved() {
        let (d, docs) = docs();
        for p in ["甲/一.md", "甲/二.md", "甲/內/三.md", "乙/四.md"] {
            let at = d.path().join("docs").join(p);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, "x").unwrap();
        }
        let names = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(docs.order().is_empty());
        docs.arrange("甲", names(&["內", "二.md", "一.md"])).unwrap();
        docs.arrange("甲/內", names(&["三.md"])).unwrap();
        docs.rename("甲/二.md", "貳").unwrap();
        assert_eq!(docs.order()["甲"], ["內", "貳.md", "一.md"], "a new name stays in its place");
        docs.move_to("甲/一.md", "乙").unwrap();
        assert_eq!(docs.order()["甲"], ["內", "貳.md"]);
        docs.move_to("甲", "乙").unwrap();
        assert_eq!(docs.order().keys().collect::<Vec<_>>(), ["乙/甲", "乙/甲/內"]);
        docs.arrange("乙/甲", Vec::new()).unwrap();
        assert_eq!(docs.order().len(), 1, "by name again");
        assert_eq!(docs.arrange("沒有", names(&["a"])).unwrap_err(), "not_found");
        assert_eq!(docs.arrange("乙", names(&["../a"])).unwrap_err(), "bad_name");
        assert_eq!(docs.tree().unwrap().0.len(), 7, "nothing of it is in the folder");
    }

    #[test]
    fn nothing_outside_the_folder() {
        let (d, docs) = docs();
        std::fs::write(d.path().join("secret.md"), "x").unwrap();
        for p in ["../secret.md", "/etc/hosts.md", "a/../../secret.md", "", ".obsidian/x.md", "a//b.md", "a\\b.md", "./a.md"] {
            assert_eq!(docs.read(p).unwrap_err(), if p.is_empty() { "not_a_note" } else { "bad_path" }, "{p}");
            assert!(docs.save(&save(p, "y", None)).is_err() && docs.trash(p).is_err(), "{p}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(d.path(), docs.root().join("out")).unwrap();
            std::os::unix::fs::symlink(d.path().join("secret.md"), docs.root().join("link.md")).unwrap();
            assert_eq!(docs.read("out/secret.md").unwrap_err(), "bad_path");
            assert_eq!(docs.save(&save("link.md", "y", None)).unwrap_err(), "bad_path");
        }
        assert_eq!(std::fs::read_to_string(d.path().join("secret.md")).unwrap(), "x");
    }

    #[test]
    fn a_save_never_undoes_somebody_elses() {
        let (_d, docs) = docs();
        let e = docs.create("", "筆記", "一\n二\n").unwrap();
        assert_eq!(e.path, "筆記.md");
        let e = docs.save(&save("筆記.md", "一\n二\n三\n", Some(e.mtime_ms))).unwrap();
        assert_eq!(docs.save(&save("筆記.md", "x", Some(e.mtime_ms + 1))).unwrap_err(), "changed_on_disk");
        assert_eq!(docs.read("筆記.md").unwrap().text, "一\n二\n三\n");
        std::fs::remove_file(docs.root().join("筆記.md")).unwrap();
        assert_eq!(docs.save(&save("筆記.md", "x", Some(e.mtime_ms))).unwrap_err(), "not_found");
        assert!(docs.save(&save("筆記.md", "x", None)).is_ok());
        assert_eq!(std::fs::read_dir(docs.root()).unwrap().count(), 1, "no temporary file stays");
    }

    #[test]
    fn line_endings_stay_as_they_were() {
        let (_d, docs) = docs();
        let raw = |t: &str| std::fs::write(docs.root().join("a.md"), t).unwrap();
        for (body, eol) in [("a\r\nb\r\n", "crlf"), ("a\nb\n", "lf"), ("a\r\nb\n", "lf"), ("", "lf"), ("\u{feff}a\n", "lf")] {
            raw(body);
            let n = docs.read("a.md").unwrap();
            assert_eq!(n.eol, eol, "{body:?}");
            docs.save(&Save { crlf: n.eol == "crlf", ..save("a.md", &n.text, Some(n.mtime_ms)) }).unwrap();
            assert_eq!(std::fs::read_to_string(docs.root().join("a.md")).unwrap(), body);
        }
        std::fs::write(docs.root().join("a.md"), [0xa4, 0xa4, b'\n']).unwrap(); // Big5
        assert!(docs.read("a.md").unwrap().readonly);
    }

    #[test]
    fn making_renaming_and_moving_never_replace() {
        let (_d, docs) = docs();
        docs.create("", "計畫", "1").unwrap();
        assert_eq!(docs.create("", "計畫", "2").unwrap().path, "計畫 2.md");
        assert_eq!(docs.create("", "???", "").unwrap_err(), "bad_name");
        assert_eq!(docs.rename("計畫 2.md", "計畫").unwrap_err(), "exists");
        assert_eq!(docs.rename("計畫 2.md", "v1.2").unwrap().path, "v1.2.md");
        assert_eq!(docs.rename("v1.2.md", "V1.2.md").unwrap().path, "V1.2.md", "only the case changes");
        let f = docs.create_folder("", "開店").unwrap();
        assert!(f.dir);
        assert_eq!(docs.move_to("計畫.md", "開店").unwrap().path, "開店/計畫.md");
        docs.create("", "計畫", "3").unwrap();
        assert_eq!(docs.move_to("計畫.md", "開店").unwrap_err(), "exists");
        assert_eq!(docs.move_to("計畫.md", "沒有").unwrap_err(), "not_found");
        docs.create_folder("開店", "內").unwrap();
        assert_eq!(docs.move_to("開店", "開店/內").unwrap_err(), "into_itself");
        assert_eq!(docs.rename("開店", "2.0 開店").unwrap().path, "2.0 開店", "a folder has no ending");
        assert_eq!(docs.read("2.0 開店/計畫.md").unwrap().text, "1");
        assert_eq!(docs.rename("沒有.md", "x").unwrap_err(), "not_found");
    }

    #[test]
    fn old_versions_are_kept_and_follow_the_note() {
        let (_d, docs) = docs();
        docs.create("", "a", "0").unwrap();
        docs.save(&save("a.md", "1", None)).unwrap();
        docs.save(&save("a.md", "2", None)).unwrap();
        assert_eq!(docs.versions("a.md").unwrap().len(), 1, "typing on keeps one");
        for i in 3..80 {
            docs.save(&Save { keep: true, ..save("a.md", &i.to_string(), None) }).unwrap();
        }
        let v = docs.versions("a.md").unwrap();
        assert_eq!(v.len(), VERSIONS_KEPT);
        assert_eq!(docs.version_text("a.md", v[0].at_ms).unwrap(), "78");
        docs.keep_text("a.md", "mine").unwrap();
        let v = docs.versions("a.md").unwrap();
        assert_eq!((docs.version_text("a.md", v[0].at_ms).unwrap().as_str(), v.len()), ("mine", VERSIONS_KEPT));
        docs.create_folder("", "箱").unwrap();
        docs.move_to("a.md", "箱").unwrap();
        docs.rename("箱", "盒").unwrap();
        assert_eq!(docs.versions("盒/a.md").unwrap(), v);
        assert!(docs.versions("a.md").unwrap().is_empty());
        assert_eq!(docs.versions("../a.md").unwrap_err(), "bad_path");
    }

    #[test]
    fn pictures_go_into_the_folder_once() {
        let (t, d) = docs();
        let png = b"\x89PNG\r\n\x1a\n1".as_slice();
        let add = |name: &str, b: &[u8]| d.add_picture("附件", name, b, None).map(|e| e.path);
        assert_eq!(add("店面.png", png).unwrap(), "附件/店面.png", "the folder is made");
        assert_eq!(add("店面.png", png).unwrap(), "附件/店面.png", "the same picture again");
        assert_eq!(add("店面.png", b"\x89PNG\r\n\x1a\n2").unwrap(), "附件/店面 2.png", "another one never replaces it");
        assert_eq!(std::fs::read(d.root().join("附件/店面.png")).unwrap(), png);
        assert_eq!(add("a.JPEG", b"\xff\xd8\xff").unwrap(), "附件/a.JPEG");
        assert_eq!(add("錯的.jpg", png).unwrap(), "附件/錯的.png", "named after what it is");
        assert_eq!(add("v1.2 [草稿]", png).unwrap(), "附件/v1.2 草稿.png");
        assert_eq!(add("貼上的圖片 17.20.05", png).unwrap(), "附件/貼上的圖片 17.20.05.png");
        assert_eq!(add("../../x.png", png).unwrap(), "附件/x.png");
        assert_eq!(add("x.png", b"#!/bin/sh"), Err("not_a_picture".into()));
        assert_eq!(d.add_picture("../外面", "x.png", png, None), Err("bad_path".into()));
        assert_eq!(d.inside(&d.root().join("附件/a.JPEG")).as_deref(), Some("附件/a.JPEG"));
        let away = t.path().join("elsewhere.png");
        std::fs::write(&away, png).unwrap();
        assert_eq!(d.inside(&away), None);
        let svg = |s: &str| picture_kind(s.as_bytes()).is_some();
        assert!(svg("<svg xmlns=\"x\"/>") && svg("\u{feff}<?xml version=\"1.0\"?>\n<!-- a -->\n<svg>"));
        assert!(!svg("<html><svg></svg></html>") && !svg("<svgx>") && !svg("<!-- <svg>"));
    }

    #[test]
    fn an_edit_is_only_for_the_text_it_was_made_for() {
        let (_t, d) = docs();
        std::fs::write(d.root().join("a.md"), "x [[b]]\r\n").unwrap();
        let e = d.entry("a.md").unwrap();
        let mut n = NoteEdits { path: "a.md".into(), new_path: "a.md".into(), mtime_ms: e.mtime_ms, size: e.size, edits: vec![crate::index::Edit { start: 4, end: 5, text: "c".into() }] };
        d.edit(&n).unwrap();
        assert_eq!(std::fs::read_to_string(d.root().join("a.md")).unwrap(), "x [[c]]\r\n");
        assert_eq!(d.version_text("a.md", d.versions("a.md").unwrap()[0].at_ms).unwrap(), "x [[b]]\n");
        n.size += 1;
        assert_eq!(d.edit(&n).unwrap_err(), "changed_on_disk");
    }

    #[test]
    fn a_save_without_a_safe_copy_does_not_happen() {
        let (d, docs) = docs();
        docs.create("", "a", "old").unwrap();
        std::fs::write(d.path().join("versions"), "in the way").unwrap();
        assert!(docs.save(&save("a.md", "new", None)).unwrap_err().starts_with("no_version"));
        assert_eq!(docs.read("a.md").unwrap().text, "old");
    }
}

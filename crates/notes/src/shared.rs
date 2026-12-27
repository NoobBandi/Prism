//! What everybody who works in the documents folder shares, the page and the
//! AI alike: which folder it is (`$PRISM_HOME/docs.json`), one index of it,
//! moving a note with the links to it, and taking a change back.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::index::{Index, NoteEdits};
use crate::store::{Docs, Res, Save};
use crate::{mtime_ms, Entry};

/// `docs.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    /// The folder chosen, whether it is there now or not (a disk can be unplugged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<PathBuf>,
    /// The Documents page is switched on (Settings › Features).
    #[serde(default)]
    pub on: bool,
    /// Conversations may use the notes.
    #[serde(default = "yes")]
    pub ai: bool,
}

fn yes() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings { folder: None, on: false, ai: true }
    }
}

impl Settings {
    pub fn load(home: &Path) -> Self {
        let mut s: Settings = std::fs::read_to_string(home.join("docs.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        s.folder = s.folder.filter(|f| !f.as_os_str().is_empty());
        s
    }

    pub fn save(&self, home: &Path) -> Res<()> {
        let tmp = home.join("docs.json.tmp");
        let text = serde_json::to_string(self).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(home).and_then(|()| std::fs::write(&tmp, text)).and_then(|()| std::fs::rename(&tmp, home.join("docs.json"))).map_err(|e| e.to_string())
    }
}

/// The documents folder; its old versions are kept under `docs-versions/`.
pub fn docs(home: &Path) -> Res<Docs> {
    Ok(docs_in(home, Settings::load(home).folder.ok_or("no_folder")?))
}

fn docs_in(home: &Path, root: PathBuf) -> Docs {
    // Each folder has its own old versions: two can hold a note of the same path.
    // (FNV-1a, written out: std's hash may change, and these names must not.)
    let id = root.to_string_lossy().bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    Docs::new(&root, home.join("docs-versions").join(format!("{id:016x}")))
}

/// The documents folder when conversations may use it.
pub fn docs_for_ai(home: &Path) -> Option<Docs> {
    let s = Settings::load(home);
    let root = s.folder.filter(|f| s.on && s.ai && f.is_dir())?;
    Some(docs_in(home, root))
}

/// What the notes of the folder in use say about each other. Read again from
/// the files that changed each time it is asked, so it is never behind them.
static INDEX: Mutex<Option<(PathBuf, Index)>> = Mutex::new(None);

pub fn with_index<T>(d: &Docs, f: impl FnOnce(&Index) -> T) -> T {
    let mut held = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    if !held.as_ref().is_some_and(|(root, _)| root == d.root()) {
        *held = Some((d.root().to_path_buf(), Index::new()));
    }
    let (root, index) = held.as_mut().expect("just made");
    index.refresh(root);
    f(index)
}

/// A note, file or folder in its new place, and the notes whose links went along.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Moved {
    #[serde(flatten)]
    pub entry: Entry,
    pub links: Links,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Links {
    pub changed: Vec<String>,
    /// Notes with links to it that could not be changed.
    pub left: Vec<String>,
}

/// Moves `from` to `to`; with `links`, the links to it in other notes go along.
pub fn move_with_links(d: &Docs, from: &str, to: &str, links: bool) -> Res<Moved> {
    // Worked out before anything moves, for the texts as they are now.
    let plan = if links { with_index(d, |i| i.rename_edits(from, to)) } else { Vec::new() };
    d.relocate(from, to)?;
    let links = edit_all(d, plan);
    Ok(Moved { entry: d.entry(to)?, links })
}

fn edit_all(d: &Docs, plan: Vec<NoteEdits>) -> Links {
    let mut l = Links::default();
    for n in plan {
        match d.edit(&n) {
            Ok(()) => l.changed.push(n.new_path),
            Err(_) => l.left.push(n.new_path),
        }
    }
    l
}

/// Headings of `path` have other words now: links in other notes that led to
/// the ones in `parts` get what it has for them. `only`: just in these notes.
pub fn relink(d: &Docs, path: &str, parts: &HashMap<String, String>, only: Option<&[String]>) -> Links {
    let mut plan = with_index(d, |i| i.relink(path, parts));
    plan.retain(|n| only.is_none_or(|o| o.contains(&n.path)));
    edit_all(d, plan)
}

/// What it takes to take a change to a note back: neither `version` nor
/// `from` for one that was made new.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Undo {
    /// The note's time right after the change.
    pub mtime_ms: u64,
    /// The old version with the text before it.
    #[serde(default)]
    pub version: Option<u64>,
    /// Where it was before it was moved.
    #[serde(default)]
    pub from: Option<String>,
    /// Links in other notes that went along with its headings.
    #[serde(default)]
    pub links: Option<Relinked>,
}

/// Links that got other words with a heading.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Relinked {
    /// The notes they are in.
    pub notes: Vec<String>,
    /// What they say now → what they said.
    pub parts: HashMap<String, String>,
}

/// Takes a change to `path` back. `changed_since` when the note was changed
/// after it, unless `force`; what it says now is kept as an old version. A
/// note that was made new goes to the Trash.
pub fn undo(d: &Docs, path: &str, u: &Undo, force: bool) -> Res<()> {
    let m = std::fs::metadata(d.place(path)?).map_err(|_| "not_found")?;
    if !force && mtime_ms(&m) != u.mtime_ms {
        return Err("changed_since".into());
    }
    let path = match &u.from {
        Some(from) => {
            move_with_links(d, path, from, true)?;
            from
        }
        None => path,
    };
    let Some(at) = u.version else { return if u.from.is_some() { Ok(()) } else { d.trash(path) } };
    let (text, now) = (d.version_text(path, at)?, d.read(path)?);
    d.save(&Save { path, text: &text, crlf: now.eol == "crlf", expected_mtime_ms: Some(now.mtime_ms), keep: true })?;
    if let Some(l) = &u.links {
        relink(d, path, &l.parts, Some(&l.notes));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docs() -> (tempfile::TempDir, Docs) {
        let t = tempfile::tempdir().unwrap();
        let (home, notes) = (t.path().join("home"), t.path().join("notes"));
        std::fs::create_dir_all(notes.join("a")).unwrap();
        Settings { folder: Some(notes), on: true, ai: true }.save(&home).unwrap();
        let d = docs_for_ai(&home).unwrap();
        (t, d)
    }

    #[test]
    fn the_ai_only_gets_what_is_switched_on() {
        let (t, d) = docs();
        let home = t.path().join("home");
        for (on, ai) in [(false, true), (true, false)] {
            Settings { folder: Some(d.root().into()), on, ai }.save(&home).unwrap();
            assert!(docs_for_ai(&home).is_none());
            assert_eq!(super::docs(&home).unwrap().root(), d.root(), "the page still has it");
        }
        // As older versions wrote it: off until the page says it is on.
        std::fs::write(home.join("docs.json"), serde_json::json!({ "folder": d.root() }).to_string()).unwrap();
        assert_eq!(Settings::load(&home), Settings { folder: Some(d.root().into()), on: false, ai: true });
    }

    #[test]
    fn changes_are_taken_back() {
        let (_t, d) = docs();
        let made = d.create("a", "Menu", "one\n").unwrap();
        d.create("", "Plan", "See [[Menu]].\n").unwrap();
        let read = |p: &str| d.read(p).unwrap().text;

        let e = d.save(&Save { path: "a/Menu.md", text: "two\n", keep: true, ..Default::default() }).unwrap();
        let u = Undo { mtime_ms: e.mtime_ms, version: Some(d.versions("a/Menu.md").unwrap()[0].at_ms), from: None, links: None };
        undo(&d, "a/Menu.md", &u, false).unwrap();
        assert_eq!(read("a/Menu.md"), "one\n");
        assert_eq!(d.version_text("a/Menu.md", d.versions("a/Menu.md").unwrap()[0].at_ms).unwrap(), "two\n", "what it said is kept");

        // Changed after it: only when asked again.
        let later = Undo { mtime_ms: made.mtime_ms.saturating_sub(5), ..u };
        assert_eq!(undo(&d, "a/Menu.md", &later, false).unwrap_err(), "changed_since");
        undo(&d, "a/Menu.md", &later, true).unwrap();

        let m = move_with_links(&d, "a/Menu.md", "Food.md", true).unwrap();
        assert_eq!((m.entry.path.as_str(), m.links.changed.as_slice()), ("Food.md", ["Plan.md".to_string()].as_slice()));
        assert_eq!(read("Plan.md"), "See [[Food]].\n");
        undo(&d, "Food.md", &Undo { mtime_ms: m.entry.mtime_ms, version: None, from: Some("a/Menu.md".into()), links: None }, false).unwrap();

        // Changed and moved in one go: both.
        let before = read("a/Menu.md");
        d.save(&Save { path: "a/Menu.md", text: "three\n", keep: true, ..Default::default() }).unwrap();
        let version = Some(d.versions("a/Menu.md").unwrap()[0].at_ms);
        let m = move_with_links(&d, "a/Menu.md", "Food.md", true).unwrap();
        undo(&d, "Food.md", &Undo { mtime_ms: m.entry.mtime_ms, version, from: Some("a/Menu.md".into()), links: None }, false).unwrap();
        assert_eq!(read("a/Menu.md"), before);
        assert_eq!((read("Plan.md"), read("a/Menu.md")), ("See [[Menu]].\n".into(), "one\n".into()));
        assert_eq!(undo(&d, "Gone.md", &Undo::default(), true).unwrap_err(), "not_found");
    }
}

//! What the notes say about each other: links, tags, search.
//!
//! [`Index`] keeps every note's text and links in memory. [`Index::refresh`]
//! brings it up to date with the folder and reads only the notes that changed;
//! everything else works from memory. Nothing here writes a file.
//!
//! A note goes by its file name, as in Obsidian. A different `title` in its
//! front matter counts as one more alias.
//!
//! Ranges inside a snippet or title count characters (Unicode scalar values,
//! `[...text]` in JavaScript), ranges inside a note count bytes.

mod fold;
mod follow;
mod parse;
mod rename;
mod resolve;
mod search;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;

pub use follow::Follow;
pub use parse::{parse, Heading, Holds, Link, LinkKind, Note};
pub use rename::{apply_edits, Edit, NoteEdits};
pub use search::SearchHit;

use crate::{is_note, title_of, walk, Entry};
use fold::{fold, fold_if_needed};
use resolve::{join, last, parent, How, Names};
use search::snippet;

/// A longer note is listed, but its text is not read: it has no links or tags,
/// and a rename does not change it.
pub const MAX_NOTE_BYTES: u64 = 8 * 1024 * 1024;

/// The size kept of a file that could not be read.
const UNREAD: u64 = u64::MAX;

/// What [`Index::refresh`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Refreshed {
    /// Notes in the folder.
    pub notes: usize,
    /// Notes read because they are new or changed.
    pub read: usize,
    /// Files that are gone.
    pub removed: usize,
    /// Something is different from before.
    pub changed: bool,
    /// The folder has more than [`crate::MAX_ENTRIES`]; some are left out.
    pub cut: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NoteInfo {
    pub path: String,
    pub title: String,
    pub aliases: Vec<String>,
    pub tags: Vec<String>,
    pub mtime_ms: u64,
}

/// One link out of a note, in the order of the text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Outgoing {
    /// The file it means, which may be a picture; `None` when there is none.
    pub path: Option<String>,
    #[serde(flatten)]
    pub link: Link,
}

/// A place in a note that speaks of another one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mention {
    pub line: usize,
    /// The words around it, from the same line.
    pub snippet: String,
    /// Where it is in the snippet, in characters.
    pub range: [usize; 2],
    /// Where it is in the note, in bytes.
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mentions {
    pub path: String,
    pub title: String,
    pub mtime_ms: u64,
    pub mentions: Vec<Mention>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TagCount {
    pub tag: String,
    /// Notes with exactly this tag; 0 for an `a` that only stands in `a/b`.
    pub count: usize,
    /// Notes with this tag or one inside it.
    pub total: usize,
}

/// A property some notes have.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PropCount {
    /// As most of them write it.
    pub name: String,
    pub count: usize,
    /// What it holds in most of them.
    pub holds: Holds,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GraphNode {
    /// For a missing note, where a new one would be made.
    pub path: String,
    pub title: String,
    pub folder: String,
    /// How many other notes it is linked with, either way.
    pub degree: usize,
    pub missing: bool,
}

/// A link between two notes; `from` and `to` are places in [`Graph::nodes`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GraphEdge {
    pub from: usize,
    pub to: usize,
    pub count: usize,
}

/// Notes by path, then missing ones by path; edges by `from`, then `to`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

/// What is kept of one file; `text` and what follows only of notes.
#[derive(Debug, Default)]
struct File {
    size: u64,
    mtime_ms: u64,
    text: String,
    /// The folded text, when it differs by more than ASCII letters' case.
    folded: Option<String>,
    note: Note,
    /// Where each of the note's links goes.
    to: Vec<Option<(u32, How)>>,
}

impl File {
    fn new(e: &Entry, text: String) -> Self {
        File { size: e.size, mtime_ms: e.mtime_ms, folded: fold_if_needed(&text), note: parse(&text), text, to: Vec::new() }
    }

    /// `None` when it cannot be read now.
    fn read(root: &Path, e: &Entry) -> Option<Self> {
        if !is_note(&e.path) || e.size > MAX_NOTE_BYTES {
            return Some(File::new(e, String::new()));
        }
        let bytes = std::fs::read(root.join(&e.path)).ok()?;
        // Not UTF-8: nothing is taken from it, so nothing is ever changed in it.
        Some(File::new(e, String::from_utf8(bytes).unwrap_or_default()))
    }

    fn aliases<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a str> {
        let title = self.note.title.as_deref().filter(|t| *t != title_of(path) && !self.note.aliases.iter().any(|a| a == t));
        self.note.aliases.iter().map(String::as_str).chain(title)
    }
}

/// The links, tags and words of all notes in a folder.
#[derive(Debug, Default)]
pub struct Index {
    root: PathBuf,
    /// Sorted by path; `files` has the same places.
    names: Names,
    files: Vec<File>,
}

impl Index {
    pub fn new() -> Self {
        Self::default()
    }

    /// Brings the index up to date with the folder. Reads files.
    pub fn refresh(&mut self, root: &Path) -> Refreshed {
        if self.root != root {
            *self = Index { root: root.to_path_buf(), ..Default::default() };
        }
        let (mut entries, cut) = walk(root);
        entries.retain(|e| !e.dir);
        let known: HashMap<&str, usize> = self.names.files.iter().enumerate().map(|(i, n)| (n.path.as_str(), i)).collect();
        let old: Vec<Option<usize>> = entries.iter().map(|e| known.get(e.path.as_str()).copied()).collect();
        let kept = old.iter().flatten().count();
        let mut done = Refreshed { notes: entries.iter().filter(|e| is_note(&e.path)).count(), removed: self.files.len() - kept, cut, ..Default::default() };
        let same_files = done.removed == 0 && kept == entries.len();
        let stale: Vec<usize> = (0..entries.len())
            .filter(|&i| !old[i].is_some_and(|o| (self.files[o].size, self.files[o].mtime_ms) == (entries[i].size, entries[i].mtime_ms)))
            .collect();
        if same_files && stale.is_empty() {
            return done;
        }
        let mut read = read_all(root, &entries, &stale);
        done.changed = !same_files || stale.iter().zip(&read).any(|(&i, f)| f.is_some() || !old[i].is_some_and(|o| self.files[o].size == UNREAD));
        done.read = stale.iter().zip(&read).filter(|(&i, f)| f.is_some() && is_note(&entries[i].path)).count();
        // Other names can change where any link goes; other text only its own.
        let names_of = |f: &File, path: &str| f.aliases(path).map(str::to_string).collect::<Vec<_>>();
        let same_names = same_files
            && stale.iter().zip(&read).all(|(&i, f)| {
                let was = old[i].map(|o| names_of(&self.files[o], &entries[i].path)).unwrap_or_default();
                was == f.as_ref().map(|f| names_of(f, &entries[i].path)).unwrap_or_default()
            });
        let mut before: Vec<Option<File>> = std::mem::take(&mut self.files).into_iter().map(Some).collect();
        let mut files: Vec<File> = old.iter().map(|o| o.and_then(|o| before[o].take()).unwrap_or_default()).collect();
        for (&i, f) in stale.iter().zip(&mut read) {
            // Unreadable: known by name only, and tried again next time.
            files[i] = f.take().unwrap_or(File { size: UNREAD, ..Default::default() });
        }
        self.files = files;
        if same_names {
            self.link(stale.into_iter());
        } else {
            self.names = Names::new(entries.into_iter().map(|e| e.path));
            self.link_all();
        }
        done
    }

    /// An index of these notes, without a folder.
    #[cfg(test)]
    pub(crate) fn of(texts: &[(String, String)]) -> Self {
        let mut texts: Vec<_> = texts.to_vec();
        texts.sort();
        let file = |(p, t): &(String, String)| File::new(&Entry { path: p.clone(), dir: false, size: t.len() as u64, mtime_ms: 1 }, if is_note(p) { t.clone() } else { String::new() });
        let mut ix = Index { files: texts.iter().map(file).collect(), names: Names::new(texts.iter().map(|t| t.0.clone())), ..Default::default() };
        ix.link_all();
        ix
    }

    fn link_all(&mut self) {
        let aliases = |names: &Names| -> Vec<(u32, String)> {
            let of = |(i, f): (usize, &File)| f.aliases(&names.files[i].path).map(|a| (i as u32, a.to_string())).collect::<Vec<_>>();
            self.files.iter().enumerate().flat_map(of).collect()
        };
        let aliases = aliases(&self.names);
        self.names.set_aliases(aliases.iter().map(|(i, a)| (*i, a.as_str())));
        self.link(0..self.files.len());
    }

    fn link(&mut self, ids: impl Iterator<Item = usize>) {
        for i in ids {
            let from = &self.names.files[i].path;
            let f = &mut self.files[i];
            f.to = f.note.links.iter().map(|l| self.names.resolve(from, &l.target, l.kind)).collect();
        }
    }

    fn file(&self, path: &str) -> Option<(usize, &File)> {
        self.names.find(path).map(|i| (i as usize, &self.files[i as usize]))
    }

    /// The places of the notes, by path.
    fn notes(&self) -> impl Iterator<Item = usize> + '_ {
        (0..self.files.len()).filter(|&i| self.names.files[i].note)
    }

    fn path(&self, i: usize) -> &str {
        &self.names.files[i].path
    }

    /// Every note, by path.
    pub fn list(&self) -> Vec<NoteInfo> {
        self.notes()
            .map(|i| {
                let (path, f) = (self.path(i), &self.files[i]);
                NoteInfo { path: path.to_string(), title: title_of(path).to_string(), aliases: f.aliases(path).map(str::to_string).collect(), tags: f.note.tags.clone(), mtime_ms: f.mtime_ms }
            })
            .collect()
    }

    /// What the note at `path` says: headings, links, tags.
    pub fn note(&self, path: &str) -> Option<&Note> {
        self.file(path).filter(|(i, _)| self.names.files[*i].note).map(|(_, f)| &f.note)
    }

    /// The file a link to `target` means when it stands in the note `from`. The
    /// target goes without heading, block and shown text; none is `from` itself.
    pub fn resolve(&self, from: &str, target: &str, kind: LinkKind) -> Option<&str> {
        self.names.resolve(from, target, kind).map(|(i, _)| self.path(i as usize))
    }

    /// The links out of a note, also those that lead nowhere yet. Links to a
    /// place in the same note (`[[#heading]]`) are left out.
    pub fn outgoing(&self, path: &str) -> Vec<Outgoing> {
        let Some((_, f)) = self.file(path) else { return Vec::new() };
        let links = f.note.links.iter().zip(&f.to).filter(|(l, _)| !l.target.is_empty());
        links.map(|(l, to)| Outgoing { path: to.map(|(i, _)| self.path(i as usize).to_string()), link: l.clone() }).collect()
    }

    /// The other notes that link to this file, by path.
    pub fn backlinks(&self, path: &str) -> Vec<Mentions> {
        let Some((me, _)) = self.file(path) else { return Vec::new() };
        let to_me = |f: &File| -> Vec<Mention> {
            let links = f.note.links.iter().zip(&f.to).filter(|(_, to)| to.is_some_and(|(i, _)| i as usize == me));
            links.map(|(l, _)| mention(&f.text, l.line, l.start, l.end)).collect()
        };
        self.mentions(self.notes().filter(|&i| i != me).map(|i| (i, to_me(&self.files[i]))), usize::MAX)
    }

    fn mentions(&self, found: impl Iterator<Item = (usize, Vec<Mention>)>, limit: usize) -> Vec<Mentions> {
        let of = |(i, mentions)| Mentions { path: self.path(i).to_string(), title: title_of(self.path(i)).to_string(), mtime_ms: self.files[i].mtime_ms, mentions };
        found.filter(|(_, m)| !m.is_empty()).take(limit).map(of).collect()
    }

    /// Every tag, the ones on most notes first. `a/b` also counts for `a`;
    /// letters' case makes no difference.
    pub fn tags(&self) -> Vec<TagCount> {
        let mut all: BTreeMap<String, TagCount> = BTreeMap::new();
        for i in self.notes() {
            let mut seen = HashSet::new();
            for tag in &self.files[i].note.tags {
                let ends = tag.match_indices('/').map(|(i, _)| i).chain([tag.len()]);
                for part in ends.map(|e| &tag[..e]) {
                    let key = fold(part);
                    let new = || TagCount { tag: part.to_string(), count: 0, total: 0 };
                    let t = all.entry(key.clone()).or_insert_with(new);
                    t.count += (part.len() == tag.len()) as usize;
                    t.total += seen.insert(key) as usize;
                }
            }
        }
        let mut all: Vec<TagCount> = all.into_values().collect();
        all.sort_by_key(|t| std::cmp::Reverse(t.total)); // stable: by name when even
        all
    }

    /// Every property, the ones in most notes first; letters' case makes no difference.
    pub fn props(&self) -> Vec<PropCount> {
        let mut all: BTreeMap<String, (BTreeMap<&str, usize>, BTreeMap<Holds, usize>)> = BTreeMap::new();
        for i in self.notes() {
            for (name, holds) in &self.files[i].note.props {
                let (names, kinds) = all.entry(fold(name)).or_default();
                *names.entry(name).or_default() += 1;
                *kinds.entry(*holds).or_default() += (*holds != Holds::Nothing) as usize;
            }
        }
        let mut all: Vec<PropCount> = all
            .into_values()
            .filter_map(|(names, kinds)| {
                let count = names.values().sum();
                let name = names.into_iter().rev().max_by_key(|(_, n)| *n)?.0.to_string();
                let holds = kinds.into_iter().filter(|(_, n)| *n > 0).rev().max_by_key(|(_, n)| *n).map_or(Holds::Nothing, |(k, _)| k);
                Some(PropCount { name, count, holds })
            })
            .collect();
        all.sort_by_key(|p| std::cmp::Reverse(p.count)); // stable: by name when even
        all
    }

    /// All notes and the links between them. Files that are no notes, and links
    /// of a note to itself, are left out.
    pub fn graph(&self) -> Graph {
        let mut place = vec![usize::MAX; self.files.len()];
        let mut nodes = Vec::new();
        let mut node = |path: &str, missing| {
            nodes.push(GraphNode { path: path.to_string(), title: title_of(path).to_string(), folder: parent(path).to_string(), degree: 0, missing });
            nodes.len() - 1
        };
        for i in self.notes() {
            place[i] = node(self.path(i), false);
        }
        let mut wanted: BTreeMap<String, (String, Vec<usize>)> = BTreeMap::new();
        let mut edges: BTreeMap<(usize, usize), usize> = BTreeMap::new();
        for i in self.notes() {
            let f = &self.files[i];
            for (l, to) in f.note.links.iter().zip(&f.to) {
                match to {
                    Some((t, _)) if place[*t as usize] != usize::MAX && *t as usize != i => *edges.entry((place[i], place[*t as usize])).or_default() += 1,
                    Some(_) => {}
                    None => {
                        if let Some(p) = missing_note(self.path(i), l) {
                            wanted.entry(fold(&p)).or_insert((p, Vec::new())).1.push(place[i]);
                        }
                    }
                }
            }
        }
        for (path, from) in wanted.into_values() {
            let to = node(&path, true);
            from.into_iter().for_each(|f| *edges.entry((f, to)).or_default() += 1);
        }
        for &(a, b) in edges.keys() {
            // Two notes that link to each other count once.
            if a < b || !edges.contains_key(&(b, a)) {
                nodes[a].degree += 1;
                nodes[b].degree += 1;
            }
        }
        Graph { nodes, edges: edges.into_iter().map(|((from, to), count)| GraphEdge { from, to, count }).collect() }
    }
}

/// Reads these entries, on several threads when there are many.
fn read_all(root: &Path, entries: &[Entry], which: &[usize]) -> Vec<Option<File>> {
    let read = |ids: &[usize]| ids.iter().map(|&i| File::read(root, &entries[i])).collect::<Vec<_>>();
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(8));
    if which.len() < 100 || threads == 1 {
        return read(which);
    }
    std::thread::scope(|s| {
        let parts: Vec<_> = which.chunks(which.len().div_ceil(threads)).map(|ids| s.spawn(move || read(ids))).collect();
        parts.into_iter().flat_map(|p| p.join().expect("reading notes")).collect()
    })
}

fn mention(text: &str, line: usize, start: usize, end: usize) -> Mention {
    let (snippet, ranges) = snippet(text, &[(start, end)]);
    Mention { line, snippet, range: ranges[0], start, end }
}

/// Where the note would be made that a link with no file asks for; `None` for a
/// picture or another kind of file.
fn missing_note(from: &str, l: &Link) -> Option<String> {
    const FILES: [&str; 36] = [
        "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic", "tiff", "pdf", "mp3", "wav", "m4a", "ogg", "flac", "mp4", "mov", "mkv", "webm", "canvas", "base", "txt", "csv", "json",
        "html", "htm", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "epub", "rtf",
    ];
    let t = l.target.trim();
    let ext = last(t).rsplit_once('.').map_or("", |(_, e)| e).to_ascii_lowercase();
    let md = l.kind == LinkKind::Markdown;
    if FILES.contains(&ext.as_str()) || (md && !is_note(t)) {
        return None;
    }
    let near = md || t.starts_with("./") || t.starts_with("../");
    let path = join(if near && !t.starts_with('/') { parent(from) } else { "" }, t).filter(|p| !p.is_empty())?;
    Some(if is_note(&path) { path } else { format!("{path}.md") })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(notes: &[(&str, &str)]) -> Index {
        Index::of(&notes.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect::<Vec<_>>())
    }

    fn marked(m: &Mention) -> String {
        m.snippet.chars().skip(m.range[0]).take(m.range[1] - m.range[0]).collect()
    }

    fn cafe() -> Index {
        of(&[
            ("開店/菜單設計.md", "---\naliases: [菜單]\ntags: [開店/菜單]\n---\n# 三款\n看 [[成本]]、![[圖.png]]、[[還沒寫]]。\n#開店 [[#三款]]\n"),
            ("開店/成本.md", "定價照 [[菜單設計|那三款]]，也看[菜單](菜單設計.md#三款)。\n\n菜單改了要重算，`菜單` 不算。\n#開店 #開店/菜單\n"),
            ("咖啡/豆子.md", "豆子要配菜單設計。Latte Art 和 start。\n#咖啡 [[還沒寫#x]] [[少了.png]]"),
            ("咖啡/art.md", "---\ntitle: 拉花\n---\n"),
            ("圖.png", ""),
        ])
    }

    #[test]
    fn the_list_of_notes() {
        let l = cafe().list();
        assert_eq!(l.iter().map(|n| n.path.as_str()).collect::<Vec<_>>(), ["咖啡/art.md", "咖啡/豆子.md", "開店/成本.md", "開店/菜單設計.md"]);
        assert_eq!((l[3].title.as_str(), &l[3].aliases[..], &l[3].tags[..]), ("菜單設計", &["菜單".to_string()][..], &["開店/菜單".to_string(), "開店".to_string()][..]));
        assert_eq!(l[0].aliases, ["拉花"]);
    }

    #[test]
    fn links_out() {
        let o = cafe().outgoing("開店/菜單設計.md");
        assert_eq!(o.iter().map(|o| (o.link.target.as_str(), o.path.as_deref())).collect::<Vec<_>>(), [("成本", Some("開店/成本.md")), ("圖.png", Some("圖.png")), ("還沒寫", None)]);
        let json = serde_json::to_value(&o[2]).unwrap();
        assert_eq!((&json["path"], &json["kind"], &json["target"]), (&serde_json::Value::Null, &"wiki".into(), &"還沒寫".into()));
    }

    #[test]
    fn links_in() {
        let b = cafe().backlinks("開店/菜單設計.md");
        assert_eq!(b.len(), 1);
        assert_eq!((b[0].path.as_str(), b[0].mentions.len()), ("開店/成本.md", 2));
        assert_eq!(b[0].mentions[0].snippet, "定價照 [[菜單設計|那三款]]，也看[菜單](菜單設計.md#三款)。");
        assert_eq!(b[0].mentions.iter().map(marked).collect::<Vec<_>>(), ["[[菜單設計|那三款]]", "[菜單](菜單設計.md#三款)"]);
        assert_eq!(cafe().backlinks("圖.png")[0].path, "開店/菜單設計.md");
        assert!(cafe().backlinks("沒有.md").is_empty());
    }

    #[test]
    fn mentions_without_a_link() {
        let ix = cafe();
        let u = ix.unlinked("開店/菜單設計.md", 10);
        assert_eq!(u.iter().map(|m| (m.path.as_str(), m.mentions.iter().map(marked).collect())).collect::<Vec<_>>(), [
            ("咖啡/豆子.md", vec!["菜單設計".to_string()]),
            ("開店/成本.md", vec!["菜單".to_string()]),
        ]);
        assert_eq!(u[1].mentions[0].line, 3);
        // Not inside another word.
        let u = ix.unlinked("咖啡/art.md", 10);
        assert_eq!(u[0].mentions.iter().map(marked).collect::<Vec<_>>(), ["Art"]);
        assert_eq!(ix.unlinked("開店/菜單設計.md", 1).len(), 1);
    }

    #[test]
    fn mentions_in_the_other_unicode_form() {
        let ix = of(&[("Café.md", ""), ("a.md", "İ 去 CAFE\u{301} 坐坐，\n[[x]] cafe\u{301}")]);
        let m = &ix.unlinked("Café.md", 9)[0].mentions;
        assert_eq!(m.iter().map(marked).collect::<Vec<_>>(), ["CAFE\u{301}", "cafe\u{301}"]);
        assert_eq!(m[1].line, 2);
    }

    #[test]
    fn long_lines_become_snippets() {
        let t = format!("{}👨‍👩‍👧e\u{301}{}[[b]]{}", "前".repeat(500), "中".repeat(39), "後".repeat(500));
        let m = &of(&[("a.md", &t), ("b.md", "")]).backlinks("b.md")[0].mentions[0];
        assert!(m.snippet.starts_with("…中") && m.snippet.ends_with("後…") && m.snippet.chars().count() <= 162, "{}", m.snippet);
        assert_eq!(marked(m), "[[b]]");
        let long = format!("[[b|{}]] x", "字".repeat(400));
        let m = &of(&[("a.md", &long), ("b.md", "")]).backlinks("b.md")[0].mentions[0];
        assert_eq!(m.range, [0, 160]);
    }

    #[test]
    fn tags_with_counts() {
        let t = cafe().tags();
        assert_eq!(t.iter().map(|t| (t.tag.as_str(), t.count, t.total)).collect::<Vec<_>>(), [("開店", 2, 2), ("開店/菜單", 2, 2), ("咖啡", 1, 1)]);
        let t = of(&[("a.md", "#A/b #a/c"), ("b.md", "#a/B")]).tags();
        assert_eq!(t.iter().map(|t| (t.tag.as_str(), t.count, t.total)).collect::<Vec<_>>(), [("A", 0, 2), ("A/b", 2, 2), ("a/c", 1, 1)]);
    }

    #[test]
    fn properties_with_counts() {
        let p = of(&[
            ("a.md", "---\nDue: 2026-12-27\nstatus: 好\nup:\n  - \"[[b]]\"\ndone: true\nempty:\n---\n"),
            ("b.md", "---\ndue: 2026-12-28T09:30\nup: [a, b]\nstatus: 2026-12-1\n---\n"),
            ("c.md", "---\ndue:\nstatus: \"2026-12-27\"\n---\nnot: this\n"),
        ])
        .props();
        let want = [("due", 3, Holds::Date), ("status", 3, Holds::Text), ("up", 2, Holds::List), ("done", 1, Holds::Check), ("empty", 1, Holds::Nothing)];
        assert_eq!(p.iter().map(|p| (p.name.as_str(), p.count, p.holds)).collect::<Vec<_>>(), want);
    }

    #[test]
    fn the_graph() {
        let g = cafe().graph();
        let n: Vec<_> = g.nodes.iter().map(|n| (n.path.as_str(), n.folder.as_str(), n.degree, n.missing)).collect();
        assert_eq!(n, [("咖啡/art.md", "咖啡", 0, false), ("咖啡/豆子.md", "咖啡", 1, false), ("開店/成本.md", "開店", 1, false), ("開店/菜單設計.md", "開店", 2, false), ("還沒寫.md", "", 2, true)]);
        assert_eq!(g.edges.iter().map(|e| (e.from, e.to, e.count)).collect::<Vec<_>>(), [(1, 4, 1), (2, 3, 2), (3, 2, 1), (3, 4, 1)]);
        assert_eq!(g, cafe().graph());
    }

    #[test]
    fn searching() {
        let ix = cafe();
        let paths = |q: &str| ix.search(q, 10).into_iter().map(|h| h.path).collect::<Vec<_>>();
        assert_eq!(paths("菜單"), ["開店/菜單設計.md", "咖啡/豆子.md", "開店/成本.md"]);
        assert_eq!(paths("設計"), ["開店/菜單設計.md", "咖啡/豆子.md", "開店/成本.md"]);
        assert_eq!(paths("LATTE　豆子"), ["咖啡/豆子.md"]);
        assert_eq!(paths("拉花"), ["咖啡/art.md"]);
        assert_eq!(paths("latte 沒有"), [""; 0]);
        assert_eq!(paths("#開店/菜 成本"), ["開店/成本.md", "開店/菜單設計.md"]);
        assert_eq!(paths("  "), [""; 0]);
        let h = &ix.search("latte 豆子", 1)[0];
        assert_eq!((h.snippet.as_str(), &h.ranges[..], &h.title_ranges[..], h.line), ("豆子要配菜單設計。Latte Art 和 start。", &[[0, 2], [9, 14]][..], &[[0, 2]][..], 1));
        // Found by its name only: the first line, nothing marked.
        let h = &of(&[("菜單.md", "---\na: b\n---\n\n第一行\n")]).search("菜單", 1)[0];
        assert_eq!((h.snippet.as_str(), h.line, h.ranges.len()), ("第一行", 5, 0));
        assert_eq!(of(&[("Cafe\u{301}.md", "")]).search("CAFÉ", 1)[0].title_ranges, [[0, 5]]);
    }

    #[test]
    fn refresh_reads_only_what_changed() {
        let d = tempfile::tempdir().unwrap();
        let write = |p: &str, t: &str| {
            let p = d.path().join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        };
        write("a.md", "[[b]] [[新]]");
        write("夾/b.md", "x");
        write(".obsidian/c.md", "[[b]]");
        write("圖.png", "\u{1}");
        let mut ix = Index::new();
        let r = ix.refresh(d.path());
        assert_eq!((r.notes, r.read, r.removed, r.changed), (2, 2, 0, true));
        assert!(!ix.refresh(d.path()).changed);
        assert_eq!(ix.resolve("a.md", "b", LinkKind::Wiki), Some("夾/b.md"));
        // A new name for an old note, and changed text.
        write("夾/b.md", "---\naliases: 新\n---\n");
        let r = ix.refresh(d.path());
        assert_eq!((r.read, r.removed, r.changed), (1, 0, true));
        assert_eq!(ix.outgoing("a.md")[1].path.as_deref(), Some("夾/b.md"));
        write("夾/新.md", "");
        ix.refresh(d.path());
        assert_eq!(ix.outgoing("a.md")[1].path.as_deref(), Some("夾/新.md"));
        write("a.md", "[[新]] only");
        ix.refresh(d.path());
        assert_eq!(ix.backlinks("夾/b.md"), []);
        std::fs::remove_dir_all(d.path().join("夾")).unwrap();
        let r = ix.refresh(d.path());
        assert_eq!((r.notes, r.read, r.removed), (1, 0, 2));
        assert_eq!(ix.outgoing("a.md")[0].path, None);
        // Not UTF-8: listed, nothing read from it.
        std::fs::write(d.path().join("壞.md"), b"[[a]] \xff").unwrap();
        ix.refresh(d.path());
        assert!(ix.list().len() == 2 && ix.backlinks("a.md").is_empty() && !ix.refresh(d.path()).changed);
        assert_eq!(ix.refresh(&d.path().join("none")).notes, 0);
    }
}

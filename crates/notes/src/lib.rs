//! Prism's documents: one folder of Markdown notes on this computer.
//!
//! The files are the only truth. Nothing here keeps a database: what is worked
//! out from the notes (links, tags) is read from them again.
//!
//! - [`store`]: the folder itself: its tree, and making, saving, renaming,
//!   moving and removing notes, with a copy of the old text kept each time.
//! - [`index`]: what the notes say about each other: links, tags, search.
//! - [`layout`]: where each note stands in the picture of all links.
//! - [`shared`]: which folder it is, and what the page and the AI share.
//!
//! Every path that comes in or goes out is relative to the folder, with `/`
//! between its parts. Folders and files whose name starts with a dot
//! (`.obsidian`, `.git`, `.trash`) are never listed, read or written.

pub mod index;
pub mod layout;
pub mod shared;
pub mod store;

use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;

/// The walk stops after this many entries.
pub const MAX_ENTRIES: usize = 50_000;

/// One file or folder in the documents folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Entry {
    /// Relative to the folder, `/` between the parts.
    pub path: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dir: bool,
    pub size: u64,
    pub mtime_ms: u64,
}

/// A Markdown note, by its name.
pub fn is_note(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && !stem.ends_with('/') && (ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")))
}

/// A note's title: its file name without the ending.
pub fn title_of(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    if is_note(name) { name.rsplit_once('.').map_or(name, |(s, _)| s) } else { name }
}

pub fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64)
}

/// Everything in `root`, folders too, sorted by path; `true` when it stopped at
/// [`MAX_ENTRIES`]. Links to other places are not followed.
pub fn walk(root: &Path) -> (Vec<Entry>, bool) {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(meta) = e.metadata() else { continue };
            if name.starts_with('.') || !(meta.is_dir() || meta.is_file()) {
                continue;
            }
            if out.len() >= MAX_ENTRIES {
                out.sort_by(|a: &Entry, b| a.path.cmp(&b.path));
                return (out, true);
            }
            let path = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if meta.is_dir() {
                stack.push((e.path(), path.clone()));
            }
            out.push(Entry { path, dir: meta.is_dir(), size: if meta.is_dir() { 0 } else { meta.len() }, mtime_ms: mtime_ms(&meta) });
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    (out, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(is_note("a.md") && is_note("x/筆記.MD") && is_note("v1.2.markdown"));
        assert!(!is_note(".md") && !is_note("x/.md") && !is_note("a.txt") && !is_note("md"));
        assert_eq!(title_of("開店/v1.2 菜單.md"), "v1.2 菜單");
        assert_eq!(title_of("pic.png"), "pic.png");
    }

    #[test]
    fn the_walk_skips_hidden_things() {
        let d = tempfile::tempdir().unwrap();
        for p in ["b.md", "開店/菜單.md", "開店/圖.png", ".obsidian/app.json", "開店/.trash/x.md"] {
            let p = d.path().join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        let (all, cut) = walk(d.path());
        assert_eq!(all.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["b.md", "開店", "開店/圖.png", "開店/菜單.md"]);
        assert!(!cut && all[1].dir && !all[0].dir);
    }
}

//! Which file a link means.

use std::collections::HashMap;

use super::fold::fold;
use super::parse::LinkKind;
use crate::is_note;

/// One file, with what its path is compared by.
#[derive(Debug, Clone)]
pub(super) struct Name {
    pub path: String,
    pub note: bool,
    /// The folded path, a note's without its ending.
    pub key: String,
    /// A note's folded ending.
    ext: String,
}

impl Name {
    fn new(path: String) -> Self {
        let note = is_note(&path);
        let mut key = fold(&path);
        let ext = if note { key.rfind('.').map_or(String::new(), |i| key.split_off(i)) } else { String::new() };
        Name { path, note, key, ext }
    }

    /// The folded file name, a note's without its ending.
    pub fn title_key(&self) -> &str {
        last(&self.key)
    }
}

/// How a link found its file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum How {
    /// No target: the note itself.
    Own,
    /// From the folder of the note.
    Relative,
    /// From the top folder.
    Root,
    /// By its name, or the end of its path.
    Name,
    Alias,
}

/// The files by name, sorted by path at first; an id is a place in `files`.
#[derive(Debug, Default)]
pub(super) struct Names {
    pub files: Vec<Name>,
    by_name: HashMap<String, Vec<u32>>,
    by_alias: HashMap<String, Vec<u32>>,
}

impl Names {
    pub fn new(paths: impl Iterator<Item = String>) -> Self {
        let mut names = Names { files: paths.map(Name::new).collect(), ..Default::default() };
        for (i, f) in names.files.iter().enumerate() {
            names.by_name.entry(f.title_key().to_string()).or_default().push(i as u32);
        }
        names
    }

    pub fn set_aliases<'a>(&mut self, aliases: impl Iterator<Item = (u32, &'a str)>) {
        self.by_alias.clear();
        for (id, a) in aliases {
            self.by_alias.entry(fold(a.trim())).or_default().push(id);
        }
    }

    /// The file at this path, also when the path is written in the other
    /// Unicode form or in other letters' case.
    pub fn find(&self, path: &str) -> Option<u32> {
        self.pick(&self.named(&fold(last(path))), path, "", true).filter(|&i| {
            let f = &self.files[i as usize];
            f.note == is_note(path)
        })
    }

    pub fn resolve(&self, from: &str, target: &str, kind: LinkKind) -> Option<(u32, How)> {
        let t = target.trim();
        if t.is_empty() {
            return self.find(from).map(|i| (i, How::Own));
        }
        let dir = parent(from);
        let cands = self.named(&fold(last(t)));
        let exact = |base: &str, how| join(base, t).and_then(|p| self.pick(&cands, &p, dir, true)).map(|i| (i, how));
        if let Some(rest) = t.strip_prefix('/') {
            return join("", rest).and_then(|p| self.pick(&cands, &p, dir, true)).map(|i| (i, How::Root));
        }
        let relative = || exact(dir, How::Relative);
        if t.starts_with("./") || t.starts_with("../") {
            return relative();
        }
        let md = kind == LinkKind::Markdown;
        md.then(relative)
            .flatten()
            .or_else(|| exact("", How::Root))
            .or_else(|| (!md && t.contains('/')).then(relative).flatten())
            .or_else(|| self.pick(&cands, &join("", t)?, dir, false).map(|i| (i, How::Name)))
            .or_else(|| {
                let ids = self.by_alias.get(&fold(t)).filter(|_| !md)?;
                let fdir = fold(dir);
                ids.iter().min_by_key(|&&i| (self.rank(i, &fdir), &self.files[i as usize].path)).map(|&i| (i, How::Alias))
            })
    }

    /// The files a (folded) last part of a target may mean.
    fn named(&self, name: &str) -> Vec<u32> {
        let mut out = self.by_name.get(name).cloned().unwrap_or_default();
        if is_note(name) {
            out.extend(self.by_name.get(&name[..name.rfind('.').unwrap_or(0)]).into_iter().flatten());
        }
        out
    }

    /// The best of `cands` that is at `path` (`exact`) or whose path ends so.
    fn pick(&self, cands: &[u32], path: &str, dir: &str, exact: bool) -> Option<u32> {
        if cands.is_empty() {
            return None;
        }
        let (want, fdir) = (fold(path), fold(dir));
        cands
            .iter()
            .filter_map(|&i| {
                let f = &self.files[i as usize];
                let at = |want: &str| if exact { f.key == want } else { f.key.strip_suffix(want).is_some_and(|r| r.is_empty() || r.ends_with('/')) };
                // With its ending written, a file comes before the note `x.png.md`;
                // without, the note `x` before a file that has no ending.
                let tier = if f.note && want.strip_suffix(f.ext.as_str()).is_some_and(at) {
                    0
                } else if at(&want) {
                    if f.note { 1 } else if f.title_key().contains('.') { 0 } else { 2 }
                } else {
                    return None;
                };
                let other_case = !f.path.contains(path);
                // By path when even: ids are not in that order while a rename is planned.
                Some((tier, self.rank(i, &fdir), other_case, &f.path, i))
            })
            .min()
            .map(|(.., i)| i)
    }

    /// Same folder first, then the shortest path.
    fn rank(&self, id: u32, fdir: &str) -> (bool, usize) {
        let f = &self.files[id as usize];
        (parent(&f.key) != fdir, f.path.chars().count())
    }
}

pub(super) fn last(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub(super) fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

/// `path` from the folder `base`, with `.` and `..` worked out; `None` when it
/// leaves the top folder.
pub(super) fn join(base: &str, path: &str) -> Option<String> {
    let mut parts: Vec<&str> = base.split('/').filter(|p| !p.is_empty()).collect();
    for p in path.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to(files: &[&str], from: &str, target: &str, kind: LinkKind) -> Option<String> {
        let mut n = Names::new(files.iter().map(|s| s.to_string()));
        n.set_aliases([(0, "別名")].into_iter());
        n.resolve(from, target, kind).map(|(i, _)| n.files[i as usize].path.clone())
    }

    #[test]
    fn like_obsidian() {
        let files = ["一/筆記.md", "二/筆記.md", "二/深/筆記.md", "二/深/只有.md", "圖.png", "圖.png.md", "Bob.markdown"];
        for (from, target, want) in [
            ("二/x.md", "筆記", Some("二/筆記.md")),
            ("二/深/x.md", "筆記.md", Some("二/深/筆記.md")),
            ("x.md", "筆記", Some("一/筆記.md")),
            ("x.md", "二/筆記", Some("二/筆記.md")),
            ("x.md", "/二/筆記", Some("二/筆記.md")),
            ("x.md", "/筆記", None),
            ("一/x.md", "深/只有", Some("二/深/只有.md")),
            ("一/x.md", "../二/深/只有", Some("二/深/只有.md")),
            ("一/x.md", "../../二/筆記", None),
            ("一/x.md", "./只有", None),
            ("x.md", "圖.png", Some("圖.png")),
            ("x.md", "圖.png.md", Some("圖.png.md")),
            ("x.md", "圖", None),
            ("x.md", "bob", Some("Bob.markdown")),
            ("x.md", "bob.MARKDOWN", Some("Bob.markdown")),
            ("x.md", "bob.md", None),
            ("x.md", "別名", Some("一/筆記.md")),
            ("二/筆記.md", "", Some("二/筆記.md")),
            ("x.md", "沒有", None),
        ] {
            assert_eq!(to(&files, from, target, LinkKind::Wiki).as_deref(), want, "{from} {target}");
        }
    }

    #[test]
    fn a_path_from_the_top_comes_first() {
        let files = ["a.md", "d/a.md"];
        assert_eq!(to(&files, "d/x.md", "a", LinkKind::Wiki).unwrap(), "a.md");
        assert_eq!(to(&files, "d/x.md", "a.md", LinkKind::Markdown).unwrap(), "d/a.md");
        assert_eq!(to(&files, "e/x.md", "d/a.md", LinkKind::Markdown).unwrap(), "d/a.md");
        assert_eq!(to(&files, "e/x.md", "別名", LinkKind::Markdown), None);
    }

    #[test]
    fn both_unicode_forms() {
        let files = ["Cafe\u{301}/か\u{3099}.md"];
        assert_eq!(to(&files, "x.md", "が", LinkKind::Wiki).as_deref(), Some(files[0]));
        assert_eq!(to(&files, "CAFÉ/x.md", "が.md", LinkKind::Markdown).as_deref(), Some(files[0]));
        assert_eq!(to(&["が.md"], "x.md", "か\u{3099}", LinkKind::Wiki).as_deref(), Some("が.md"));
    }
}

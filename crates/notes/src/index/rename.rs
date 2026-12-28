//! What has to change in the notes when files are renamed or moved. Only a
//! plan: the caller writes the files.

use std::collections::HashMap;

use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use super::fold::fold;
use super::parse::{parse, Link, LinkKind};
use super::resolve::{last, parent, How, Names};
use super::Index;
use crate::is_note;

/// Put `text` in place of the bytes `start..end`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Edit {
    pub start: usize,
    pub end: usize,
    pub text: String,
}

/// The edits of one note, in the order of the text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NoteEdits {
    /// Where the note is before the rename.
    pub path: String,
    /// Where it is after it: another place when it moves too.
    pub new_path: String,
    /// The text the ranges belong to: of a file with this time and size.
    pub mtime_ms: u64,
    pub size: u64,
    pub edits: Vec<Edit>,
}

/// `text` with the edits made. When they do not fit it (past its end, over one
/// another, inside a character), it comes back as it was.
pub fn apply_edits(text: &str, edits: &[Edit]) -> String {
    let mut sorted: Vec<&Edit> = edits.iter().collect();
    sorted.sort_by_key(|e| (e.start, e.end));
    let (mut out, mut at) = (String::with_capacity(text.len()), 0);
    for e in sorted {
        let (Some(before), Some(_)) = (text.get(at..e.start), text.get(e.start..e.end)) else { return text.to_string() };
        out.push_str(before);
        out.push_str(&e.text);
        at = e.end;
    }
    out.push_str(&text[at..]);
    out
}

impl Index {
    /// The edits that keep every link working when the file or folder at
    /// `old_path` becomes `new_path`. A link keeps its heading, shown words and
    /// style, and stays a bare name when it was one, unless that name then means
    /// another note. Links that work anyway, such as those by an alias, stay.
    ///
    /// The ranges are of the notes as last read: refresh first, and leave out
    /// (or plan again) a note whose time or size is no longer the given one.
    pub fn rename_edits(&self, old_path: &str, new_path: &str) -> Vec<NoteEdits> {
        let (old, new) = (old_path.trim_matches('/'), new_path.trim_matches('/'));
        let files = &self.names.files;
        // Id → new path.
        let mut moved: HashMap<u32, String> = HashMap::new();
        if let Some(i) = self.names.find(old) {
            moved.insert(i, new.to_string());
        } else if !old.is_empty() {
            let inside = |p: &str, dir: &str| p.strip_prefix(dir).filter(|r| r.starts_with('/')).map(|r| format!("{new}{r}"));
            let find = |to: &dyn Fn(&str) -> Option<String>| files.iter().enumerate().filter_map(|(i, f)| Some((i as u32, to(&f.path)?))).collect::<HashMap<_, _>>();
            moved = find(&|p| inside(p, old));
            if moved.is_empty() {
                // The folder's name in the other Unicode form.
                let (depth, key) = (old.split('/').count(), fold(old));
                moved = find(&|p| {
                    let dir = p.match_indices('/').nth(depth - 1).map(|(i, _)| &p[..i]).filter(|d| fold(d) == key)?;
                    inside(p, dir)
                });
            }
        }
        if moved.is_empty() {
            return Vec::new();
        }
        let at = |i: usize| moved.get(&(i as u32)).map_or(files[i].path.as_str(), String::as_str);
        let mut after = Names::new((0..files.len()).map(|i| at(i).to_string()));
        after.set_aliases(self.notes().flat_map(|i| self.files[i].aliases(self.path(i)).map(move |a| (i as u32, a))));
        let plan = Plan { before: &self.names, after: &after };
        self.notes()
            .filter_map(|i| {
                let f = &self.files[i];
                let edits: Vec<Edit> = f.note.links.iter().zip(&f.to).filter_map(|(l, to)| plan.edit(&f.text, i, l, (*to)?)).collect();
                (!edits.is_empty()).then(|| NoteEdits { path: self.path(i).to_string(), new_path: at(i).to_string(), mtime_ms: f.mtime_ms, size: f.size, edits })
            })
            .collect()
    }
}


impl Index {
    /// The links of `text`, the note at `from`, that lead to a heading of `path`.
    fn to_headings<'a>(&'a self, from: &'a str, links: &'a [Link], path: &'a str) -> impl Iterator<Item = (&'a Link, &'a str)> {
        links.iter().filter_map(move |l| {
            let heading = l.heading.as_deref()?;
            let to = if l.target.is_empty() { Some(from) } else { self.resolve(from, &l.target, l.kind) };
            (to == Some(path)).then_some((l, heading))
        })
    }

    /// The headings that links of `path` to itself lead to, in `text`.
    pub(super) fn own_links(&self, path: &str, text: &str) -> Vec<String> {
        self.to_headings(path, &parse(text).links, path).map(|(_, h)| h.to_string()).collect()
    }

    /// The links in other notes to headings of `path`: the note, and what it says for the heading.
    pub(super) fn links_into(&self, path: &str) -> Vec<(String, String)> {
        let others = self.notes().filter(|&i| self.path(i) != path);
        others.flat_map(|i| self.to_headings(self.path(i), &self.files[i].note.links, path).map(move |(_, h)| (self.path(i).to_string(), h.to_string()))).collect()
    }

    /// The headings of `path` that links lead to, each once, as the links write
    /// them (`Heading`, `Heading#Deeper`). `text`: what the note itself says now.
    pub fn headings_used(&self, path: &str, text: &str) -> Vec<String> {
        let mut used = self.own_links(path, text);
        used.extend(self.links_into(path).into_iter().map(|(_, h)| h));
        used.sort_unstable();
        used.dedup();
        used
    }

    /// The edits that make links to the headings of `path` say what `parts` has
    /// for them. The note itself is left out: see [`Index::relink_text`].
    pub fn relink(&self, path: &str, parts: &HashMap<String, String>) -> Vec<NoteEdits> {
        self.notes()
            .filter(|&i| self.path(i) != path)
            .filter_map(|i| {
                let f = &self.files[i];
                let edits = self.relink_in(&f.text, self.path(i), &f.note.links, path, parts);
                (!edits.is_empty()).then(|| NoteEdits { path: self.path(i).to_string(), new_path: self.path(i).to_string(), mtime_ms: f.mtime_ms, size: f.size, edits })
            })
            .collect()
    }

    /// The same for the links of `path` to itself, in `text`, what it says now.
    pub fn relink_text(&self, path: &str, text: &str, parts: &HashMap<String, String>) -> Vec<Edit> {
        self.relink_in(text, path, &parse(text).links, path, parts)
    }

    fn relink_in(&self, text: &str, from: &str, links: &[Link], path: &str, parts: &HashMap<String, String>) -> Vec<Edit> {
        self.to_headings(from, links, path)
            .filter_map(|(l, heading)| {
                let new = parts.get(heading).filter(|n| *n != heading)?;
                let (start, end) = l.part;
                let raw = text.get(start..end)?;
                let text = if l.kind == LinkKind::Markdown {
                    let (angle, all) = (text[..l.target_start].ends_with('<'), raw.is_ascii() && !heading.is_ascii());
                    new.split('#').map(|h| address(h, angle, all)).collect::<Vec<_>>().join("#")
                } else if new.contains(['[', ']', '|', '\n']) {
                    return None;
                } else {
                    quoted(new, l.front.flatten())
                };
                Some(Edit { start, end, text })
            })
            .collect()
    }
}

/// `s` inside the quote mark a property is written with.
fn quoted(s: &str, quote: Option<u8>) -> String {
    match quote {
        Some(b'\'') => s.replace('\'', "''"),
        Some(b'"') => s.replace('"', "\\\""),
        _ => s.to_string(),
    }
}

/// The same files (ids) before and after the rename.
struct Plan<'a> {
    before: &'a Names,
    after: &'a Names,
}

impl Plan<'_> {
    fn edit(&self, text: &str, from: usize, l: &Link, (id, how): (u32, How)) -> Option<Edit> {
        if how == How::Own {
            return None;
        }
        let (old, new) = (&self.before.files[id as usize].path, &self.after.files[id as usize].path);
        let from = &self.after.files[from].path;
        let works = |t: &str| match self.after.resolve(from, t, l.kind) {
            Some((i, h)) if i != id || (h == How::Alias && how != How::Alias) => false,
            // Other programs only know addresses from the note's own folder.
            Some((_, h)) => l.kind == LinkKind::Wiki || how != How::Relative || h == How::Relative,
            None => false,
        };
        let ext = is_note(&l.target);
        let show = |p: &str| if ext || !is_note(p) { p.to_string() } else { p[..p.rfind('.').unwrap_or(p.len())].to_string() };
        // `latte` renamed to `Latte` would still work, but look old.
        let same = |a: &str, b: &str| a.nfc().eq(b.nfc());
        let looks_old = how != How::Alias && same(last(l.target.trim()), last(&show(old))) && !same(last(&show(old)), last(&show(new)));
        if !looks_old && works(&l.target) {
            return None;
        }
        let full: String = show(new).nfc().collect();
        let t = l.target.trim();
        let near = relative(parent(from), &full);
        let written = if how == How::Relative {
            if t.starts_with("./") && !near.starts_with("../") {
                format!("./{near}")
            } else if l.kind == LinkKind::Markdown || t.starts_with("./") || t.starts_with("../") {
                near.clone()
            } else if near.starts_with("../") {
                full.clone()
            } else {
                near.clone()
            }
        } else if t.starts_with('/') {
            format!("/{full}")
        } else if how == How::Alias || !t.contains('/') {
            last(&full).to_string()
        } else if how == How::Root {
            full.clone()
        } else {
            let parts: Vec<&str> = full.split('/').collect();
            parts[parts.len().saturating_sub(t.split('/').count())..].join("/")
        };
        let near = if near.starts_with("../") { near } else { format!("./{near}") };
        let whole: String = new.nfc().collect();
        let beside = relative(parent(from), &whole);
        let mut tries = vec![written];
        if l.kind == LinkKind::Markdown {
            tries.extend([near, beside.clone()]);
        }
        tries.extend([full.clone(), format!("/{full}"), whole.clone(), format!("/{whole}")]);
        let target = tries.into_iter().find(|t| works(t))?;
        if target == l.target {
            return None;
        }
        write(text, l, how, &target, &beside)
    }
}

/// The new target, written the way the old one was. `beside`: the new path from
/// the note's folder.
fn write(text: &str, l: &Link, how: How, target: &str, beside: &str) -> Option<Edit> {
    let raw = &text[l.target_start..l.target_end];
    if l.kind == LinkKind::Markdown {
        let angle = text[..l.target_start].ends_with('<');
        // Letters stay readable unless they were all written as `%E5…`.
        let all = raw.is_ascii() && !l.target.is_ascii();
        return Some(Edit { start: l.target_start, end: l.target_end, text: address(target, angle, all) });
    }
    let safe = !target.contains(['#', '^', '[', ']', '|', '\\', '`', '\n']) && !target.contains("%%") && !target.contains("<!--") && target.trim() == target;
    if let Some(quote) = l.front {
        let text = quoted(target, quote);
        return safe.then_some(Edit { start: l.target_start, end: l.target_end, text });
    }
    let shown = l.text.clone().or_else(|| (how == How::Alias && !l.embed).then(|| l.target.clone()));
    if safe {
        let mut new = target.to_string();
        let mut end = l.target_end;
        if let (Some(shown), None) = (&shown, &l.text) {
            // The alias was what one read here: keep it as shown words.
            let line = text[..l.start].rfind('\n').map_or(0, |i| i + 1)..text[l.end..].find('\n').map_or(text.len(), |i| l.end + i);
            let table = text[line.start..l.start].contains('|') || text[l.end..line.end].contains('|');
            end = l.end - 2;
            new = format!("{target}{}{}{shown}", text[l.target_end..end].trim_end_matches(['|', '\\']), if table { "\\|" } else { "|" });
        }
        return Some(Edit { start: l.target_start, end, text: new });
    }
    // `[[…]]` has no way to write this name: a Markdown link has.
    let place = match (&l.heading, &l.block) {
        (Some(h), _) => format!("#{}", address(h, false, false)),
        (_, Some(b)) => format!("#^{}", address(b, false, false)),
        _ => String::new(),
    };
    let shown = shown.unwrap_or_else(|| l.target.clone());
    let mut label = String::new();
    for c in shown.chars() {
        if matches!(c, '[' | ']' | '\\' | '`' | '|' | '%' | '<' | '#' | '*') {
            label.push('\\');
        }
        label.push(c);
    }
    Some(Edit { start: l.start, end: l.end, text: format!("{}[{label}]({}{place})", if l.embed { "!" } else { "" }, address(beside, false, false)) })
}

/// `path` as seen from the folder `dir`.
fn relative(dir: &str, path: &str) -> String {
    let dir: Vec<&str> = dir.split('/').filter(|p| !p.is_empty()).collect();
    let parts: Vec<&str> = path.split('/').collect();
    let same = dir.iter().zip(&parts[..parts.len() - 1]).take_while(|(a, b)| fold(a) == fold(b)).count();
    let up = dir[same..].iter().map(|_| "..");
    up.chain(parts[same..].iter().copied()).collect::<Vec<_>>().join("/")
}

/// A path as a link address. `angle`: it stands in `<…>`; `all`: letters that
/// are not ASCII are written as bytes too.
fn address(path: &str, angle: bool, all: bool) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        let special = match c {
            '%' | '#' | '<' | '>' | '\\' | '`' | '|' | '[' | ']' => true,
            ' ' | '(' | ')' | '"' | '?' | ':' => !angle || c == ':',
            c if c.is_ascii() => c.is_ascii_control(),
            c => all || c.is_whitespace(),
        };
        if special {
            c.encode_utf8(&mut [0; 4]).bytes().for_each(|b| out.push_str(&format!("%{b:02X}")));
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(notes: &[(&str, &str)]) -> Vec<(String, String)> {
        notes.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect()
    }

    /// The folder after the rename, with the edits made.
    fn renamed(notes: &[(String, String)], old: &str, new: &str) -> Vec<(String, String)> {
        let plan = Index::of(notes).rename_edits(old, new);
        let place = |p: &str| if p == old { new.to_string() } else { p.strip_prefix(old).filter(|r| r.starts_with('/')).map_or(p.to_string(), |r| format!("{new}{r}")) };
        notes
            .iter()
            .map(|(p, t)| match plan.iter().find(|e| e.path == *p) {
                Some(e) => {
                    assert_eq!(e.new_path, place(p));
                    (e.new_path.clone(), apply_edits(t, &e.edits))
                }
                None => (place(p), t.clone()),
            })
            .collect()
    }

    /// The text of the first note after the rename.
    fn first(notes: &[(&str, &str)], old: &str, new: &str) -> String {
        renamed(&texts(notes), old, new).swap_remove(0).1
    }

    #[test]
    fn a_new_name_keeps_how_links_were_written() {
        let t = "[[菜單]] [[菜單#冬|x]] ![[菜單#^a]] [[ 開店/菜單.md ]] [[菜單|菜單]] [菜](開店/菜單.md#冬 \"題\") [菜](<開店/菜單.md>) [菜](%E9%96%8B%E5%BA%97/%E8%8F%9C%E5%96%AE.md) `[[菜單]]`\n| [[菜單\\|x]] |";
        let want = "[[新 菜單]] [[新 菜單#冬|x]] ![[新 菜單#^a]] [[ 開店/新 菜單.md ]] [[新 菜單|菜單]] [菜](開店/新%20菜單.md#冬 \"題\") [菜](<開店/新 菜單.md>) [菜](%E9%96%8B%E5%BA%97/%E6%96%B0%20%E8%8F%9C%E5%96%AE.md) `[[菜單]]`\n| [[新 菜單\\|x]] |";
        assert_eq!(first(&[("a.md", t), ("開店/菜單.md", "")], "開店/菜單.md", "開店/新 菜單.md"), want);
    }

    #[test]
    fn a_move_changes_only_what_has_to() {
        let t = "[[菜單]] [[開店/菜單]] [[/開店/菜單]] [m](開店/菜單.md) [r](./開店/菜單.md) ![[圖.png]]";
        let notes = [("a.md", t), ("開店/菜單.md", ""), ("圖.png", "")];
        assert_eq!(first(&notes, "開店/菜單.md", "二/深/菜單.md"), "[[菜單]] [[二/深/菜單]] [[/二/深/菜單]] [m](二/深/菜單.md) [r](./二/深/菜單.md) ![[圖.png]]");
        assert_eq!(first(&notes, "圖.png", "圖/一.png"), t.replace("圖.png", "一.png"));
        // The note with the links moves.
        assert_eq!(first(&notes, "a.md", "二/a.md"), "[[菜單]] [[開店/菜單]] [[/開店/菜單]] [m](../開店/菜單.md) [r](../開店/菜單.md) ![[圖.png]]");
    }

    #[test]
    fn a_whole_folder_moves() {
        let notes = texts(&[("x.md", "[[店/a]] [[a]] [m](店/a.md)"), ("店/a.md", "[b](b.md) [x](../x.md) [[店/b]] ![](圖/1.png)"), ("店/b.md", "[[../x]] [[./a]]"), ("店/圖/1.png", ""), ("店長.md", "[[店長]]")]);
        let out = renamed(&notes, "店", "新/店二");
        assert_eq!(out[0].1, "[[新/店二/a]] [[a]] [m](新/店二/a.md)");
        assert_eq!(out[1], ("新/店二/a.md".to_string(), "[b](b.md) [x](../../x.md) [[新/店二/b]] ![](圖/1.png)".to_string()));
        assert_eq!(out[2].1, "[[../../x]] [[./a]]");
        assert_eq!(out[4], notes[4]);
    }

    #[test]
    fn a_name_that_became_ambiguous_gets_its_path() {
        // To the renamed note, and to one that had the name before.
        let notes = [("甲/x.md", "[[b]] [[c]]"), ("乙/b.md", ""), ("丙丙/c.md", "")];
        assert_eq!(first(&notes, "丙丙/c.md", "丙丙/b.md"), "[[b]] [[丙丙/b]]");
        assert_eq!(first(&notes, "丙丙/c.md", "甲/b.md"), "[[乙/b]] [[b]]");
        assert_eq!(first(&notes, "丙丙/c.md", "b.md"), "[[乙/b]] [[b]]");
        assert_eq!(first(&[("甲/x.md", "[[c]]"), ("b/b.md", ""), ("c.md", "")], "c.md", "bbb/b.md"), "[[bbb/b]]");
    }

    #[test]
    fn a_note_named_like_a_picture() {
        let notes = [("夾/x.md", "[m](a) [[a]]"), ("夾/a.md", ""), ("夾/圖.png", "")];
        assert_eq!(first(&notes, "夾/a.md", "夾/圖.png.md"), "[m](圖.png.md) [[夾/圖.png.md]]");
    }

    #[test]
    fn links_by_an_alias() {
        let notes = [("x.md", "[[別名]] | [[別名#a]] [[別名|字]] ![[別名]]"), ("a.md", "---\naliases: 別名\n---\n"), ("b.md", "")];
        assert_eq!(first(&notes, "a.md", "c.md"), notes[0].1);
        // Another note takes the alias as its name.
        assert_eq!(first(&notes, "b.md", "別名.md"), "[[a\\|別名]] | [[a#a\\|別名]] [[a|字]] ![[a]]");
    }

    #[test]
    fn names_that_wikilinks_cannot_hold() {
        let notes = [("夾/x.md", "[[a]] ![[a#h h|t]] [m](../a.md)"), ("a.md", "")];
        assert_eq!(first(&notes, "a.md", "C# [1].md"), "[a](../C%23%20%5B1%5D.md) ![t](../C%23%20%5B1%5D.md#h%20h) [m](../C%23%20%5B1%5D.md)");
        assert_eq!(first(&[("x.md", "---\nup: '[[a]]'\n---\n"), ("a.md", "")], "a.md", "Bob's.md"), "---\nup: '[[Bob''s]]'\n---\n");
    }

    #[test]
    fn small_things() {
        let ix = Index::of(&texts(&[("Cafe\u{301}/a.md", ""), ("x.md", "[[Café/a]] [[A]] [[a]] [[none]]")]));
        assert!(ix.rename_edits("沒有.md", "b.md").is_empty() && ix.rename_edits("", "b").is_empty() && ix.rename_edits("x.md", "x.md").is_empty());
        assert_eq!(ix.rename_edits("Café", "茶")[0].edits, [Edit { start: 2, end: 9, text: "茶/a".into() }]);
        assert_eq!(ix.rename_edits("Café/a.md", "Café/A.md")[0].edits.len(), 2); // `[[A]]` is right already
        let e = |start, end| Edit { start, end, text: "x".into() };
        assert_eq!(apply_edits("菜單", &[]), "菜單");
        assert_eq!(apply_edits("菜單", &[e(3, 6), e(0, 0)]), "x菜x");
        for bad in [vec![e(1, 3)], vec![e(0, 7)], vec![e(0, 3), e(0, 6)], vec![e(3, 0)]] {
            assert_eq!(apply_edits("菜單", &bad), "菜單");
        }
    }

    #[test]
    fn links_follow_a_heading() {
        let own = "# 菜單\n## 飲料\n[[#飲料]] [[菜單#飲料|x]] `[[#飲料]]` [x](#飲料)";
        let notes = texts(&[
            ("a.md", "---\nup: \"[[菜單#飲料]]\"\n---\n[[菜單# 飲料 |喝]] ![[開店/菜單#飲料#冬]] [m](開店/菜單.md#%E9%A3%B2%E6%96%99) [n](<開店/菜單.md#飲料>) [[菜單#^飲料]] [[別的#飲料]]\n| [[菜單#飲料\\|字]] |"),
            ("開店/菜單.md", own),
            ("別的.md", "[[飲料]]"),
        ]);
        let ix = Index::of(&notes);
        assert_eq!(ix.headings_used("開店/菜單.md", own), ["飲料", "飲料#冬"]);
        let parts = HashMap::from([("飲料".to_string(), "喝 \"的\"".to_string()), ("飲料#冬".into(), "喝的#冬".into())]);
        let plan = ix.relink("開店/菜單.md", &parts);
        assert_eq!((plan.len(), plan[0].path.as_str()), (1, "a.md"));
        assert_eq!(
            apply_edits(&notes[0].1, &plan[0].edits),
            "---\nup: \"[[菜單#喝 \\\"的\\\"]]\"\n---\n[[菜單# 喝 \"的\" |喝]] ![[開店/菜單#喝的#冬]] [m](開店/菜單.md#%E5%96%9D%20%22%E7%9A%84%22) [n](<開店/菜單.md#喝 \"的\">) [[菜單#^飲料]] [[別的#飲料]]\n| [[菜單#喝 \"的\"\\|字]] |"
        );
        // What the note itself says now, not what the file says; `[x](#…)` is a link of the web to the parser.
        let now = format!("一\n{own}");
        let edits = ix.relink_text("開店/菜單.md", &now, &HashMap::from([("飲料".to_string(), "茶".to_string())]));
        assert_eq!(apply_edits(&now, &edits), now.replace("[[#飲料]] [[菜單#飲料|x]]", "[[#茶]] [[菜單#茶|x]]").replace("](#飲料)", "](#茶)"));
        assert!(ix.relink("沒有.md", &parts).is_empty() && ix.relink("開店/菜單.md", &HashMap::new()).is_empty());
    }

    /// Folders made by chance, renamed by chance: every link that led to a file
    /// leads to the same file afterwards, and nothing else in the text changes.
    #[test]
    fn no_link_breaks() {
        let mut seed = 1u64;
        let mut rnd = move |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n
        };
        let dirs = ["", "", "甲/", "甲/乙/", "乙/", "Cafe\u{301} b/", "丙 (1)/甲/"];
        let names = ["菜單.md", "菜單.MD", "豆子.md", "a.md", "A b.md", "v1.2.md", "圖.png", "圖.png.md", "か\u{3099}.md", "Bob's \"x\".md", "100%.md", "%41.md", "x: y.md", "C#.md", "a^b|[c].md", "`q`.md", "m.markdown", "LICENSE", "m%%n.md"];
        let (mut links, mut edits) = (0, 0);
        for round in 0..6000 {
            let mut notes: Vec<(String, String)> = Vec::new();
            for _ in 0..2 + rnd(8) {
                let p = format!("{}{}", dirs[rnd(dirs.len())], names[rnd(names.len())]);
                if !notes.iter().any(|(q, _)| fold(q) == fold(&p)) {
                    notes.push((p, String::new()));
                }
            }
            let paths: Vec<String> = notes.iter().map(|n| n.0.clone()).collect();
            for (own, text) in &mut notes {
                if !is_note(own) {
                    continue;
                }
                if rnd(3) == 0 {
                    *text = format!("---\naliases: [{}, 別名]\nup: \"[[{}]]\"\n---\n", ["菜單", "a", "豆子"][rnd(3)], ["菜單", "a", "別名"][rnd(3)]);
                }
                for _ in 0..rnd(6) {
                    let p = &paths[rnd(paths.len())];
                    let stem = if is_note(p) && rnd(2) == 0 { &p[..p.rfind('.').unwrap()] } else { p.as_str() };
                    let near = relative(parent(own), stem);
                    text.push_str(&match rnd(11) {
                        0 | 1 => format!("[[{}]] ", last(stem)),
                        2 => format!("[[{stem}|字]]\n"),
                        3 => format!("| ![[{}#h\\|字]] |\n", last(stem)),
                        4 => format!("[[/{stem}#^b]] "),
                        5 => format!("[[{near}]] "),
                        6 => format!("[字]({}#h) ", address(&near, false, rnd(2) == 0)),
                        7 => format!("![字](<./{}>) ", address(&near, true, false)),
                        8 => format!("[字]({}) ", address(last(stem), false, false)),
                        9 => "[[別名]] [[沒有]] ".to_string(),
                        _ => format!("[字]({} 't') `[[a]]` ", address(stem, false, false)),
                    });
                }
            }
            // A file or a folder, to a new name or place that is free.
            let from = &paths[rnd(paths.len())];
            let cuts: Vec<usize> = from.match_indices('/').map(|(i, _)| i).chain([from.len()]).collect();
            let old = &from[..cuts[rnd(cuts.len())]];
            let to = if old == from {
                let ext = if is_note(old) { ".md" } else { ".png" };
                match rnd(4) {
                    0 => format!("{}{}", dirs[rnd(dirs.len())], last(old)),
                    1 => format!("{}{}{ext}", dirs[rnd(dirs.len())], ["別名", "菜單", "a", "新 名"][rnd(4)]),
                    2 => old.to_uppercase(),
                    _ => format!("{}{}", dirs[rnd(dirs.len())], names[rnd(names.len())]),
                }
            } else {
                ["新", "新/甲", "丁 (#1)", "乙乙"][rnd(4)].to_string()
            };
            if is_note(old) != is_note(&to) || paths.iter().any(|p| !p.starts_with(old) && (fold(p) == fold(&to) || fold(p).starts_with(&format!("{}/", fold(&to))))) {
                continue;
            }
            let before = Index::of(&notes);
            let out = renamed(&notes, old, &to);
            let after = Index::of(&out);
            let place = |p: &str| out[notes.iter().position(|n| n.0 == p).unwrap()].0.clone();
            for (own, text) in &notes {
                let (a, b) = (before.outgoing(own), after.outgoing(&place(own)));
                let why = || format!("round {round}: {old} -> {to}\n{own}: {text}\n{notes:?}\n{out:?}");
                assert_eq!(a.len(), b.len(), "{}", why());
                for (a, b) in a.iter().zip(&b) {
                    let Some(p) = &a.path else { continue };
                    links += 1;
                    edits += (a.link.target != b.link.target) as usize;
                    // A property has no other way to write such a name.
                    let stuck = a.link.front.is_some() && place(p).contains(['#', '^', '[', '|', '`', '%']);
                    assert!(stuck || b.path == Some(place(p)), "{a:?}\n{b:?}\n{}", why());
                    assert_eq!((&a.link.heading, &a.link.block, a.link.embed), (&b.link.heading, &b.link.block, b.link.embed), "{}", why());
                    assert!(a.link.text.is_none() || a.link.text == b.link.text, "{}", why());
                }
            }
            assert!(before.rename_edits(old, old).is_empty());
        }
        assert!(links > 20_000 && edits > 5_000, "{links} {edits}");
    }
}

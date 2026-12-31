//! Finding words in the notes. Plain substrings: Chinese needs no word list.

use memchr::{memchr2_iter, memmem};
use serde::Serialize;

use super::fold::{extends, fold, unfold};
use super::{mention, File, Index, Mention, Mentions};
use crate::title_of;

/// Characters of a snippet, and how many of them before the first match.
const SNIPPET: usize = 160;
const BEFORE: usize = 40;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    pub mtime_ms: u64,
    /// Where the words are in the title, in characters.
    pub title_ranges: Vec<[usize; 2]>,
    /// The line of the snippet, from 1.
    pub line: usize,
    /// The line with most of the words, or the first one of the note.
    pub snippet: String,
    /// Where the words are in the snippet, in characters.
    pub ranges: Vec<[usize; 2]>,
}

/// A folded word, looked for in text whose ASCII letters may be of any case.
struct Word {
    w: String,
    finder: memmem::Finder<'static>,
    /// The place of its rarest ASCII letter, if it has any.
    letter: Option<usize>,
}

impl Word {
    fn new(w: String) -> Self {
        let rare = |b: u8| "etaoinshrdlcumwfgypbvkjxqz".find(b as char);
        let letter = w.bytes().enumerate().filter_map(|(i, b)| rare(b).map(|r| (r, i))).max().map(|(_, i)| i);
        Word { finder: memmem::Finder::new(w.as_bytes()).into_owned(), letter, w }
    }

    fn find_iter<'a>(&'a self, text: &'a str) -> impl Iterator<Item = (usize, usize)> + 'a {
        let mut at = 0;
        std::iter::from_fn(move || {
            let s = at + self.find(&text.as_bytes()[at..])?;
            at = s + self.w.len();
            Some((s, at))
        })
    }

    fn find(&self, hay: &[u8]) -> Option<usize> {
        let w = self.w.as_bytes();
        let Some(k) = self.letter else { return self.finder.find(hay) };
        let same = |s: &usize| hay.get(*s..*s + w.len()).is_some_and(|h| h.eq_ignore_ascii_case(w));
        memchr2_iter(w[k], w[k].to_ascii_uppercase(), hay.get(k..)?).find(same)
    }

    fn is_in(&self, text: &str) -> bool {
        self.find(text.as_bytes()).is_some()
    }
}

/// Ranges of the words in `text`, sorted, overlapping ones as one.
fn matches(text: &str, words: &[Word]) -> Vec<(usize, usize)> {
    let folded = fold(text);
    let mut all: Vec<(usize, usize)> = words.iter().flat_map(|w| w.find_iter(&folded)).collect();
    all.sort_unstable();
    unfold(text, &mut all);
    let mut out: Vec<(usize, usize)> = Vec::new();
    for r in all {
        match out.last_mut() {
            Some(l) if r.0 < l.1 => l.1 = l.1.max(r.1),
            _ => out.push(r),
        }
    }
    out
}

/// Byte ranges of `text` as character ranges.
fn in_chars(text: &str, ranges: &[(usize, usize)]) -> Vec<[usize; 2]> {
    let (mut at, mut n) = (0, 0);
    let mut count = |to: usize| {
        n += text[at..to].chars().count();
        at = to;
        n
    };
    ranges.iter().map(|r| [count(r.0), count(r.1)]).collect()
}

/// The part of a line around the first of `ranges` (sorted, not overlapping,
/// at least one), and the ranges in it in characters. Only looks as far as the
/// snippet reaches, so a line may be of any length.
pub(super) fn snippet(text: &str, ranges: &[(usize, usize)]) -> (String, Vec<[usize; 2]>) {
    let (first, first_end) = ranges[0];
    let mut back = text[..first].char_indices().rev().take_while(|(_, c)| *c != '\n').map(|(i, _)| i);
    let mut a = back.by_ref().take(BEFORE).last().unwrap_or(first);
    let cut_a = back.next().is_some();
    let whole = |i: usize| !text[i..].chars().next().is_some_and(extends);
    while cut_a && a < first && (!whole(a) || text[..a].ends_with('\u{200d}')) {
        a += text[a..].chars().next().map_or(1, char::len_utf8);
    }
    let rest = text[a..].split('\n').next().map_or(0, str::len).min(text.len() - a);
    let line = &text[a..a + rest];
    let mut b = line.char_indices().nth(SNIPPET).map_or(line.len(), |(i, _)| i);
    let mut cut_b = b < line.len();
    while cut_b && b > first - a && (!whole(a + b) || line[..b].ends_with('\u{200d}')) {
        b -= line[..b].chars().next_back().map_or(1, char::len_utf8);
    }
    let mut end = a + b;
    // No spaces at the ends, but never into the match.
    if !cut_a {
        a += text[a..first].len() - text[a..first].trim_start().len();
    }
    let tail = first_end.clamp(a, end);
    end = tail + text[tail..end].trim_end().len();
    cut_b = cut_b && end > a;
    let lead = if cut_a { "…" } else { "" };
    let inside: Vec<_> = ranges.iter().filter(|r| r.0 < end || r.0 == first).map(|r| (r.0.min(end) - a, r.1.min(end) - a)).collect();
    let shift = cut_a as usize;
    let chars = in_chars(&text[a..end], &inside).into_iter().map(|r| [r[0] + shift, r[1] + shift]).collect();
    (format!("{lead}{}{}", &text[a..end], if cut_b { "…" } else { "" }), chars)
}

/// A letter or digit of a script that puts spaces between words.
fn spaced(c: char) -> bool {
    c.is_alphanumeric() && !matches!(c as u32, 0xE00..=0xEFF | 0x1000..=0x109F | 0x1780..=0x17FF | 0x3040..=0x30FF | 0x3400..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0x20000..=0x3FFFF)
}

impl File {
    fn hay(&self) -> &str {
        self.folded.as_deref().unwrap_or(&self.text)
    }

    /// Where any of `names` stands as plain words.
    fn plain(&self, names: &[Word]) -> Vec<Mention> {
        let hay = self.hay();
        let mut found: Vec<(usize, usize)> = names.iter().flat_map(|w| w.find_iter(hay)).collect();
        if found.is_empty() {
            return Vec::new();
        }
        // `art` is not in `start`; Chinese has no such edges.
        let edge = |i: usize| hay[..i].chars().next_back().is_some_and(spaced) && hay[i..].chars().next().is_some_and(spaced);
        found.retain(|r| !edge(r.0) && !edge(r.1));
        found.sort_unstable_by_key(|r| (r.0, std::cmp::Reverse(r.1)));
        if self.folded.is_some() {
            unfold(&self.text, &mut found);
        }
        let taken = &self.note.taken;
        let (mut out, mut t, mut end) = (Vec::new(), 0, self.note.body);
        let (mut line, mut at) = (1, 0);
        for (a, b) in found {
            while t < taken.len() && taken[t].0 < b {
                end = end.max(taken[t].1);
                t += 1;
            }
            if a < end {
                continue;
            }
            end = b;
            line += self.text.as_bytes()[at..a].iter().filter(|b| **b == b'\n').count();
            at = a;
            out.push(mention(&self.text, line, a, b));
        }
        out
    }
}

impl Index {
    /// Notes where the name or an alias of the note at `path` stands as plain
    /// words, without a link; by path, `limit` notes at most. Names of a single
    /// character are not looked for.
    pub fn unlinked(&self, path: &str, limit: usize) -> Vec<Mentions> {
        let Some((me, f)) = self.file(path) else { return Vec::new() };
        let names = std::iter::once(title_of(self.path(me))).chain(f.aliases(self.path(me)));
        let mut names: Vec<String> = names.map(|n| fold(n.trim())).filter(|n| n.chars().nth(1).is_some()).collect();
        names.sort();
        names.dedup();
        let names: Vec<Word> = names.into_iter().map(Word::new).collect();
        self.mentions(self.notes().filter(|&i| i != me).map(|i| (i, self.files[i].plain(&names))), limit)
    }

    /// The notes with every word of `query` in the title, an alias, a tag or the
    /// text. First the ones named so, then the ones with all words in the title
    /// or an alias, then the rest; the last changed first in each.
    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        let words: Vec<Word> = fold(query).split_whitespace().map(|w| Word::new(w.to_string())).collect();
        if words.is_empty() || limit == 0 {
            return Vec::new();
        }
        let whole = words.iter().map(|w| w.w.as_str()).collect::<Vec<_>>().join(" ");
        let mut hits: Vec<(u8, std::cmp::Reverse<u64>, usize)> = Vec::new();
        for i in self.notes() {
            let (f, title) = (&self.files[i], self.names.files[i].title_key());
            let aliases: Vec<String> = f.aliases(self.path(i)).map(fold).collect();
            let named = |w: &Word| w.is_in(title) || aliases.iter().any(|a| w.is_in(a));
            let tagged = |w: &Word| f.note.tags.iter().any(|t| w.is_in(&fold(&format!("#{t}"))));
            let rank = if title == whole || aliases.contains(&whole) {
                0
            } else if words.iter().all(named) {
                1
            } else if words.iter().all(|w| w.is_in(f.hay()) || named(w) || tagged(w)) {
                2
            } else {
                continue;
            };
            hits.push((rank, std::cmp::Reverse(f.mtime_ms), i));
        }
        hits.sort_unstable();
        hits.into_iter().take(limit).map(|(_, _, i)| self.hit(i, &words)).collect()
    }

    fn hit(&self, i: usize, words: &[Word]) -> SearchHit {
        let (f, path) = (&self.files[i], self.path(i));
        let title = title_of(path);
        // The line with most of the words; one of the front matter only when
        // no other has any.
        let mut best = (0, 0, 0); // words, start, line
        let (mut at, mut start) = (0, 0);
        let mut lines = f.text.split('\n').map(|l| {
            let s = start;
            start += l.len() + 1;
            (s, l)
        });
        for (n, l) in f.hay().split('\n').enumerate() {
            let Some((s, own)) = lines.next() else { break };
            if s >= f.note.body && at == 0 && !own.trim().is_empty() {
                at = n + 1;
                if best.0 == 0 {
                    best = (0, s, n);
                }
            }
            let count = words.iter().filter(|w| w.is_in(l)).count() * 2;
            let count = if count > 0 && s >= f.note.body { count + 1 } else { count.min(1) };
            if count > best.0 {
                best = (count, s, n);
            }
            if count == words.len() * 2 + 1 {
                break;
            }
        }
        let (_, s, n) = best;
        let end = f.text[s..].find('\n').map_or(f.text.len(), |e| s + e);
        let mut found = matches(&f.text[s..end], words);
        found.iter_mut().for_each(|r| *r = (r.0 + s, r.1 + s));
        let none = found.is_empty();
        if none {
            found.push((s, s));
        }
        let (snippet, ranges) = snippet(&f.text, &found);
        SearchHit {
            path: path.to_string(),
            title: title.to_string(),
            mtime_ms: f.mtime_ms,
            title_ranges: in_chars(title, &matches(title, words)),
            line: n + 1,
            snippet,
            ranges: if none { Vec::new() } else { ranges },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marked(text: &str, words: &[&str]) -> Vec<String> {
        let words: Vec<Word> = words.iter().map(|w| Word::new(fold(w))).collect();
        matches(text, &words).into_iter().map(|(a, b)| text[a..b].to_string()).collect()
    }

    #[test]
    fn words_in_any_case_and_script() {
        assert_eq!(marked("Prism, PRISM and prisms", &["prism"]), ["Prism", "PRISM", "prism"]);
        assert_eq!(marked("筆記：讀書筆記", &["筆記"]), ["筆記", "筆記"]);
        assert_eq!(marked("nothing here", &["zebra"]), Vec::<String>::new());
    }

    #[test]
    fn words_over_each_other_are_marked_once() {
        assert_eq!(marked("notebook", &["note", "tebo"]), ["notebo"]);
        assert_eq!(marked("aaaa", &["aa"]), ["aa", "aa"]);
        assert_eq!(marked("a b", &["b", "a"]), ["a", "b"]);
    }

    /// The page counts characters, Rust bytes.
    #[test]
    fn places_are_counted_in_characters() {
        let text = "讀 book 書";
        let r = matches(text, &[Word::new("book".into()), Word::new("書".into())]);
        assert_eq!(in_chars(text, &r), [[2, 6], [7, 8]]);
    }

    #[test]
    fn scripts_with_spaces_between_words() {
        assert!("aé9ж".chars().all(spaced));
        assert!(!"書かกက한 -".chars().any(spaced));
    }
}

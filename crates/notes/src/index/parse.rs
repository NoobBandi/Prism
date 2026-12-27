//! Reading one note, with the syntax Obsidian uses. Tolerant: anything that is
//! not understood is plain text, never an error.

use std::collections::HashSet;

use serde::Serialize;

use super::fold::fold;

/// What one note says. All offsets are bytes of its text, lines count from 1.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Note {
    /// `title` of the front matter.
    pub title: Option<String>,
    pub aliases: Vec<String>,
    /// Without the `#`, each once, as first written.
    pub tags: Vec<String>,
    pub headings: Vec<Heading>,
    /// In the order of the text.
    pub links: Vec<Link>,
    /// Where the text after the front matter starts.
    pub body: usize,
    /// The properties of the front matter by name, as written, and what each holds.
    #[serde(skip)]
    pub(super) props: Vec<(String, Holds)>,
    /// Links, tags, code, comments and web addresses: where a name is not a
    /// plain mention. Sorted.
    #[serde(skip)]
    pub(super) taken: Vec<(usize, usize)>,
}

/// What a property holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Holds {
    Text,
    List,
    Check,
    Date,
    Nothing,
}

impl Holds {
    fn of(value: &str) -> Self {
        let day = |b: &[u8]| b.len() >= 10 && b[..10].iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() });
        match value.trim() {
            "" => Holds::Nothing,
            v if v.starts_with('[') => Holds::List,
            v if v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false") => Holds::Check,
            v if day(v.as_bytes()) && matches!(v.as_bytes().get(10), None | Some(b'T' | b' ')) => Holds::Date,
            _ => Holds::Text,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub line: usize,
    pub start: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkKind {
    /// `[[note]]`
    Wiki,
    /// `[text](note.md)`
    Markdown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Link {
    pub kind: LinkKind,
    /// `![[…]]` or `![…](…)`.
    pub embed: bool,
    /// The whole link, its `!` and brackets included.
    pub start: usize,
    pub end: usize,
    /// The target as it stands in the text, without heading or shown text.
    pub target_start: usize,
    pub target_end: usize,
    /// The target it means (`%20` and escapes undone). Empty: this same note.
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    /// The words shown instead of the target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub line: usize,
    /// Where the heading or block stands in the text, without its `#`.
    #[serde(skip)]
    pub(super) part: (usize, usize),
    /// In the front matter; with the quote mark around the value, if any.
    #[serde(skip)]
    pub(super) front: Option<Option<u8>>,
}

pub fn parse(text: &str) -> Note {
    let mut p = Parser { t: text, b: text.as_bytes(), note: Note::default(), tags: HashSet::new(), no_html_end: false };
    p.blocks();
    let mut note = p.note;
    note.links.sort_by_key(|l| l.start);
    note.taken.extend(note.links.iter().map(|l| (l.start, l.end)));
    note.taken.sort_unstable();
    let lines = |from: usize, to: usize| text.as_bytes()[from..to].iter().filter(|b| **b == b'\n').count();
    let (mut at, mut line) = (0, 1);
    for l in &mut note.links {
        line += lines(at, l.start);
        (at, l.line) = (l.start, line);
    }
    (at, line) = (0, 1);
    for h in &mut note.headings {
        line += lines(at, h.start);
        (at, h.line) = (h.start, line);
    }
    note
}

/// The longest link address looked at; keeps broken text from costing time.
const MAX_ADDRESS: usize = 4096;

struct Parser<'a> {
    t: &'a str,
    b: &'a [u8],
    note: Note,
    tags: HashSet<String>,
    /// No `-->` ahead.
    no_html_end: bool,
}

/// What a line starts with, before its own words.
struct Lead {
    /// Block quote marks.
    quotes: usize,
    list: bool,
    /// Where the words start.
    at: usize,
}

struct Fence {
    mark: u8,
    len: usize,
    quotes: usize,
    start: usize,
}

struct Para {
    start: usize,
    quotes: usize,
    /// Plain words, not a list item or a table row.
    plain: bool,
}

impl Parser<'_> {
    fn eol(&self, at: usize) -> usize {
        self.t[at..].find('\n').map_or(self.b.len(), |i| at + i)
    }

    /// Splits the text into paragraphs, headings and code, and reads the words
    /// of each: an unclosed backtick must not reach into the next paragraph.
    fn blocks(&mut self) {
        let mut pos = if self.t.starts_with('\u{feff}') { 3 } else { 0 };
        if let Some((a, b, body)) = self.front_matter(pos) {
            self.properties(a, b);
            self.front_links(a, b);
            pos = body;
        }
        self.note.body = pos;
        let mut fence: Option<Fence> = None;
        let mut para: Option<Para> = None;
        let mut whole = true; // `pos` is the start of a line
        while pos < self.b.len() {
            let end = self.eol(pos);
            let next = (end + 1).min(self.b.len());
            if let Some(f) = &fence {
                let (quotes, at) = self.quotes(pos, end, f.quotes);
                let inside = quotes == f.quotes;
                let run = self.run(at, f.mark);
                let closes = inside && run >= f.len && self.t[at + run..end].trim().is_empty();
                if inside && !closes {
                    pos = next;
                    continue;
                }
                let stop = if closes { end } else { pos };
                self.note.taken.push((f.start, stop));
                fence = None;
                if closes {
                    pos = next;
                    continue;
                }
            }
            let lead = self.lead(pos, end);
            let words = self.t[lead.at..end].trim_end();
            let opens = if whole { self.fence(&lead, end) } else { None };
            let level = if whole && lead.quotes == 0 && !lead.list && lead.at - pos <= 3 { heading_level(words) } else { 0 };
            let row = words.starts_with('|');
            // A line of === or --- under a paragraph makes it a heading.
            if let Some(p) = para.as_ref().filter(|p| whole && p.plain && p.quotes == 0 && lead.quotes == 0) {
                let line = self.t[pos..end].trim();
                if line.len() > 1 && (line.bytes().all(|b| b == b'=') || line.bytes().all(|b| b == b'-')) {
                    let start = p.start;
                    para = None;
                    let text = self.t[start..pos].split_whitespace().collect::<Vec<_>>().join(" ");
                    let resume = self.words(start, pos);
                    if resume > pos {
                        (pos, whole) = (resume, false);
                    } else {
                        self.note.headings.push(Heading { level: if line.starts_with('=') { 1 } else { 2 }, text, line: 0, start });
                        pos = next;
                    }
                    continue;
                }
            }
            let ends = words.is_empty() || opens.is_some() || level > 0 || lead.list || row || para.as_ref().is_some_and(|p| p.quotes != lead.quotes);
            if ends {
                if let Some(p) = para.take() {
                    let resume = self.words(p.start, pos);
                    if resume > pos {
                        // A comment went on past the paragraph: start again after it.
                        (pos, whole) = (resume, false);
                        continue;
                    }
                }
            }
            if let Some(f) = opens {
                fence = Some(f);
            } else if level > 0 {
                let text = words[level..].trim();
                let bare = text.trim_end_matches('#');
                let text = if bare.is_empty() || bare.ends_with([' ', '\t']) { bare.trim_end() } else { text };
                self.note.headings.push(Heading { level: level as u8, text: text.to_string(), line: 0, start: pos });
                let resume = self.words(pos, end);
                if resume > end {
                    (pos, whole) = (resume, false);
                    continue;
                }
            } else if !words.is_empty() && para.is_none() {
                para = Some(Para { start: pos, quotes: lead.quotes, plain: !lead.list && !row });
            }
            (pos, whole) = (next, true);
            if pos >= self.b.len() {
                if let Some(p) = para.take() {
                    self.words(p.start, self.b.len());
                }
            }
        }
        if let Some(f) = fence {
            self.note.taken.push((f.start, self.b.len()));
        }
    }

    /// Up to `max` block quote marks from `at`, and what follows them.
    fn quotes(&self, mut at: usize, end: usize, max: usize) -> (usize, usize) {
        let mut n = 0;
        loop {
            while at < end && matches!(self.b[at], b' ' | b'\t') {
                at += 1;
            }
            if n < max && at < end && self.b[at] == b'>' {
                n += 1;
                at += 1;
            } else {
                return (n, at);
            }
        }
    }

    fn lead(&self, pos: usize, end: usize) -> Lead {
        let mut lead = Lead { quotes: 0, list: false, at: pos };
        loop {
            let (n, at) = self.quotes(lead.at, end, usize::MAX);
            lead.quotes += n;
            lead.at = at;
            let rest = &self.b[at..end];
            let digits = rest.iter().take(9).take_while(|b| b.is_ascii_digit()).count();
            let mark = match rest.get(digits) {
                Some(b'-' | b'*' | b'+') if digits == 0 => 1,
                Some(b'.' | b')') if digits > 0 => digits + 1,
                _ => return lead,
            };
            if !matches!(rest.get(mark), None | Some(b' ' | b'\t' | b'\r')) {
                return lead;
            }
            lead.list = true;
            lead.at = at + mark;
        }
    }

    /// How many `mark`s stand at `at`.
    fn run(&self, at: usize, mark: u8) -> usize {
        self.b[at..].iter().take_while(|b| **b == mark).count()
    }

    fn fence(&self, lead: &Lead, end: usize) -> Option<Fence> {
        let mark = *self.b[..end].get(lead.at).filter(|b| matches!(b, b'`' | b'~'))?;
        let len = self.run(lead.at, mark);
        if len < 3 || (mark == b'`' && self.b[lead.at + len..end].contains(&b'`')) {
            return None;
        }
        Some(Fence { mark, len, quotes: lead.quotes, start: lead.at })
    }

    /// Reads the words in `from..end`: links, tags, code, comments. Returns
    /// where it stopped, which is past `end` when a comment ends later.
    fn words(&mut self, from: usize, end: usize) -> usize {
        let mut open: Vec<(usize, bool)> = Vec::new(); // `[`, and whether `!` is before it
        let mut unclosed: Vec<usize> = Vec::new(); // lengths of backtick runs with no end
        let mut i = from;
        while i < end {
            let next = self.b.get(i + 1).copied().filter(|_| i + 1 < end);
            match self.b[i] {
                b'\\' if next.is_some_and(|b| b.is_ascii_punctuation()) => i += 2,
                b'`' => {
                    let n = self.run(i, b'`').min(end - i);
                    match if unclosed.contains(&n) { None } else { self.code_end(i + n, end, n) } {
                        Some(e) => {
                            self.note.taken.push((i, e));
                            i = e;
                        }
                        None => {
                            unclosed.push(n);
                            i += n;
                        }
                    }
                }
                b'%' if next == Some(b'%') => match self.t[i + 2..].find("%%") {
                    Some(e) => {
                        self.note.taken.push((i, i + e + 4));
                        i += e + 4;
                    }
                    None => i += 2,
                },
                b'<' if !self.no_html_end && self.b[i..].starts_with(b"<!--") => match self.t[i + 4..].find("-->") {
                    Some(e) => {
                        self.note.taken.push((i, i + e + 7));
                        i += e + 7;
                    }
                    None => {
                        self.no_html_end = true;
                        i += 4;
                    }
                },
                b'!' if next == Some(b'[') => {
                    if let Some(l) = self.wiki(i + 1, true, None) {
                        i = l.end;
                        self.note.links.push(l);
                    } else {
                        open.push((i, true));
                        i += 2;
                    }
                }
                b'[' => {
                    if let Some(l) = self.wiki(i, false, None) {
                        i = l.end;
                        self.note.links.push(l);
                    } else {
                        open.push((i, false));
                        i += 1;
                    }
                }
                b']' => match open.pop() {
                    Some((start, embed)) if next == Some(b'(') => i = self.markdown(start, embed, i, end).unwrap_or(i + 1),
                    _ => i += 1,
                },
                b':' if self.b[i..end].starts_with(b"://") && i > from && self.b[i - 1].is_ascii_alphanumeric() => {
                    let stop = |c: char| c.is_whitespace() || matches!(c, '<' | '>' | '[' | ']' | '(' | ')' | '"' | '`' | '|') || punctuation(c);
                    let e = self.t[i + 3..end].find(stop).map_or(end, |n| i + 3 + n);
                    self.note.taken.push((i, e));
                    i = e;
                }
                b'#' if before_tag(self.t[from..i].chars().next_back().unwrap_or(' ')) => {
                    let e = self.t[i + 1..end].find(|c| !tag_char(c)).map_or(end, |n| i + 1 + n);
                    if self.tag(i + 1, e) {
                        self.note.taken.push((i, e));
                    }
                    i = e;
                }
                _ => i += 1,
            }
        }
        i
    }

    /// The end of a code span whose `n` backticks are over at `at`.
    fn code_end(&self, mut at: usize, end: usize, n: usize) -> Option<usize> {
        while at < end {
            at += self.b[at..end].iter().position(|b| *b == b'`')?;
            let run = self.run(at, b'`').min(end - at);
            at += run;
            if run == n {
                return Some(at);
            }
        }
        None
    }

    fn tag(&mut self, from: usize, to: usize) -> bool {
        let Some(tag) = valid_tag(&self.t[from..to]) else { return false };
        self.add_tag(tag.to_string());
        true
    }

    fn add_tag(&mut self, tag: String) {
        if self.tags.insert(fold(&tag)) {
            self.note.tags.push(tag);
        }
    }

    /// The link whose `[[` is at `open`.
    fn wiki(&self, open: usize, embed: bool, front: Option<Option<u8>>) -> Option<Link> {
        if !self.b[open..].starts_with(b"[[") {
            return None;
        }
        let from = open + 2;
        let (mut i, mut hash, mut pipe) = (from, None, None);
        loop {
            let two = self.b.get(i + 1) == Some(self.b.get(i)?);
            match self.b[i] {
                b'\n' => return None,
                b']' if two => break,
                b'[' if two => return None,
                b'[' | b']' if pipe.is_none() => return None,
                b'#' if pipe.is_none() && hash.is_none() => hash = Some(i),
                b'|' if pipe.is_none() => pipe = Some(i),
                _ => {}
            }
            i += 1;
        }
        // Inside a table the bar is written `\|`.
        let left = pipe.map_or(i, |p| if p > from && self.b[p - 1] == b'\\' { p - 1 } else { p });
        let left = left.max(hash.unwrap_or(from));
        let (a, b) = trimmed(self.t, from, hash.unwrap_or(left));
        let part = hash.map_or((left, left), |h| trimmed(self.t, (h + 1).min(left), left));
        let sub = &self.t[part.0..part.1];
        if a == b && sub.is_empty() {
            return None;
        }
        let clean = |s: &str| match front {
            Some(Some(b'\'')) => s.replace("''", "'"),
            Some(Some(b'"')) => unescape(s),
            _ => s.to_string(),
        };
        let (heading, block) = place(clean(sub));
        Some(Link {
            kind: LinkKind::Wiki,
            embed,
            start: open - embed as usize,
            end: i + 2,
            target_start: a,
            target_end: b,
            target: clean(&self.t[a..b]),
            heading,
            block,
            part,
            text: pipe.map(|p| clean(self.t[p + 1..i].trim())).filter(|s| !s.is_empty()),
            line: 0,
            front,
        })
    }

    /// The link whose words are over at `close`, followed by `(`. Returns where
    /// to go on, `None` when it is no link.
    fn markdown(&mut self, start: usize, embed: bool, close: usize, end: usize) -> Option<usize> {
        let limit = end.min(close + MAX_ADDRESS);
        let blank = |mut i: usize| {
            while i < limit && self.b[i].is_ascii_whitespace() {
                i += 1;
            }
            i
        };
        let mut i = blank(close + 2);
        let (a, b);
        if self.b[..limit].get(i) == Some(&b'<') {
            a = i + 1;
            i = a;
            loop {
                match self.b[..limit].get(i)? {
                    b'>' => break,
                    b'<' | b'\n' => return None,
                    b'\\' => i += 2,
                    _ => i += 1,
                }
            }
            b = i;
            i += 1;
        } else {
            a = i;
            let mut depth = 0;
            loop {
                match self.b[..limit].get(i)? {
                    b')' if depth == 0 => break,
                    b')' => depth -= 1,
                    b'(' => depth += 1,
                    b'\\' if self.b.get(i + 1).is_some_and(|b| b.is_ascii_punctuation()) => i += 1,
                    c if c.is_ascii_whitespace() => break,
                    _ => {}
                }
                i += 1;
            }
            b = i;
        }
        i = blank(i);
        if let Some(q @ (b'"' | b'\'' | b'(')) = self.b[..limit].get(i) {
            let q = if *q == b'(' { b')' } else { *q };
            i += 1;
            while *self.b[..limit].get(i)? != q {
                i += if self.b[i] == b'\\' { 2 } else { 1 };
            }
            i = blank(i + 1);
        }
        if self.b[..limit].get(i) != Some(&b')') {
            return None;
        }
        let raw = &self.t[a..b];
        if raw.is_empty() || raw.starts_with("//") || has_scheme(raw) {
            self.note.taken.push((start, i + 1));
            return Some(i + 1);
        }
        let hash = raw.find('#');
        let (heading, block) = place(hash.map_or(String::new(), |h| decode(&raw[h + 1..])));
        let label = self.t[start + 1 + embed as usize..close].trim();
        self.note.links.push(Link {
            kind: LinkKind::Markdown,
            embed,
            start,
            end: i + 1,
            target_start: a,
            target_end: a + hash.unwrap_or(raw.len()),
            target: decode(&raw[..hash.unwrap_or(raw.len())]),
            heading,
            block,
            part: (hash.map_or(b, |h| a + h + 1), b),
            text: Some(label.to_string()).filter(|s| !s.is_empty()),
            line: 0,
            front: None,
        });
        Some(i + 1)
    }

    /// The lines between two `---` at the very top: their range, and where the
    /// text after them starts.
    fn front_matter(&self, from: usize) -> Option<(usize, usize, usize)> {
        let first = self.eol(from);
        if self.t[from..first].trim_end() != "---" || first == self.b.len() {
            return None;
        }
        let mut pos = first + 1;
        loop {
            let end = self.eol(pos);
            if self.t[pos..end].trim_end() == "---" {
                return Some((first + 1, pos, (end + 1).min(self.b.len())));
            }
            if end == self.b.len() {
                return None;
            }
            pos = end + 1;
        }
    }

    fn properties(&mut self, a: usize, b: usize) {
        let t = self.t;
        let mut key = String::new();
        let mut flow: Option<String> = None; // an open `[a, b` list
        for line in t[a..b].lines().map(str::trim_end) {
            let item = line.trim_start();
            let named = if line.starts_with([' ', '\t', '-', '#', ']']) { None } else { split_key(line) };
            if let Some(mut f) = flow.take() {
                if named.is_none() {
                    f.push(' ');
                    f.push_str(item);
                    match flow_items(&f) {
                        (items, true) => items.into_iter().for_each(|v| self.property(&key, v, false)),
                        _ => flow = Some(f),
                    }
                    continue;
                }
                flow_items(&f).0.into_iter().for_each(|v| self.property(&key, v, false));
            }
            if let Some((k, v)) = named {
                let name = k.trim_matches(['"', '\'']);
                self.note.props.push((name.to_string(), Holds::of(v)));
                key = name.to_lowercase();
                if v.starts_with('[') {
                    match flow_items(v) {
                        (items, true) => items.into_iter().for_each(|v| self.property(&key, v, false)),
                        _ => flow = Some(v.to_string()),
                    }
                } else {
                    let quoted = v.starts_with(['"', '\'']);
                    self.property(&key, scalar(v, false), !quoted);
                }
            } else if let Some(v) = item.strip_prefix("- ") {
                if let Some((_, holds @ Holds::Nothing)) = self.note.props.last_mut() {
                    *holds = Holds::List;
                }
                self.property(&key, scalar(v, key.starts_with("tag")), false);
            }
        }
        if let Some(f) = flow {
            flow_items(&f).0.into_iter().for_each(|v| self.property(&key, v, false));
        }
    }

    /// `many`: a bare value that may hold several, `a, b`.
    fn property(&mut self, key: &str, value: String, many: bool) {
        match key {
            "title" if self.note.title.is_none() && !value.is_empty() => self.note.title = Some(value),
            "aliases" | "alias" => {
                for v in value.split(|c| many && c == ',').map(str::trim) {
                    if !v.is_empty() && !self.note.aliases.iter().any(|a| a == v) {
                        self.note.aliases.push(v.to_string());
                    }
                }
            }
            "tags" | "tag" => {
                for v in value.split(|c: char| many && (c == ',' || c.is_whitespace())) {
                    if let Some(tag) = valid_tag(v.trim().trim_start_matches('#')) {
                        self.add_tag(tag.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    /// Wikilinks in the front matter, as in `up: "[[note]]"`.
    fn front_links(&mut self, a: usize, b: usize) {
        let mut quote: Option<u8> = None;
        let mut i = a;
        while i < b {
            let c = self.b[i];
            let starts = i == a || matches!(self.b[i - 1], b' ' | b'\t' | b'\n' | b'[' | b',');
            match (quote, c) {
                (_, b'\n') => quote = None,
                (Some(b'"'), b'\\') => i += 1,
                (Some(b'\''), b'\'') if self.b[i + 1] == b'\'' => i += 1,
                (Some(q), _) if q == c => quote = None,
                (None, b'"' | b'\'') if starts => quote = Some(c),
                (None, b'#') if starts => {
                    i = self.eol(i);
                    continue;
                }
                (_, b'[') => {
                    let embed = i > a && self.b[i - 1] == b'!';
                    if let Some(l) = self.wiki(i, embed, Some(quote)) {
                        i = l.end;
                        self.note.links.push(l);
                        continue;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }
}

fn trimmed(t: &str, a: usize, b: usize) -> (usize, usize) {
    let s = &t[a..b];
    let a = a + s.len() - s.trim_start().len();
    (a, a + s.trim().len())
}

/// `# ` to `###### `: how many, else 0.
fn heading_level(words: &str) -> usize {
    let n = words.bytes().take_while(|b| *b == b'#').count();
    if (1..=6).contains(&n) && matches!(words.as_bytes().get(n), None | Some(b' ' | b'\t')) { n } else { 0 }
}

/// What follows the `#` of a link: a heading or a `^block`.
fn place(s: String) -> (Option<String>, Option<String>) {
    match s.strip_prefix('^') {
        Some(b) => (None, Some(b.to_string())),
        None => (Some(s).filter(|s| !s.is_empty()), None),
    }
}

/// `https:`, `mailto:` and the like.
fn has_scheme(s: &str) -> bool {
    let n = s.bytes().take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')).count();
    n > 1 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes().get(n) == Some(&b':')
}

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match it.peek() {
            Some(n) if c == '\\' && n.is_ascii_punctuation() => out.extend(it.next()),
            _ => out.push(c),
        }
    }
    out
}

/// A link address as the path it means.
fn decode(raw: &str) -> String {
    let s = unescape(raw);
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |n: usize| b.get(i + n).and_then(|c| (*c as char).to_digit(16));
        match (b[i], hex(1), hex(2)) {
            (b'%', Some(h), Some(l)) => {
                out.push((h * 16 + l) as u8);
                i += 3;
            }
            (c, ..) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or(s)
}

/// Punctuation outside ASCII, which ends a tag or an address in running
/// Chinese or Japanese text.
fn punctuation(c: char) -> bool {
    matches!(c as u32, 0xA0..=0xA9 | 0xAB..=0xB4 | 0xB6..=0xB9 | 0xBB..=0xBF | 0xD7 | 0xF7 | 0x2000..=0x200C | 0x200E..=0x206F | 0x2E00..=0x2E7F
        | 0x3000..=0x3003 | 0x3008..=0x3011 | 0x3014..=0x301F | 0x3030 | 0xFE10..=0xFE1F | 0xFE30..=0xFE6F | 0xFF00..=0xFF0F | 0xFF1A..=0xFF20 | 0xFF3B..=0xFF40 | 0xFF5B..=0xFF65)
}

fn tag_char(c: char) -> bool {
    if c.is_ascii() { c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '/') } else { !punctuation(c) && !c.is_whitespace() && !c.is_control() }
}

/// May stand right before the `#` of a tag.
fn before_tag(c: char) -> bool {
    c.is_whitespace() || matches!(c, '(' | '|' | '*') || (!c.is_ascii() && punctuation(c))
}

fn valid_tag(s: &str) -> Option<&str> {
    let s = s.trim_end_matches('/');
    (!s.starts_with('/') && s.chars().all(tag_char) && s.chars().any(|c| !c.is_ascii_digit() && c != '/')).then_some(s)
}

/// `key: value`
fn split_key(line: &str) -> Option<(&str, &str)> {
    let (k, v) = line.split_once(':')?;
    (v.is_empty() || v.starts_with([' ', '\t'])).then(|| (k.trim(), v.trim()))
}

/// One YAML value as text; nothing for `null` and for text blocks. `hash`: a
/// value may start with `#`.
fn scalar(v: &str, hash: bool) -> String {
    let v = v.trim();
    match v.as_bytes().first() {
        Some(q @ (b'"' | b'\'')) => {
            let end = quoted_end(v, *q);
            let inner = &v[1..end];
            if *q == b'"' { unescape(inner) } else { inner.replace("''", "'") }
        }
        None | Some(b'|' | b'>') => String::new(),
        Some(b'#') if !hash => String::new(),
        _ => {
            let v = v.split_once(" #").map_or(v, |(v, _)| v).trim_end();
            if matches!(v, "null" | "~") { String::new() } else { v.to_string() }
        }
    }
}

/// Where the quote that starts `v` ends (its closing mark, or the end).
fn quoted_end(v: &str, q: u8) -> usize {
    let b = v.as_bytes();
    let mut i = 1;
    while i < b.len() {
        if q == b'"' && b[i] == b'\\' {
            i += 1;
        } else if b[i] == q {
            if q == b'"' || b.get(i + 1) != Some(&q) {
                return i;
            }
            i += 1;
        }
        i += 1;
    }
    b.len()
}

/// The values of `[a, "b, c"]`, and whether the list was closed.
fn flow_items(v: &str) -> (Vec<String>, bool) {
    let b = v.as_bytes();
    let (mut items, mut from, mut i) = (Vec::new(), 1, 1);
    let add = |items: &mut Vec<String>, s: &str| items.extend(Some(scalar(s, true)).filter(|s| !s.is_empty()));
    while i < b.len() {
        match b[i] {
            b',' => {
                add(&mut items, &v[from..i]);
                from = i + 1;
            }
            b']' => {
                add(&mut items, &v[from..i]);
                return (items, true);
            }
            q @ (b'"' | b'\'') if v[from..i].trim().is_empty() => i += quoted_end(&v[i..], q),
            _ => {}
        }
        i += 1;
    }
    add(&mut items, v.get(from..).unwrap_or(""));
    (items, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn targets(t: &str) -> Vec<String> {
        parse(t).links.into_iter().map(|l| l.target).collect()
    }

    fn tags(t: &str) -> Vec<String> {
        parse(t).tags
    }

    #[test]
    fn front_matter_in_both_forms() {
        let n = parse("---\ntitle: \"菜單: 冬季\"\ntags:\n  - 開店\n  - '#菜單/冬'\n  - 2026\naliases: [菜單, \"a, b\", 'it''s']\nstatus: 進行中 # 還沒\n---\n內文");
        assert_eq!(n.title.as_deref(), Some("菜單: 冬季"));
        assert_eq!(n.tags, ["開店", "菜單/冬"]);
        assert_eq!(n.aliases, ["菜單", "a, b", "it's"]);
        let n = parse("\u{feff}---\r\ntags: 咖啡, 豆子 #x\r\nalias: 一, 二\r\n---\r\n#內文\r\n");
        assert_eq!((n.tags.len(), n.aliases.len()), (3, 2));
        assert_eq!(parse("---\naliases: [\n  a,\n  b\n]\ntags: [x\ntitle: y\n---\n").aliases, ["a", "b"]);
        assert_eq!(parse("---\naliases:\n- a\n- b # c\n---\n").aliases, ["a", "b"]);
    }

    #[test]
    fn what_is_not_front_matter() {
        for t in ["---\ntitle: x\n", "\n---\ntitle: x\n---\n", "a\n---\ntitle: x\n---\n", "----\ntitle: x\n---\n", "---"] {
            let n = parse(t);
            assert_eq!((n.title, n.body), (None, 0), "{t:?}");
        }
        for t in ["---\ntitle: |\n  a\n---\n", "---\ntitle: ~\n---\n", "---\n: : [\n\"\n---\n"] {
            assert_eq!(parse(t).title, None, "{t:?}");
        }
    }

    #[test]
    fn links_in_the_front_matter() {
        let t = "---\nup: \"[[開店計畫/菜單|x]]\"\nsee: ['[[Bob''s]]', \"[[b]]\"]\n# [[no]]\n---\n[[c]]";
        assert_eq!(targets(t), ["開店計畫/菜單", "Bob's", "b", "c"]);
        assert_eq!(parse(t).links[3].line, 6);
    }

    #[test]
    fn wikilinks_in_all_their_forms() {
        let t = "看 [[菜單]]、[[ 菜單 # 冬季 | 顯示 ]]\n![[手沖#^a1]] [[#本篇]] [[a#b#c]]";
        let n = parse(t);
        let l = &n.links;
        assert_eq!(l.iter().map(|l| l.target.as_str()).collect::<Vec<_>>(), ["菜單", "菜單", "手沖", "", "a"]);
        assert_eq!((l[1].heading.as_deref(), l[1].text.as_deref()), (Some("冬季"), Some("顯示")));
        assert_eq!((l[2].block.as_deref(), l[2].embed, l[2].line), (Some("a1"), true, 2));
        assert_eq!(l[4].heading.as_deref(), Some("b#c"));
        assert_eq!(&t[l[2].start..l[2].end], "![[手沖#^a1]]");
        assert_eq!(&t[l[1].target_start..l[1].target_end], "菜單");
    }

    #[test]
    fn the_escaped_bar_in_tables() {
        let t = "| a | b |\n| --- | --- |\n| [[配方豆\\|豆]] | [[x\\|y]] |\n";
        let n = parse(t);
        assert_eq!((n.links[0].target.as_str(), n.links[0].text.as_deref()), ("配方豆", Some("豆")));
        assert_eq!(&t[n.links[1].target_start..n.links[1].target_end], "x");
    }

    #[test]
    fn what_is_no_wikilink() {
        for t in ["[[]]", "[[|x]]", "[[a\nb]]", "[[a]", "[a]]", "\\[[a]]", "[[a]b]]"] {
            assert_eq!(targets(t), [""; 0], "{t:?}");
        }
        assert_eq!(targets("[[[a]]] [[b [[c]]"), ["a", "c"]);
    }

    #[test]
    fn markdown_links() {
        let t = "[菜單](../開店/a%20b.md#%E5%86%AC \"題\") ![圖](<圖 片.png>) [x](https://a.b/c.md) [y](mailto:a@b) [z](#h) [![i](i.png)](n(1).md) [w](a b.md)";
        let n = parse(t);
        assert_eq!(n.links.iter().map(|l| l.target.as_str()).collect::<Vec<_>>(), ["../開店/a b.md", "圖 片.png", "", "n(1).md", "i.png"]);
        assert_eq!((n.links[0].heading.as_deref(), n.links[0].text.as_deref()), (Some("冬"), Some("菜單")));
        assert_eq!(&t[n.links[0].target_start..n.links[0].target_end], "../開店/a%20b.md");
        assert!(n.links[1].embed && n.links[4].embed && !n.links[3].embed);
    }

    #[test]
    fn code_and_comments_do_not_count() {
        for t in [
            "```\n[[a]] #a\n```\n[[b]] #b",
            "~~~ x\n```\n[[a]] #a\n~~~\n[[b]] #b",
            "> ```\n> [[a]] #a\n[[b]] #b",
            "- ```js\n  [[a]] #a\n  ```\n- [[b]] #b",
            "`[[a]] #a` [[b]] #b",
            "`` ` [[a]] #a `` [[b]] #b",
            "%% [[a]]\n\n```\n#a %% [[b]] #b",
            "<!-- [[a]]\n\n#a --> [[b]] #b",
            "x\n<!--\n# h [[a]]\n-->\n[[b]] #b",
            "# `[[a]]` %% #a %%\n[[b]] #b",
        ] {
            assert_eq!((targets(t), tags(t)), (vec!["b".to_string()], vec!["b".to_string()]), "{t:?}");
        }
        // Not closed: only plain text.
        for t in ["` [[b]]\n\n`", "100%% [[b]]", "<!-- [[b]]", "# `\n[[b]] `", "- `\n- [[b]] `"] {
            assert_eq!(targets(t), ["b"], "{t:?}");
        }
        assert_eq!(targets("```\n[[a]]"), [""; 0]);
    }

    #[test]
    fn tags_in_running_text() {
        assert_eq!(tags("#咖啡/淺焙，#豆子。(#x-y_1) #2026 #2026年 #a/ #咖啡/淺焙"), ["咖啡/淺焙", "豆子", "x-y_1", "2026年", "a"]);
        assert_eq!(tags("a#b C# ##c # d \\#e https://x.y/#f [x](#h) &#39; #/"), [""; 0]);
        assert_eq!(tags("- #a\n> #b\n|#c|\n# 標題 #d"), ["a", "b", "c", "d"]);
        assert_eq!(tags("#Coffee #coffee #☕️"), ["Coffee", "☕️"]);
    }

    #[test]
    fn headings() {
        let n = parse("---\na: b\n---\n# 一 #\n\n二\n===\n\n### C# \n#no\n    # no\n> # no\n```\n# no\n```\n- a\n---\n");
        let h: Vec<_> = n.headings.iter().map(|h| (h.level, h.text.as_str(), h.line)).collect();
        assert_eq!(h, [(1, "一", 4), (1, "二", 6), (3, "C#", 9)]);
    }

    /// Broken text of every kind: no panic, ranges that fit, and in good time.
    #[test]
    fn never_panics() {
        let bits = ["[[", "]]", "[", "]", "(", ")", "|", "\\", "\\|", "#", "^", "`", "```", "~~~", "%%", "<!--", "-->", "---", "\n", "\r\n", " ", "  - ", "> ", "!", "a", "菜單", "e\u{301}",
            "☕️", "\u{feff}", ":", "://", "tags: ", "aliases: [", "title: ", "\"", "'", ",", "%E8", "%", "<", ">", "===", "1. ", "\t", "\0", "/", "..", ".md", "http"];
        let mut seed = 7u64;
        let mut rnd = |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n
        };
        for round in 0..30_000 {
            let mut t = if round % 3 == 0 { "---\n".to_string() } else { String::new() };
            (0..rnd(40)).for_each(|_| t.push_str(bits[rnd(bits.len())]));
            let n = parse(&t);
            for l in &n.links {
                assert!(l.start <= l.target_start && l.target_start <= l.target_end && l.target_end <= l.end, "{t:?}");
                assert!(t.get(l.start..l.end).is_some() && t.get(l.target_start..l.target_end).is_some(), "{t:?}");
            }
            assert!(n.taken.iter().all(|r| t.get(r.0..r.1).is_some()) && t.is_char_boundary(n.body), "{t:?}");
        }
        let start = std::time::Instant::now();
        for b in ["[[", "](", "](a", "[a](", "`a``b", "<!--", "%%a", "[[a|", "> ", "[", "\\", "://", "#a", "- ", "'", "[x](<", "[x](a \""] {
            parse(&b.repeat(100_000));
            parse(&format!("---\naliases: [{}\n---\n", b.repeat(50_000)));
        }
        assert!(start.elapsed().as_secs() < 20, "{:?}", start.elapsed());
    }
}

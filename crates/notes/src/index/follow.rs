//! Which headings of a note got other words when somebody replaced its text
//! (the AI: a person's typing is watched by the page, see `renamed.js`), and
//! what the links to them say from then on. Careful: a heading counts as
//! renamed only when what stands under it, or its words, are still much the
//! same; one that is gone is named, not guessed. How a link finds its heading
//! is as in `parts.js`.

use std::collections::{HashMap, HashSet};

use super::fold::fold;
use super::parse::{parse, Heading};
use super::rename::apply_edits;
use super::Index;

/// The longest lists of headings compared (old × new).
const MOST: usize = 4_000_000;

/// What a new text of a note does to the links to its headings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Follow {
    /// The new text; its links to itself lead to the headings by their new words.
    pub text: String,
    /// What links in other notes say → what they have to say, for [`Index::relink`].
    pub parts: HashMap<String, String>,
    /// Headings that are gone, as the links write them, each with a note that links there.
    pub gone: Vec<(String, String)>,
}

impl Index {
    /// The note at `path` said `old` and will say `new`.
    pub fn follow(&self, path: &str, old: &str, new: &str) -> Follow {
        let mut f = Follow { text: new.to_string(), ..Follow::default() };
        let (was, now) = (Headings::of(old), Headings::of(new));
        if was.keys == now.keys && was.all.iter().map(|h| h.level).eq(now.all.iter().map(|h| h.level)) {
            return f;
        }
        let pairs = pair(&was, &now);
        for (note, part) in self.links_into(path) {
            match next(&was, &now, &pairs, &part) {
                Next::Same => {}
                Next::Says(s) => {
                    f.parts.insert(part, s);
                }
                Next::Gone => f.gone.push((part, note)),
            }
        }
        // Its own links may be written for the new headings already: only those that lead nowhere now.
        let mut own = HashMap::new();
        for part in self.own_links(path, new) {
            if now.at(&split(&part)).is_some() {
                continue;
            }
            match next(&was, &now, &pairs, &part) {
                Next::Same => {}
                Next::Says(s) => {
                    own.insert(part, s);
                }
                Next::Gone => f.gone.push((part, path.to_string())),
            }
        }
        f.text = apply_edits(new, &self.relink_text(path, new, &own));
        f.gone.sort_unstable();
        f.gone.dedup();
        f
    }
}

enum Next {
    Same,
    Says(String),
    Gone,
}

/// What a link that says `part` has to say.
fn next(was: &Headings, now: &Headings, pairs: &[Option<usize>], part: &str) -> Next {
    let path = split(part);
    let Some(h) = was.at(&path) else { return Next::Same }; // it led nowhere before
    let Some(j) = pairs[h] else { return if now.at(&path).is_some() { Next::Same } else { Next::Gone } };
    let words = |i: usize, s: &str| match pairs[i] {
        Some(j) if was.keys[i] != now.keys[j] => in_link(&now.words[j]),
        _ => s.to_string(),
    };
    let above = was.above(h);
    let (last, over) = path.split_last().expect("it led to a heading");
    let mut new: Vec<String> = over.iter().map(|s| above.iter().find(|&&i| was.keys[i] == same_words(s)).map_or(s.to_string(), |&i| words(i, s))).collect();
    new.push(words(h, last));
    let mut says = new.join("#");
    if now.at(&split(&says)) != Some(j) {
        // The new words are those of another heading, too.
        says = now.link(j);
    }
    if says.is_empty() {
        Next::Gone
    } else if says == path.join("#") {
        Next::Same
    } else {
        Next::Says(says)
    }
}

/// The headings of a text, their words without formatting, and as they are compared.
struct Headings {
    all: Vec<Heading>,
    words: Vec<String>,
    keys: Vec<String>,
    /// What stands under each, up to the next one, in pieces.
    under: Vec<HashSet<String>>,
}

impl Headings {
    fn of(text: &str) -> Self {
        let all = parse(text).headings;
        let words: Vec<String> = all.iter().map(|h| plain(&h.text)).collect();
        let under = (0..all.len())
            .map(|i| {
                let end = all.get(i + 1).map_or(text.len(), |h| h.start);
                pieces(text[all[i].start..end].split_once('\n').map_or("", |x| x.1))
            })
            .collect();
        Headings { keys: words.iter().map(|w| same_words(w)).collect(), words, under, all }
    }

    /// The headings `i` stands under, the nearest one first.
    fn above(&self, i: usize) -> Vec<usize> {
        let (mut out, mut level) = (Vec::new(), self.all[i].level);
        for k in (0..i).rev() {
            if self.all[k].level < level {
                out.push(k);
                level = self.all[k].level;
            }
        }
        out
    }

    /// The one a link's `Heading`, `Deeper` leads to.
    fn at(&self, path: &[&str]) -> Option<usize> {
        let (last, over) = path.split_last()?;
        let key = same_words(last);
        let found: Vec<usize> = (0..self.all.len()).filter(|&i| self.keys[i] == key).collect();
        let fits = |i: &&usize| {
            let above = self.above(**i);
            over.iter().all(|s| above.iter().any(|&a| self.keys[a] == same_words(s)))
        };
        found.iter().find(fits).or(found.first()).copied()
    }

    /// How a link names heading `i`: with the one it stands under when an earlier one has the same words.
    fn link(&self, i: usize) -> String {
        let link = in_link(&self.words[i]);
        let over = if self.keys[..i].contains(&self.keys[i]) { self.above(i).first().map(|&a| in_link(&self.words[a])) } else { None };
        match over.filter(|o| !o.is_empty() && !link.is_empty()) {
            Some(o) => format!("{o}#{link}"),
            None => link,
        }
    }
}

/// For each old heading the new one it is now.
fn pair(was: &Headings, now: &Headings) -> Vec<Option<usize>> {
    let (n, m) = (was.keys.len(), now.keys.len());
    let mut pairs = vec![None; n];
    if n.saturating_mul(m) > MOST {
        return pairs;
    }
    // Those with the same words in the same order, better with the same under them …
    let same = |i: usize, j: usize| !was.keys[i].is_empty() && was.keys[i] == now.keys[j];
    let worth = |i: usize, j: usize| if was.under[i].is_empty() == now.under[j].is_empty() && kept(&was.under[i], &now.under[j]) { 2 } else { 1 };
    let mut run = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            let one = if same(i, j) { run[i + 1][j + 1] + worth(i, j) } else { 0 };
            run[i][j] = one.max(run[i + 1][j]).max(run[i][j + 1]);
        }
    }
    let mut taken = vec![false; m];
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if same(i, j) && run[i][j] == run[i + 1][j + 1] + worth(i, j) {
            pairs[i] = Some(j);
            taken[j] = true;
            (i, j) = (i + 1, j + 1);
        } else if run[i + 1][j] >= run[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    // … then, between two that stayed, those with much the same under them …
    let fixed = pairs.clone();
    between(&fixed, m, &mut pairs, &mut taken, was, now, |i, j, _| !was.under[i].is_empty() && kept(&was.under[i], &now.under[j]));
    // … those that went elsewhere with their words …
    for (i, to) in pairs.iter_mut().enumerate().filter(|(_, to)| to.is_none()) {
        *to = (0..m).find(|&j| !taken[j] && same(i, j));
        if let Some(j) = *to {
            taken[j] = true;
        }
    }
    // … and those in the place of an old one that have words like it, or as little under them.
    between(&fixed, m, &mut pairs, &mut taken, was, now, |i, j, place| {
        let bare = was.under[i].is_empty() && now.under[j].is_empty();
        was.all[i].level == now.all[j].level && ((place != Place::Other && alike(&was.keys[i], &now.keys[j])) || (place == Place::Only && bare))
    });
    pairs
}

#[derive(Clone, Copy, PartialEq)]
enum Place {
    /// One old and one new heading are left here.
    Only,
    /// As many old as new ones, and both are the same one of them.
    Same,
    Other,
}

/// Pairs headings that are left between two `fixed` ones, in their order, when `is(old, new, place)`.
fn between(fixed: &[Option<usize>], m: usize, pairs: &mut [Option<usize>], taken: &mut [bool], was: &Headings, now: &Headings, is: impl Fn(usize, usize, Place) -> bool) {
    let n = fixed.len();
    let (mut i, mut from) = (0, 0);
    while i < n {
        if let Some(j) = fixed[i] {
            (i, from) = (i + 1, j + 1);
            continue;
        }
        let end = (i..n).find(|&k| fixed[k].is_some()).unwrap_or(n);
        let to = fixed.get(end).copied().flatten().unwrap_or(m);
        let old: Vec<usize> = (i..end).filter(|&k| pairs[k].is_none() && !was.keys[k].is_empty()).collect();
        let new: Vec<usize> = (from..to).filter(|&k| !taken[k] && !now.keys[k].is_empty()).collect();
        let mut next = 0;
        for (a, &i) in old.iter().enumerate() {
            let place = |b: usize| match (old.len() == new.len() && a == b, old.len()) {
                (true, 1) => Place::Only,
                (true, _) => Place::Same,
                _ => Place::Other,
            };
            if let Some(b) = (next..new.len()).find(|&b| is(i, new[b], place(b))) {
                pairs[i] = Some(new[b]);
                taken[new[b]] = true;
                next = b + 1;
            }
        }
        i = end;
    }
}

/// At least half of `old` is in `new`.
fn kept(old: &HashSet<String>, new: &HashSet<String>) -> bool {
    old.iter().filter(|p| new.contains(*p)).count() * 2 >= old.len()
}

/// Headings that share much of their words.
fn alike(a: &str, b: &str) -> bool {
    let (x, y) = (pieces(a), pieces(b));
    a.contains(b) || b.contains(a) || (!x.is_empty() && !y.is_empty() && kept(&x, &y) && kept(&y, &x))
}

/// The words of a text, and the pairs of characters where words have no spaces between them.
fn pieces(text: &str) -> HashSet<String> {
    let wide = |c: char| c >= '\u{2E80}' && c.is_alphanumeric();
    let mut out = HashSet::new();
    let folded = fold(text);
    for word in folded.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()) {
        let chars: Vec<char> = word.chars().collect();
        for run in chars.chunk_by(|a, b| wide(*a) == wide(*b)) {
            if run.len() > 1 && wide(run[0]) {
                out.extend(run.windows(2).map(|w| w.iter().collect::<String>()));
            } else {
                out.insert(run.iter().collect());
            }
        }
    }
    out
}

fn split(part: &str) -> Vec<&str> {
    part.split('#').map(str::trim).filter(|s| !s.is_empty()).collect()
}

/// As a heading is compared with the link to it: punctuation and case make no difference.
fn same_words(s: &str) -> String {
    let folded = fold(s);
    let words = folded.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if words.is_empty() { folded.trim().to_string() } else { words }
}

/// Words as a link can hold them.
fn in_link(s: &str) -> String {
    s.replace(['#', '|', '[', ']', '^'], " ").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The words of a heading without the signs that format them.
fn plain(s: &str) -> String {
    let mut s = without_colours(&links_as_words(s));
    for mark in ["**", "__", "~~", "==", "`"] {
        s = without_pairs(&s, mark);
    }
    let words = single_marks(&s);
    let words = words.trim();
    match words.rsplit_once(char::is_whitespace) {
        Some((before, id)) if id.len() > 1 && id.starts_with('^') && id[1..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') => before.trim().to_string(),
        _ => words.to_string(),
    }
}

/// Without the tags around coloured words and the sign for a colour in `==🟢words==`.
fn without_colours(s: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(s.len()), s);
    while let Some(i) = rest.find('<') {
        let at = &rest[i..];
        let name = at[1..].trim_start_matches('/');
        let tag = ["span", "font", "mark", "u"].iter().any(|t| name.get(..t.len()).is_some_and(|n| n.eq_ignore_ascii_case(t)) && name[t.len()..].starts_with([' ', '>']));
        let end = at.find('>').filter(|&e| tag && !at[1..e].contains('<'));
        out.push_str(&rest[..i]);
        if end.is_none() {
            out.push('<');
        }
        rest = &at[end.unwrap_or(0) + 1..];
    }
    out.push_str(rest);
    for sign in ['🔴', '🟠', '🟡', '🟢', '🔵', '🟣'] {
        out = out.replace(&format!("=={sign}"), "==");
    }
    out
}

/// `[[Note|words]]` and `[words](address)` → `words`.
fn links_as_words(s: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(s.len()), s);
    while let Some(i) = rest.find('[') {
        let at = &rest[i..];
        let found = if let Some(inner) = at.strip_prefix("[[") {
            inner.find("]]").filter(|&e| !inner[..e].contains(']')).map(|e| (inner[..e].rsplit_once('|').map_or(&inner[..e], |x| if x.1.is_empty() { x.0 } else { x.1 }), e + 4))
        } else {
            at.find("](").filter(|&e| !at[..e].contains(']')).and_then(|e| at[e..].find(')').map(|z| (&at[1..e], e + z + 1)))
        };
        let Some((words, len)) = found else {
            out.push_str(&rest[..=i]);
            rest = &rest[i + 1..];
            continue;
        };
        out.push_str(rest[..i].strip_suffix('!').unwrap_or(&rest[..i]));
        out.push_str(words);
        rest = &at[len..];
    }
    out + rest
}

fn without_pairs(s: &str, mark: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(s.len()), s);
    while let Some(i) = rest.find(mark) {
        let inner = &rest[i + mark.len()..];
        // At least one character between them.
        let Some(first) = inner.chars().next() else { break };
        let Some(e) = inner[first.len_utf8()..].find(mark).map(|e| e + first.len_utf8()) else { break };
        out.push_str(&rest[..i]);
        out.push_str(&inner[..e]);
        rest = &inner[e + mark.len()..];
    }
    out + rest
}

/// `*words*` and `_words_`, but not `snake_case_name`.
fn single_marks(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    let edge = |x: Option<&char>| x.is_none_or(|x| !x.is_ascii_alphanumeric() && *x != '_');
    let mut drop = HashSet::new();
    let mut i = 0;
    while i < c.len() {
        if matches!(c[i], '*' | '_') && (i == 0 || edge(c.get(i - 1))) && c.get(i + 1).is_some_and(|x| !x.is_whitespace()) {
            if let Some(e) = (i + 2..c.len()).find(|&e| c[e] == c[i] && !c[e - 1].is_whitespace() && edge(c.get(e + 1))) {
                drop.extend([i, e]);
                i = e;
            }
        }
        i += 1;
    }
    c.iter().enumerate().filter(|(i, _)| !drop.contains(i)).map(|(_, c)| c).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MENU: &str = "# 菜單\n\n先看 [[#飲料]]。\n\n## 飲料\n\n拿鐵一百四，美式一百。\n\n### 冬季\n\n熱可可只賣到二月。\n\n## 甜點\n\n### 冬季\n\n肉桂捲每天二十個。\n";

    /// The parts and what is gone, for a folder where another note links to all of `links`.
    fn follow(old: &str, new: &str, links: &[&str]) -> (Vec<(String, String)>, Vec<String>, String) {
        let other: String = links.iter().map(|l| format!("[[菜單#{l}]]\n")).collect();
        let f = Index::of(&[("菜單.md".into(), old.into()), ("別的.md".into(), other)]).follow("菜單.md", old, new);
        let mut parts: Vec<_> = f.parts.into_iter().collect();
        parts.sort();
        (parts, f.gone.into_iter().map(|g| g.0).collect(), f.text)
    }
    fn to(a: &str, b: &str) -> (String, String) {
        (a.into(), b.into())
    }

    #[test]
    fn a_heading_with_other_words_takes_its_links_along() {
        let all = ["飲料", "飲料#冬季", "甜點#冬季", "甜點"];
        let (parts, gone, text) = follow(MENU, &MENU.replace("## 飲料", "## 喝的"), &all);
        assert_eq!((parts, gone), (vec![to("飲料", "喝的"), to("飲料#冬季", "喝的#冬季")], vec![]));
        assert!(text.contains("先看 [[#喝的]]"), "its own link: {text}");
        // A deeper one of two with the same words.
        let (parts, gone, _) = follow(MENU, &MENU.replace("### 冬季\n\n肉桂", "### 冬天\n\n肉桂"), &all);
        assert_eq!((parts, gone), (vec![to("甜點#冬季", "甜點#冬天")], vec![]));
        // Two at once, and one of them takes the words the other had.
        let new = MENU.replace("## 甜點", "## 點心").replace("## 飲料", "## 甜點");
        let (parts, gone, _) = follow(MENU, &new, &["甜點", "飲料", "甜點#冬季"]);
        assert_eq!((parts, gone), (vec![to("甜點", "點心"), to("甜點#冬季", "點心#冬季"), to("飲料", "甜點")], vec![]));
        // Words another heading has already.
        let (parts, ..) = follow("# A\n\none two three\n\n# B\n\nfour five six\n", "# A\n\none two three\n\n# A\n\nfour five six\n", &["B"]);
        assert_eq!(parts, [to("B", "A")], "nothing to tell them apart by, as when it is written by hand");
    }

    #[test]
    fn what_stands_under_it_may_change_a_bit() {
        let new = MENU.replace("## 飲料\n\n拿鐵一百四，美式一百。", "## 喝的\n\n拿鐵一百五，美式一百。新加燕麥奶。");
        assert_eq!(follow(MENU, &new, &["飲料"]).0, [to("飲料", "喝的")]);
        // All of it, but the words of the heading tell.
        let new = MENU.replace("## 飲料\n\n拿鐵一百四，美式一百。", "## 飲料和價格\n\n還沒決定。");
        assert_eq!(follow(MENU, &new, &["飲料"]).0, [to("飲料", "飲料和價格")]);
        // A section before it, and an empty one.
        let new = MENU.replace("## 飲料", "## 前言\n\n這一段是新的，說說為什麼。\n\n## 喝的");
        assert_eq!(follow(MENU, &new, &["飲料"]).0, [to("飲料", "喝的")]);
        assert_eq!(follow("# A\n## B\n", "# A\n## C\n", &["B"]).0, [to("B", "C")]);
    }

    #[test]
    fn one_that_is_gone_is_named_not_guessed() {
        let new = "# 菜單\n\n## 人手\n\n週末兩位，平日一位，排班看阿傑。\n\n## 甜點\n\n### 冬季\n\n肉桂捲每天二十個。\n";
        let (parts, gone, _) = follow(MENU, new, &["飲料", "甜點", "沒有過"]);
        assert_eq!((parts, gone), (vec![], vec!["飲料".to_string()]));
        // All of it written anew.
        let (parts, gone, _) = follow(MENU, "# Staff\n\nTwo on weekends.\n\n# Rent\n\nPaid until June.\n", &["飲料", "甜點"]);
        assert_eq!((parts.len(), gone.len()), (0, 2));
        // Only put elsewhere: nothing to do.
        assert_eq!(follow("# A\n\none\n\n# B\n\ntwo\n", "# B\n\ntwo\n\n# A\n\none\n", &["A", "B"]).0, []);
    }

    #[test]
    fn own_links_written_for_the_new_words_stay() {
        let new = MENU.replace("## 飲料", "## 喝的").replace("[[#飲料]]", "[[#喝的]] 和 [[#甜點]]");
        assert_eq!(follow(MENU, &new, &[]).2, new);
    }

    #[test]
    fn words_without_their_signs() {
        for (s, w) in [
            ("**粗** *斜* 和 `碼`", "粗 斜 和 碼"),
            ("看 [[菜單|那份]] 和 [[成本]]", "看 那份 和 成本"),
            ("[站](https://a.b) ![圖](x.png)", "站 圖"),
            ("snake_case_name _x_", "snake_case_name x"),
            ("價格 ^p1", "價格"),
            ("==🟢重點== 和 <span style=\"color:#e03e3e\">**紅**</span> <u>底</u> a <b", "重點 和 紅 底 a <b"),
            ("a ** b", "a ** b"),
            ("[ ] x [", "[ ] x ["),
        ] {
            assert_eq!(plain(s), w);
        }
        assert_eq!(in_link("C# 與 [a|b]"), "C 與 a b");
    }
}

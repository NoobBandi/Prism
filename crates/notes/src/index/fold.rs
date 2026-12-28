//! Comparing words and file names: small letters, composed (NFC), so `É`, `é`
//! and `e` + accent are the same, and so are `が` and `か` + its mark.

use unicode_normalization::char::canonical_combining_class;
use unicode_normalization::UnicodeNormalization;

/// Characters that stay as they are, so common text skips the tables.
fn plain(c: char) -> bool {
    matches!(c as u32, 0x3001..=0x3029 | 0x3041..=0x3096 | 0x30A0..=0x30FF | 0x3400..=0x9FFF | 0xFF01..=0xFF20 | 0xFF5B..=0xFF9D)
}

/// Joins the character before it when composed.
fn joins(c: char) -> bool {
    c >= '\u{300}' && !plain(c) && (matches!(c as u32, 0x1160..=0x11FF) || canonical_combining_class(c) != 0)
}

/// Must not be parted from the character before it: marks, emoji parts.
pub(super) fn extends(c: char) -> bool {
    joins(c) || matches!(c as u32, 0x200D | 0xFE00..=0xFE0F | 0x1F3FB..=0x1F3FF | 0xE0020..=0xE007F)
}

/// The end of the piece of `text` at `at` that is folded as one.
fn piece(text: &str, at: usize) -> usize {
    let mut it = text[at..].char_indices();
    it.next();
    it.find(|&(_, c)| !joins(c)).map_or(text.len(), |(i, _)| at + i)
}

fn fold_piece(p: &str, out: &mut String) {
    let mut it = p.chars();
    match (it.next(), it.next()) {
        (Some(c), None) if c.is_ascii() => out.push(c.to_ascii_lowercase()),
        (Some(c), None) if plain(c) => out.push(c),
        // Spaces that look like spaces: screenshots on macOS have one in their name.
        (Some('\u{a0}' | '\u{202f}'), None) => out.push(' '),
        _ => out.extend(p.nfc().flat_map(char::to_lowercase)),
    }
}

pub(super) fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        let end = piece(text, at);
        fold_piece(&text[at..end], &mut out);
        at = end;
    }
    out
}

/// The folded text, or `None` when only ASCII letters change, which the
/// search looks past by itself: most notes then need no second copy.
pub(super) fn fold_if_needed(text: &str) -> Option<String> {
    let same = |c: char| c.is_ascii() || plain(c) || (!joins(c) && !matches!(c, '\u{a0}' | '\u{202f}') && std::iter::once(c).nfc().flat_map(char::to_lowercase).eq([c]));
    if text.is_ascii() || text.chars().all(same) { None } else { Some(fold(text)) }
}

/// Turns ranges of `fold(text)`, sorted by start, into ranges of `text`.
/// A range that ends inside a piece takes all of it.
pub(super) fn unfold(text: &str, ranges: &mut [(usize, usize)]) {
    let far = ranges.iter().map(|r| r.1).max().unwrap_or(0);
    let mut map = Vec::new(); // (folded start, start) of every piece up to `far`
    let (mut at, mut folded, mut buf) = (0, 0, String::new());
    while at < text.len() && folded < far {
        map.push((folded, at));
        let end = piece(text, at);
        buf.clear();
        fold_piece(&text[at..end], &mut buf);
        folded += buf.len();
        at = end;
    }
    map.push((folded, at));
    for r in ranges {
        let s = map.partition_point(|m| m.0 <= r.0).saturating_sub(1);
        let e = map.partition_point(|m| m.0 < r.1).min(map.len() - 1);
        *r = (map[s].1, map[e].1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn composed_and_decomposed_are_the_same() {
        assert_eq!(fold("Cafe\u{301} か\u{3099}き"), "café がき");
        assert_eq!(fold("CAFÉ がき"), "café がき");
        assert_eq!(fold("\u{1112}\u{1161}\u{11ab}"), fold("한"));
        assert_eq!(fold("3.15.00\u{202f}PM"), "3.15.00 pm");
        assert_eq!(fold_if_needed("拿鐵 Latte，。"), None);
        assert_eq!(fold_if_needed("É").as_deref(), Some("é"));
    }

    #[test]
    fn ranges_come_back_to_the_text() {
        let t = "xİ か\u{3099}き Cafe\u{301}!";
        let f = fold(t);
        for word in ["がき", "café", "き", "!"] {
            let s = f.find(word).unwrap();
            let mut r = [(s, s + word.len())];
            unfold(t, &mut r);
            assert_eq!(fold(&t[r[0].0..r[0].1]), word);
        }
    }
}

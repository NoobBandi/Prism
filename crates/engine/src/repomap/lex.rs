//! Blanking comments and string literals so the extractor can read code
//! structure (braces, keywords, identifiers) with plain line matching.
//!
//! [`clean`] returns the source with the contents of comments and strings
//! replaced by spaces. Line breaks stay where they were, so line numbers of the
//! cleaned text match the original. String delimiters are kept (`""`), which
//! keeps things like `extern "C"` recognisable.

use super::Lang;

/// The source with comments and string contents blanked (see module docs).
pub fn clean(src: &str, lang: Lang) -> String {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    match lang {
        Lang::Python => clean_python(&chars, &mut out),
        _ => clean_c_like(&chars, lang, &mut out),
    }
    out
}

/// Push a blank for `c` (line breaks are kept).
fn blank(out: &mut String, c: char) {
    out.push(if c == '\n' { '\n' } else { ' ' });
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// Rust, Go, JavaScript/TypeScript.
fn clean_c_like(s: &[char], lang: Lang, out: &mut String) {
    let n = s.len();
    let mut i = 0;
    // JS template literals: brace depths at which a `${` expression started.
    let mut tmpl_stack: Vec<usize> = Vec::new();
    let mut depth = 0usize;
    // Last significant (non-space) code character and the word before it,
    // for telling a JS regex literal from a division.
    let mut last_sig: Option<char> = None;
    let mut last_word = String::new();
    let mut cur_word = String::new();
    while i < n {
        let c = s[i];
        let next = s.get(i + 1).copied();
        if is_ident(c) {
            cur_word.push(c);
        } else if !cur_word.is_empty() {
            last_word = std::mem::take(&mut cur_word);
        }
        // Line comment.
        if c == '/' && next == Some('/') {
            while i < n && s[i] != '\n' {
                blank(out, s[i]);
                i += 1;
            }
            continue;
        }
        // Block comment (Rust's nest).
        if c == '/' && next == Some('*') {
            let mut level = 0usize;
            while i < n {
                if s[i] == '/' && s.get(i + 1) == Some(&'*') {
                    level += 1;
                    out.push_str("  ");
                    i += 2;
                    continue;
                }
                if s[i] == '*' && s.get(i + 1) == Some(&'/') {
                    level = if lang == Lang::Rust { level.saturating_sub(1) } else { 0 };
                    out.push_str("  ");
                    i += 2;
                    if level == 0 {
                        break;
                    }
                    continue;
                }
                blank(out, s[i]);
                i += 1;
            }
            continue;
        }
        match c {
            '"' => {
                // Rust strings may span lines; Go and JS ones end at the line.
                let multiline = lang == Lang::Rust;
                // Rust raw strings: r"..", r#".."#, br#".."#.
                if lang == Lang::Rust {
                    if let Some(hashes) = raw_prefix(s, i) {
                        i = raw_string(s, i, hashes, out);
                        last_sig = Some('"');
                        continue;
                    }
                }
                i = quoted(s, i, '"', multiline, out);
                last_sig = Some('"');
                continue;
            }
            '\'' => {
                if lang == Lang::JsTs {
                    i = quoted(s, i, '\'', false, out);
                    last_sig = Some('"');
                    continue;
                }
                // Rust/Go: a char literal ('a', '\n', '\u{1F600}') or a lifetime.
                if next == Some('\\') || s.get(i + 2) == Some(&'\'') {
                    i = quoted(s, i, '\'', false, out);
                    last_sig = Some('"');
                    continue;
                }
                out.push(c);
                i += 1;
                continue;
            }
            '`' if lang == Lang::Go => {
                // Raw string.
                out.push('`');
                i += 1;
                while i < n && s[i] != '`' {
                    blank(out, s[i]);
                    i += 1;
                }
                if i < n {
                    out.push('`');
                    i += 1;
                }
                last_sig = Some('"');
                continue;
            }
            '`' if lang == Lang::JsTs => {
                out.push('`');
                i = template(s, i + 1, out, &mut tmpl_stack, depth);
                last_sig = Some('"');
                continue;
            }
            '/' if lang == Lang::JsTs && regex_allowed(last_sig, &last_word) => {
                if let Some(end) = regex_end(s, i) {
                    out.push('/');
                    for &ch in &s[i + 1..end] {
                        blank(out, ch);
                    }
                    out.push('/');
                    i = end + 1;
                    last_sig = Some('"');
                    continue;
                }
            }
            '{' => depth += 1,
            '}' => {
                if lang == Lang::JsTs && tmpl_stack.last() == Some(&depth) {
                    // End of a `${ }` expression: back inside the template.
                    tmpl_stack.pop();
                    out.push(' ');
                    i = template(s, i + 1, out, &mut tmpl_stack, depth);
                    last_sig = Some('"');
                    continue;
                }
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
        if !c.is_whitespace() {
            last_sig = Some(c);
            if !is_ident(c) {
                last_word.clear();
            }
        }
        out.push(c);
        i += 1;
    }
}

/// `r`, `r#..`, `br#..` before the quote at `q`: the number of `#`.
fn raw_prefix(s: &[char], q: usize) -> Option<usize> {
    let mut j = q;
    let mut hashes = 0;
    while j > 0 && s[j - 1] == '#' {
        hashes += 1;
        j -= 1;
    }
    if j == 0 || s[j - 1] != 'r' {
        return None;
    }
    let mut k = j - 1;
    if k > 0 && s[k - 1] == 'b' {
        k -= 1;
    }
    // The prefix must start a token (not `for"` or `bar#"`).
    if k > 0 && is_ident(s[k - 1]) {
        return None;
    }
    Some(hashes)
}

/// A raw string starting at the quote `q`; returns the index after it.
fn raw_string(s: &[char], q: usize, hashes: usize, out: &mut String) -> usize {
    out.push('"');
    let mut i = q + 1;
    while i < s.len() {
        if s[i] == '"' && (0..hashes).all(|h| s.get(i + 1 + h) == Some(&'#')) {
            out.push('"');
            for _ in 0..hashes {
                out.push('#');
            }
            return i + 1 + hashes;
        }
        blank(out, s[i]);
        i += 1;
    }
    i
}

/// A quoted literal starting at `i` (the opening quote); returns the index
/// after the closing quote. Single-line literals stop at the line break.
fn quoted(s: &[char], i: usize, quote: char, multiline: bool, out: &mut String) -> usize {
    out.push(quote);
    let mut j = i + 1;
    while j < s.len() {
        let c = s[j];
        if c == '\\' {
            blank(out, c);
            if let Some(&e) = s.get(j + 1) {
                blank(out, e);
            }
            j += 2;
            continue;
        }
        if c == quote {
            out.push(quote);
            return j + 1;
        }
        if c == '\n' && !multiline {
            return j;
        }
        blank(out, c);
        j += 1;
    }
    j
}

/// Inside a JS template literal from `i`; returns the index after the closing
/// backtick, or after a `${` (pushing the expression's depth).
fn template(s: &[char], mut i: usize, out: &mut String, stack: &mut Vec<usize>, depth: usize) -> usize {
    while i < s.len() {
        let c = s[i];
        if c == '\\' {
            blank(out, c);
            if let Some(&e) = s.get(i + 1) {
                blank(out, e);
            }
            i += 2;
            continue;
        }
        if c == '`' {
            out.push('`');
            return i + 1;
        }
        if c == '$' && s.get(i + 1) == Some(&'{') {
            out.push_str("  ");
            stack.push(depth);
            return i + 2;
        }
        blank(out, c);
        i += 1;
    }
    i
}

/// Whether a `/` after `last` (and the word `word`) starts a regex literal.
fn regex_allowed(last: Option<char>, word: &str) -> bool {
    match last {
        None => true,
        Some(c) if is_ident(c) => {
            matches!(word, "return" | "typeof" | "case" | "do" | "else" | "in" | "of" | "new" | "delete" | "void" | "throw" | "yield" | "await")
        }
        Some(c) => "(,=:[!&|?{};+-*%<>~^".contains(c),
    }
}

/// End (index of the closing `/`) of a regex literal starting at `i`, on the
/// same line.
fn regex_end(s: &[char], i: usize) -> Option<usize> {
    let mut j = i + 1;
    let mut class = false;
    while j < s.len() {
        match s[j] {
            '\n' => return None,
            '\\' => j += 1,
            '[' => class = true,
            ']' => class = false,
            '/' if !class => return (j > i + 1).then_some(j),
            _ => {}
        }
        j += 1;
    }
    None
}

/// Python: `#` comments, quotes with prefixes, triple quotes.
fn clean_python(s: &[char], out: &mut String) {
    let n = s.len();
    let mut i = 0;
    while i < n {
        let c = s[i];
        if c == '#' {
            while i < n && s[i] != '\n' {
                blank(out, s[i]);
                i += 1;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            if s.get(i + 1) == Some(&c) && s.get(i + 2) == Some(&c) {
                out.extend([c, c, c]);
                i += 3;
                while i < n {
                    if s[i] == '\\' {
                        blank(out, s[i]);
                        if i + 1 < n {
                            blank(out, s[i + 1]);
                        }
                        i += 2;
                        continue;
                    }
                    if s[i] == c && s.get(i + 1) == Some(&c) && s.get(i + 2) == Some(&c) {
                        out.extend([c, c, c]);
                        i += 3;
                        break;
                    }
                    blank(out, s[i]);
                    i += 1;
                }
                continue;
            }
            i = quoted(s, i, c, false, out);
            continue;
        }
        out.push(c);
        i += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_comments_strings_lifetimes() {
        let src = "fn a<'x>(s: &'x str) -> char { // { not code\n    let c = '{'; let r = r#\"}\"#; /* } /* nested } */ */ \"a\\\"}\"\n}\n";
        let out = clean(src, Lang::Rust);
        assert_eq!(out.lines().count(), src.lines().count());
        assert_eq!(out.matches('{').count(), 1, "{out}");
        assert_eq!(out.matches('}').count(), 1, "{out}");
        assert!(out.contains("fn a<'x>(s: &'x str)"));
    }

    #[test]
    fn js_templates_regex_and_quotes() {
        let src = "const a = `x ${ {b: 1}.b } {`;\nconst re = /[}]{2}/g; const d = 4 / 2;\nconst s = 'it\\'s {';\n";
        let out = clean(src, Lang::JsTs);
        // Only the object literal inside `${ }` keeps its braces.
        assert_eq!(out.matches('{').count(), 1, "{out}");
        assert_eq!(out.matches('}').count(), 1, "{out}");
        assert!(out.contains("4 / 2"));
        assert_eq!(out.lines().count(), 3);
    }

    #[test]
    fn python_triple_quotes_and_comments() {
        let src = "def f():\n    \"\"\"doc\nclass X:\n\"\"\"\n    return 'a' # class Y:\n";
        let out = clean(src, Lang::Python);
        assert!(!out.contains("class"), "{out}");
        assert!(out.contains("def f():"));
        assert_eq!(out.lines().count(), src.lines().count());
    }

    #[test]
    fn go_raw_strings_and_runes() {
        let src = "var s = `{\n}`\nvar r = '}'\nfunc f() {}\n";
        let out = clean(src, Lang::Go);
        assert_eq!(out.matches('{').count(), 1);
        assert_eq!(out.matches('}').count(), 1);
    }
}

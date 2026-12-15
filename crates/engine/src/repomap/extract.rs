//! Definitions and references of one source file.
//!
//! No parser: the source is first cleaned of comments and strings
//! ([`super::lex::clean`]), then read line by line while tracking braces
//! (Rust, Go, JavaScript/TypeScript) or indentation (Python). A definition is
//! recorded only at the top level or directly inside a container (`impl`,
//! `trait`, `mod`, `class`, `namespace`, Go `interface`), never inside a
//! function body. References are the identifiers of the cleaned code.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

use super::lex::clean;
use super::Lang;

/// What a definition is (for display and weighting only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Function,
    Method,
    Class,
    Interface,
    Type,
    Module,
    Const,
    Macro,
    /// A Rust `impl` block: shown as the parent of its methods, but it
    /// defines no name.
    Impl,
    /// `impl Trait for Type`: like [`Kind::Impl`], and its items implement
    /// names the trait defines, so they aren't ranked as definitions.
    TraitImpl,
}

impl Kind {
    /// Whether this is an `impl` block (which defines no name of its own).
    pub fn is_impl(self) -> bool {
        matches!(self, Kind::Impl | Kind::TraitImpl)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Def {
    pub name: String,
    pub kind: Kind,
    /// 1-based.
    pub line: u32,
    /// The definition's first line as written (trimmed, clipped).
    pub text: String,
    /// Index (in [`FileTags::defs`]) of the container it is in.
    pub parent: Option<usize>,
}

/// What the map knows about one file (kept in the cache for every file, so
/// stored compactly).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileTags {
    pub defs: Vec<Def>,
    /// Identifiers used in the file, sorted, one per line …
    ref_names: Box<str>,
    /// … and how often each is used (definition sites not counted).
    ref_counts: Box<[u32]>,
}

impl FileTags {
    /// Identifiers used in the file and how often, sorted by name.
    pub fn refs(&self) -> impl Iterator<Item = (&str, u32)> + '_ {
        self.ref_names.split('\n').filter(|n| !n.is_empty()).zip(self.ref_counts.iter().copied())
    }
}

const MAX_TEXT_CHARS: usize = 110;

pub fn extract(src: &str, lang: Lang) -> FileTags {
    let cleaned = clean(src, lang);
    let orig: Vec<&str> = src.lines().collect();
    let lines: Vec<&str> = cleaned.lines().collect();
    let mut defs = match lang {
        Lang::Python => python_defs(&lines, &orig),
        _ => brace_defs(&lines, &orig, lang),
    };
    // Overloads and `#[cfg]` twins: one entry per (name, parent).
    let mut seen = std::collections::HashSet::new();
    let mut keep = vec![true; defs.len()];
    for (i, d) in defs.iter().enumerate() {
        if !d.kind.is_impl() && !seen.insert((d.name.clone(), d.parent)) {
            keep[i] = false;
        }
    }
    if keep.iter().any(|k| !k) {
        let mut remap = vec![None; defs.len()];
        let mut out = Vec::new();
        for (i, d) in defs.into_iter().enumerate() {
            if keep[i] {
                remap[i] = Some(out.len());
                out.push(d);
            }
        }
        for d in &mut out {
            d.parent = d.parent.and_then(|p| remap[p]);
        }
        defs = out;
    }
    let refs = references(&cleaned, lang, &defs);
    defs.shrink_to_fit();
    let ref_counts = refs.iter().map(|r| r.1).collect();
    let ref_names = refs.iter().map(|r| r.0).collect::<Vec<_>>().join("\n").into_boxed_str();
    FileTags { defs, ref_names, ref_counts }
}

fn display(orig: &[&str], i: usize) -> String {
    let mut t = orig.get(i).copied().unwrap_or("").trim().to_string();
    for suffix in ["{", "{}"] {
        if let Some(s) = t.strip_suffix(suffix) {
            t = s.trim_end().to_string();
        }
    }
    if t.chars().count() > MAX_TEXT_CHARS {
        t = t.chars().take(MAX_TEXT_CHARS).collect::<String>() + "…";
    } else if t.ends_with('(') {
        t.push_str("…)");
    }
    t
}

fn re(s: &str) -> Regex {
    Regex::new(s).expect("valid regex")
}

// ── Brace languages ─────────────────────────────────────────────────────────

/// How the body opened by the next `{` is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Body {
    /// Definitions inside are recorded (`impl`, `mod`, `trait`, namespace),
    /// with this kind of rules.
    Container(Rules),
    /// A function body, struct fields, an object literal …: nothing inside.
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rules {
    TopLevel,
    /// JavaScript/TypeScript class members.
    ClassMembers,
    /// Go interface methods.
    GoInterface,
}

#[derive(Debug, Clone, Copy)]
struct Scope {
    body: Body,
    def: Option<usize>,
}

struct Found {
    name: String,
    kind: Kind,
    body: Body,
}

static RUST_FN: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"^(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)"#)
});
static RUST_ITEM: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:auto\s+)?(struct|enum|union|trait|type|mod)\s+([A-Za-z_]\w*)")
});
static RUST_CONST: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static(?:\s+mut)?)\s+([A-Za-z_]\w*)\s*:"));
static RUST_MACRO: LazyLock<Regex> = LazyLock::new(|| re(r"^macro_rules!\s*([A-Za-z_]\w*)"));
static RUST_IMPL: LazyLock<Regex> = LazyLock::new(|| {
    // The implementing type: the last path segment before generics/`where`.
    re(r"^(?:unsafe\s+)?impl\b(?:\s*<.*?>)?\s+(.*\bfor\s+)?[&*(\[\s]*(?:(?:mut|const|dyn)\s+)?(?:[\w:]+::)?([A-Za-z_]\w*)")
});

static GO_FUNC: LazyLock<Regex> = LazyLock::new(|| re(r"^func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)"));
static GO_TYPE: LazyLock<Regex> = LazyLock::new(|| re(r"^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*(=\s*)?(\w+)?"));
static GO_VALUE: LazyLock<Regex> = LazyLock::new(|| re(r"^(var|const)\s+([A-Za-z_]\w*)"));
static GO_GROUP: LazyLock<Regex> = LazyLock::new(|| re(r"^(type|var|const)\s*\($"));
static GO_GROUP_ITEM: LazyLock<Regex> = LazyLock::new(|| re(r"^([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*(=\s*)?(\w+)?"));
static GO_IFACE_METHOD: LazyLock<Regex> = LazyLock::new(|| re(r"^([A-Za-z_]\w*)\s*\("));

const JS_MODS: &str = r"(?:export\s+)?(?:default\s+)?(?:declare\s+)?";
static JS_FUNCTION: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"^{JS_MODS}(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)")));
static JS_CLASS: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"^{JS_MODS}(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)")));
static JS_INTERFACE: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"^{JS_MODS}interface\s+([A-Za-z_$][\w$]*)")));
static JS_TYPE: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"^{JS_MODS}type\s+([A-Za-z_$][\w$]*)\s*(?:<.*>)?\s*=")));
static JS_ENUM: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"^{JS_MODS}(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)")));
static JS_NAMESPACE: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"^{JS_MODS}(?:namespace|module)\s+([A-Za-z_$][\w$.]*)\s*\{{")));
/// `const f = (…) =>`, `const f = async x =>`, `const f = function`.
static JS_ARROW: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"^{JS_MODS}(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)?\s*(?::[^=]+)?(?:=>|$)|[A-Za-z_$][\w$]*\s*=>)"
    ))
});
static JS_EXPORT_VALUE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)"));
static JS_CJS: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*="));
const JS_MEMBER_MODS: &str = r"(?:(?:public|private|protected|static|readonly|abstract|override|async|declare|accessor)\s+)*";
static JS_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(r"^{JS_MEMBER_MODS}(?:(?:get|set)\s+)?\*?\s*(#?[A-Za-z_$][\w$]*)\s*[?!]?\s*(?:<[^>]*>)?\s*\("))
});
static JS_FIELD_FN: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"^{JS_MEMBER_MODS}(#?[A-Za-z_$][\w$]*)\s*[?!]?\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)?\s*(?::[^=]+)?(?:=>|$)|[A-Za-z_$][\w$]*\s*=>)"
    ))
});

const JS_NOT_METHODS: &[&str] = &["if", "for", "while", "switch", "catch", "return", "function", "with", "super", "this"];

fn rust_def(t: &str) -> Option<Found> {
    let block = Body::Block;
    if let Some(c) = RUST_FN.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Function, body: block });
    }
    if let Some(c) = RUST_ITEM.captures(t) {
        let (kind, body) = match &c[1] {
            "trait" => (Kind::Interface, Body::Container(Rules::TopLevel)),
            // `mod name;` only says where a file is.
            "mod" if t.ends_with(';') => return None,
            "mod" => (Kind::Module, Body::Container(Rules::TopLevel)),
            "type" => (Kind::Type, block),
            _ => (Kind::Class, block),
        };
        return Some(Found { name: c[2].into(), kind, body });
    }
    if let Some(c) = RUST_CONST.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Const, body: block });
    }
    if let Some(c) = RUST_MACRO.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Macro, body: block });
    }
    if let Some(c) = RUST_IMPL.captures(t) {
        let kind = if c.get(1).is_some() { Kind::TraitImpl } else { Kind::Impl };
        return Some(Found { name: c[2].into(), kind, body: Body::Container(Rules::TopLevel) });
    }
    None
}

fn go_def(t: &str, rules: Rules) -> Option<Found> {
    if rules == Rules::GoInterface {
        let c = GO_IFACE_METHOD.captures(t)?;
        return Some(Found { name: c[1].into(), kind: Kind::Method, body: Body::Block });
    }
    if let Some(c) = GO_FUNC.captures(t) {
        let kind = if c.get(1).is_some() { Kind::Method } else { Kind::Function };
        return Some(Found { name: c[2].into(), kind, body: Body::Block });
    }
    if let Some(c) = GO_TYPE.captures(t) {
        return Some(go_type(&c[1], c.get(2).is_some(), c.get(3).map(|m| m.as_str())));
    }
    if let Some(c) = GO_VALUE.captures(t) {
        return Some(Found { name: c[2].into(), kind: Kind::Const, body: Body::Block });
    }
    None
}

fn go_type(name: &str, alias: bool, what: Option<&str>) -> Found {
    let (kind, body) = match (alias, what) {
        (false, Some("interface")) => (Kind::Interface, Body::Container(Rules::GoInterface)),
        (false, Some("struct")) => (Kind::Class, Body::Block),
        _ => (Kind::Type, Body::Block),
    };
    Found { name: name.into(), kind, body }
}

fn js_def(t: &str, rules: Rules) -> Option<Found> {
    let block = Body::Block;
    if rules == Rules::ClassMembers {
        let c = JS_FIELD_FN.captures(t).or_else(|| JS_METHOD.captures(t))?;
        let name = c[1].to_string();
        if JS_NOT_METHODS.contains(&name.as_str()) {
            return None;
        }
        return Some(Found { name, kind: Kind::Method, body: block });
    }
    if let Some(c) = JS_FUNCTION.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Function, body: block });
    }
    if let Some(c) = JS_CLASS.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Class, body: Body::Container(Rules::ClassMembers) });
    }
    if let Some(c) = JS_INTERFACE.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Interface, body: block });
    }
    if let Some(c) = JS_TYPE.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Type, body: block });
    }
    if let Some(c) = JS_ENUM.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Type, body: block });
    }
    if let Some(c) = JS_NAMESPACE.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Module, body: Body::Container(Rules::TopLevel) });
    }
    if let Some(c) = JS_ARROW.captures(t) {
        return Some(Found { name: c[1].into(), kind: Kind::Function, body: block });
    }
    if let Some(c) = JS_EXPORT_VALUE.captures(t).or_else(|| JS_CJS.captures(t)) {
        return Some(Found { name: c[1].into(), kind: Kind::Const, body: block });
    }
    None
}

/// A line at column 0 that starts with one of these is top level in any
/// sanely formatted file: it puts the scope tracking back on track after a
/// construct the cleaner misread (JSX text with an apostrophe, say).
fn starts_top_level(lang: Lang, t: &str) -> bool {
    let words: &[&str] = match lang {
        Lang::Rust => &["fn ", "pub ", "impl", "struct ", "enum ", "trait ", "mod ", "type ", "const ", "static ", "macro_rules!", "use ", "#["],
        Lang::Go => &["func ", "type ", "var ", "const ", "import "],
        _ => &["export ", "function ", "class ", "interface ", "import ", "async function "],
    };
    words.iter().any(|w| t.starts_with(w))
}

fn brace_defs(lines: &[&str], orig: &[&str], lang: Lang) -> Vec<Def> {
    let mut defs: Vec<Def> = Vec::new();
    let mut stack: Vec<Scope> = Vec::new();
    // What the next `{` opens, and which definition it belongs to.
    let mut pending: Option<(Body, Option<usize>)> = None;
    let mut parens = 0usize;
    // Rust: the item after `#[cfg(test)]` is test code (skipped).
    let mut cfg_test = false;
    // Go: inside `type (` / `var (` / `const (`.
    let mut go_group: Option<String> = None;
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        let at_col0 = !line.starts_with([' ', '\t']);
        if at_col0 && !t.is_empty() && !stack.is_empty() && parens == 0 && starts_top_level(lang, t) {
            stack.clear();
            pending = None;
        }
        let base = usize::from(go_group.is_some());
        let rules = match stack.last() {
            None => Some(Rules::TopLevel),
            Some(s) => match s.body {
                Body::Container(r) if stack.iter().all(|s| matches!(s.body, Body::Container(_))) => Some(r),
                _ => None,
            },
        };
        if lang == Lang::Rust && t.starts_with("#[") {
            if t.starts_with("#[cfg(test)]") {
                cfg_test = true;
            }
        } else if let (Some(rules), true, false) = (rules, parens == base, t.is_empty()) {
            let found = match lang {
                Lang::Rust => rust_def(t),
                Lang::Go if go_group.is_some() && stack.is_empty() => GO_GROUP_ITEM.captures(t).and_then(|c| {
                    let name = &c[1];
                    if name == "_" {
                        return None;
                    }
                    Some(match go_group.as_deref() {
                        Some("type") => go_type(name, c.get(2).is_some(), c.get(3).map(|m| m.as_str())),
                        _ => Found { name: name.into(), kind: Kind::Const, body: Body::Block },
                    })
                }),
                Lang::Go => {
                    if stack.is_empty() {
                        if let Some(c) = GO_GROUP.captures(t) {
                            go_group = Some(c[1].to_string());
                        }
                    }
                    go_def(t, rules)
                }
                _ => js_def(t, rules),
            };
            if std::mem::take(&mut cfg_test) {
                // `#[cfg(test)] mod tests { … }`: skip it whole.
                if found.is_some() {
                    pending = Some((Body::Block, None));
                }
            } else if let Some(f) = found {
                let parent = stack.iter().rev().find_map(|s| s.def);
                defs.push(Def { name: f.name, kind: f.kind, line: i as u32 + 1, text: display(orig, i), parent });
                pending = Some((f.body, Some(defs.len() - 1)));
            }
        }
        for c in line.chars() {
            match c {
                '{' => {
                    let (body, def) = pending.take().unwrap_or((Body::Block, None));
                    stack.push(Scope { body, def });
                }
                '}' => {
                    stack.pop();
                    pending = None;
                }
                '(' | '[' => parens += 1,
                ')' | ']' => {
                    parens = parens.saturating_sub(1);
                    if parens == 0 && go_group.is_some() {
                        go_group = None;
                    }
                }
                ';' if parens == base => pending = None,
                _ => {}
            }
        }
    }
    defs
}

// ── Python ──────────────────────────────────────────────────────────────────

static PY_DEF: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:async\s+)?def\s+([A-Za-z_]\w*)"));
static PY_CLASS: LazyLock<Regex> = LazyLock::new(|| re(r"^class\s+([A-Za-z_]\w*)"));
static PY_ASSIGN: LazyLock<Regex> = LazyLock::new(|| re(r"^([A-Za-z_]\w*)\s*(?::[^=]+)?=[^=]"));

fn python_defs(lines: &[&str], orig: &[&str]) -> Vec<Def> {
    let mut defs: Vec<Def> = Vec::new();
    // (indent, the class definition; None for a function)
    let mut stack: Vec<(usize, Option<usize>)> = Vec::new();
    let mut parens = 0usize;
    let mut continued = false;
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        let starts_statement = parens == 0 && !continued && !t.is_empty();
        if starts_statement {
            let indent = line.len() - line.trim_start().len();
            while stack.last().is_some_and(|s| s.0 >= indent) {
                stack.pop();
            }
            let in_classes = stack.iter().all(|s| s.1.is_some());
            let parent = stack.last().and_then(|s| s.1);
            if let Some(c) = PY_CLASS.captures(t) {
                if in_classes {
                    defs.push(Def { name: c[1].into(), kind: Kind::Class, line: i as u32 + 1, text: display(orig, i), parent });
                    stack.push((indent, Some(defs.len() - 1)));
                } else {
                    stack.push((indent, None));
                }
            } else if let Some(c) = PY_DEF.captures(t) {
                if in_classes {
                    let kind = if parent.is_some() { Kind::Method } else { Kind::Function };
                    defs.push(Def { name: c[1].into(), kind, line: i as u32 + 1, text: display(orig, i), parent });
                }
                stack.push((indent, None));
            } else if stack.is_empty() && indent == 0 {
                if let Some(c) = PY_ASSIGN.captures(t) {
                    defs.push(Def { name: c[1].into(), kind: Kind::Const, line: i as u32 + 1, text: display(orig, i), parent: None });
                }
            }
        }
        for c in line.chars() {
            match c {
                '(' | '[' | '{' => parens += 1,
                ')' | ']' | '}' => parens = parens.saturating_sub(1),
                _ => {}
            }
        }
        continued = t.ends_with('\\');
    }
    defs
}

// ── References ──────────────────────────────────────────────────────────────

fn keywords(lang: Lang) -> &'static [&'static str] {
    match lang {
        Lang::Rust => &[
            "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while",
        ],
        Lang::Go => &[
            "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select", "struct", "switch", "type", "var", "nil", "true", "false",
        ],
        Lang::JsTs => &[
            "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "export", "extends", "false", "finally", "for", "from", "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "of", "return", "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
        ],
        Lang::Python => &[
            "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "self", "True", "try", "while", "with", "yield",
        ],
    }
}

fn references<'a>(cleaned: &'a str, lang: Lang, defs: &[Def]) -> Vec<(&'a str, u32)> {
    let kw = keywords(lang);
    let mut counts: HashMap<&str, u32> = HashMap::new();
    let bytes = cleaned.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphabetic() || b == b'_' || (b == b'$' && lang == Lang::JsTs) {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || (bytes[i] == b'$' && lang == Lang::JsTs)) {
                i += 1;
            }
            let word = &cleaned[start..i];
            if word.len() >= 2 && !kw.contains(&word) {
                *counts.entry(word).or_insert(0) += 1;
            }
        } else if b.is_ascii_digit() {
            // Skip number literals (`0x1f`, `1e9`, `10u32`).
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    // The definition sites themselves are not uses.
    for d in defs.iter().filter(|d| !d.kind.is_impl()) {
        if let Some(n) = counts.get_mut(d.name.as_str()) {
            *n = n.saturating_sub(1);
        }
    }
    let mut refs: Vec<(&str, u32)> = counts.into_iter().filter(|(_, n)| *n > 0).collect();
    refs.sort();
    refs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(t: &FileTags) -> Vec<String> {
        t.defs
            .iter()
            .map(|d| match d.parent {
                Some(p) => format!("{}.{}", t.defs[p].name, d.name),
                None => d.name.clone(),
            })
            .collect()
    }

    fn refs(t: &FileTags, name: &str) -> u32 {
        t.refs().find(|(n, _)| *n == name).map(|r| r.1).unwrap_or(0)
    }

    #[test]
    fn rust() {
        let src = r#"
//! Docs with fn fake() {}
use std::fmt;

pub struct Engine { inner: Arc<Inner> }

pub(crate) enum Mode {
    A { x: u32 },
    B,
}

pub trait Tool: Send {
    fn name(&self) -> &str;
    fn run(&self) -> Result<(), Error> {
        let s = "fn nope() {";
        helper()
    }
}

impl<T> sealed::Priv for &T {
    type Future = T::Future;
}

impl<T: fmt::Debug> Tool for Wrapper<T>
where
    T: Send,
{
    fn name(&self) -> &str { "w" }
}

impl Engine {
    pub const LIMIT: usize = 3;
    pub async fn start(&self, cfg: Config) -> Engine {
        fn inner_helper() {}
        Engine::new()
    }
}

pub type Result<T> = std::result::Result<T, Error>;
macro_rules! bail { () => {} }
pub(crate) fn helper() -> Engine { todo!() }
static mut COUNTER: u32 = 0;
mod nested {
    pub fn deep() {}
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_test() { helper(); }
}
"#;
        let t = extract(src, Lang::Rust);
        assert_eq!(
            names(&t),
            [
                "Engine", "Mode", "Tool", "Tool.name", "Tool.run", "T", "T.Future", "Wrapper", "Wrapper.name", "Engine", "Engine.LIMIT", "Engine.start", "Result",
                "bail", "helper", "COUNTER", "nested", "nested.deep"
            ]
        );
        let start = t.defs.iter().find(|d| d.name == "start").unwrap();
        assert_eq!(start.text, "pub async fn start(&self, cfg: Config) -> Engine");
        assert_eq!(start.kind, Kind::Function);
        assert_eq!(t.defs[start.parent.unwrap()].kind, Kind::Impl);
        let wrapper = t.defs.iter().find(|d| d.name == "Wrapper").unwrap();
        assert_eq!(wrapper.kind, Kind::TraitImpl);
        assert_eq!(wrapper.text, "impl<T: fmt::Debug> Tool for Wrapper<T>");
        assert_eq!(t.defs.iter().find(|d| d.name == "T").unwrap().kind, Kind::TraitImpl);
        // Uses (the definition site doesn't count; the string doesn't either).
        assert_eq!(refs(&t, "helper"), 2);
        assert_eq!(refs(&t, "nope"), 0);
        assert_eq!(refs(&t, "fake"), 0);
        assert!(refs(&t, "Engine") >= 4);
        assert!(refs(&t, "Config") == 1);
    }

    #[test]
    fn typescript() {
        let src = r#"
import { h } from './util.js';

export interface Props { name: string; onClick(): void }
export type Id = string | number;
type Generic<T> = { value: T };
export enum Color { Red, Green }
export const LIMIT = 10;
const local = 3;
export const handler = async (req: Request): Promise<Response> => {
  const inner = () => {};
  return new Response(`${req.url} {`);
};
const re = /[{]/;

export default class Store extends Base<State> {
  private items: Item[] = [];
  static create(): Store { return new Store(); }
  async load(id: Id) {
    if (id) { return; }
  }
  get size(): number { return this.items.length; }
  onChange = (e: Event) => { this.load(e.id); };
  constructor() { super(); }
}

export function render(props: Props): string {
  function helper() {}
  return `<div>${props.name}</div>`;
}

export namespace Utils {
  export function clamp(n: number) { return n; }
}
module.exports.legacy = function () {};
"#;
        let t = extract(src, Lang::JsTs);
        assert_eq!(
            names(&t),
            [
                "Props", "Id", "Generic", "Color", "LIMIT", "handler", "Store", "Store.create", "Store.load", "Store.size", "Store.onChange",
                "Store.constructor", "render", "Utils", "Utils.clamp", "legacy"
            ]
        );
        assert_eq!(refs(&t, "Props"), 1);
        assert_eq!(refs(&t, "load"), 1);
    }

    #[test]
    fn javascript_jsx() {
        let src = "import React from 'react';\n\nexport function App() {\n  return (\n    <div>{ok && <p>Don't</p>}</div>\n  );\n}\n\nexport function Footer() {\n  return <footer />;\n}\n";
        let t = extract(src, Lang::JsTs);
        // The apostrophe in JSX text swallows a brace; the column-0 `export`
        // puts the tracking back.
        assert_eq!(names(&t), ["App", "Footer"]);
    }

    #[test]
    fn python() {
        let src = r#"
import os

MAX_SIZE = 10
_cache: dict = {}

@dataclass
class Config(Base):
    """A class.

    def not_a_method(self):
    """
    name: str = "x"

    def load(self, path):
        def inner():
            pass
        return helper(path)

    @property
    async def size(
        self,
    ) -> int:
        return 1

    class Nested:
        def deep(self): ...

def helper(path):
    return Config().load(path)

if TYPE_CHECKING:
    def typed() -> None: ...
"#;
        let t = extract(src, Lang::Python);
        assert_eq!(
            names(&t),
            ["MAX_SIZE", "_cache", "Config", "Config.load", "Config.size", "Config.Nested", "Nested.deep", "helper", "typed"]
        );
        let size = t.defs.iter().find(|d| d.name == "size").unwrap();
        assert_eq!(size.text, "async def size(…)");
        assert_eq!(refs(&t, "helper"), 1);
        assert_eq!(refs(&t, "load"), 1);
        assert_eq!(refs(&t, "not_a_method"), 0);
    }

    #[test]
    fn go() {
        let src = r#"
package server

import (
	"fmt"
)

type Handler interface {
	Serve(req *Request) error
	Close()
}

type Server struct {
	addr string
}

type (
	ID    string
	Alias = int
	Pair[T any] struct{ a, b T }
)

const (
	MaxConns = 10
	_        = 1
)

var ErrClosed = fmt.Errorf("closed {")

func New(addr string) *Server {
	s := &Server{addr: addr}
	return s
}

func (s *Server) Serve(req *Request) error {
	if s == nil { return ErrClosed }
	return nil
}
"#;
        let t = extract(src, Lang::Go);
        assert_eq!(
            names(&t),
            ["Handler", "Handler.Serve", "Handler.Close", "Server", "ID", "Alias", "Pair", "MaxConns", "ErrClosed", "New", "Serve"]
        );
        assert_eq!(t.defs.iter().find(|d| d.name == "New").unwrap().text, "func New(addr string) *Server");
        assert_eq!(refs(&t, "Server"), 3);
        assert_eq!(refs(&t, "ErrClosed"), 1);
    }
}

//! Everything that is wrong with a theme, at once and with where it is, for its
//! author: Settings › Appearance and `prism-devserver --check-theme`. What
//! installing refuses comes from `read_theme` (the same code); the rest here
//! doesn't stop a theme from being used. The words for each code are in
//! app/ui/js/i18n/check.js.

use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use super::{
    outside, read_source, read_theme, scope_css, url_at, Files, Refusals, COLOR_NAMES, MAX_GROUPS,
    SPACE,
};

include!(concat!(env!("OUT_DIR"), "/ui_vars.rs"));

const WORDS: &str = include_str!("../../../../app/ui/js/i18n/check.js");
const HOOKS: &str = include_str!("../../../../app/ui/js/theme-hooks.js");
const TOKENS: &str = include_str!("../../../../app/ui/styles/prism/v2-tokens.css");

/// A picture above this makes a theme slow to start (it is put into the CSS).
const BIG_PICTURE: usize = 1024 * 1024;
/// The accents Settings offers (js/theme-colors.js).
const ACCENTS: &[&str] = &[
    "#3b82f6", "#14b8a6", "#22c55e", "#f59e0b", "#f97316", "#ef4444", "#ec4899", "#8b5cf6",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
    Hint,
}
use Severity::{Error, Hint, Warning};

#[derive(Debug, Serialize)]
pub struct Finding {
    pub code: &'static str,
    pub severity: Severity,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub palette: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// What the words of the code are filled with.
    pub params: BTreeMap<&'static str, String>,
}

impl Finding {
    fn new(code: &'static str, severity: Severity) -> Self {
        Finding {
            code,
            severity,
            file: String::new(),
            line: None,
            palette: None,
            mode: None,
            params: BTreeMap::new(),
        }
    }
    fn at(mut self, file: &str, line: impl Into<Option<usize>>) -> Self {
        self.file = file.to_string();
        self.line = line.into();
        self
    }
    fn of(mut self, palette: &str, mode: &str) -> Self {
        self.palette = Some(palette.to_string());
        self.mode = Some(mode.to_string());
        self
    }
    fn with(mut self, key: &'static str, value: impl ToString) -> Self {
        self.params.insert(key, value.to_string());
        self
    }
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub findings: Vec<Finding>,
    pub errors: usize,
    pub warnings: usize,
    pub hints: usize,
    /// Colours only a browser can work out (`oklch()` and the like): their
    /// contrast isn't checked unless they are given resolved.
    pub uncomputed: BTreeSet<String>,
}

/// What the files look like now; another text when one changed.
pub fn stamp(dir: &Path) -> String {
    fn walk(dir: &Path, depth: usize, h: &mut DefaultHasher) {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .take(super::MAX_ENTRIES)
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            e.file_name().hash(h);
            // (A link is not followed.)
            let Ok(meta) = e.path().symlink_metadata() else {
                continue;
            };
            (meta.len(), meta.modified().ok()).hash(h);
            if meta.is_dir() && depth < super::MAX_DEPTH {
                walk(&e.path(), depth + 1, h);
            }
        }
    }
    let mut h = DefaultHasher::new();
    walk(dir, 0, &mut h);
    format!("{:x}", h.finish())
}

/// Checks the theme at `src`: a folder, a `.zip` or a `theme.json`. `installed`:
/// it is in the themes folder, so its name must be the theme's id. `resolved`:
/// colours as a browser shows them.
pub fn check(src: &Path, installed: bool, resolved: &BTreeMap<String, String>) -> Report {
    let mut out = Vec::new();
    let mut uncomputed = BTreeSet::new();
    let files = if installed
        && src
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink())
    {
        Err("the folder is a link; copy the theme here instead".into())
    } else if src.is_dir() && !src.join("theme.json").is_file() {
        // A folder without one: still look at what is there, unless it only wraps the theme.
        read_source(src).or_else(|_| super::read_folder(src))
    } else {
        read_source(src)
    };
    match files {
        Ok(files) => check_files(
            &files,
            installed
                .then(|| src.file_name().map(|n| n.to_string_lossy().into_owned()))
                .flatten(),
            resolved,
            &mut out,
            &mut uncomputed,
        ),
        Err(why) => out.push(Finding::new("unreadable", Error).with("detail", why)),
    }
    out.sort_by_key(|f| (f.severity, f.file.clone(), f.line));
    let count = |s| out.iter().filter(|f| f.severity == s).count();
    Report {
        errors: count(Error),
        warnings: count(Warning),
        hints: count(Hint),
        findings: out,
        uncomputed,
    }
}

struct Palette {
    n: usize,
    id: String,
    base: String,
    /// Mode → colour name → value.
    modes: BTreeMap<String, BTreeMap<String, String>>,
    styles: Vec<String>,
}

fn style_list(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|p| p.trim_start_matches("./").to_string())
        .collect()
}

fn check_files(
    files: &Files,
    folder: Option<String>,
    resolved: &BTreeMap<String, String>,
    out: &mut Vec<Finding>,
    uncomputed: &mut BTreeSet<String>,
) {
    for (rel, why) in &files.refused {
        out.push(
            Finding::new("file-refused", Error)
                .at(rel, None)
                .with("name", rel)
                .with("detail", why),
        );
    }
    let manifest = files
        .map
        .get("theme.json")
        .map(|b| String::from_utf8_lossy(b.strip_prefix(b"\xef\xbb\xbf").unwrap_or(b)).into_owned())
        .unwrap_or_default();
    let lines = json_lines(&manifest);
    let line = |path: &str| {
        let mut path = path;
        loop {
            if let Some(n) = lines.get(path) {
                return Some(*n);
            }
            path = path.rsplit_once('/')?.0;
        }
    };

    let mut bad = Refusals::default();
    let theme = read_theme(files, &mut bad);
    for r in &bad.0 {
        // What is wrong inside a style sheet is found line by line below.
        if r.code == "bad-styles"
            && !r.why.starts_with("theme.json:")
            && !r.why.contains("is listed in `styles`")
        {
            continue;
        }
        let at = if r.code == "bad-json" {
            r.name.parse().ok()
        } else {
            line(&r.at)
        };
        // A file refused above is not also missing.
        if r.code == "bad-styles"
            && files
                .refused
                .iter()
                .any(|(rel, _)| r.why.starts_with(rel.as_str()))
        {
            continue;
        }
        out.push(
            Finding::new(r.code, Error)
                .at("theme.json", at)
                .with("name", &r.name)
                .with("detail", &r.why),
        );
    }

    let v: Value = serde_json::from_str(&manifest).unwrap_or(Value::Null);
    let id = theme
        .as_ref()
        .and_then(|t| t["id"].as_str())
        .unwrap_or("theme")
        .to_string();
    if let (Some(folder), Some(_)) = (&folder, v.get("id").and_then(Value::as_str)) {
        if *folder != id && !bad.0.iter().any(|r| r.at == "id") {
            out.push(
                Finding::new("folder-name", Error)
                    .at("theme.json", line("id"))
                    .with("name", folder)
                    .with("id", &id),
            );
        }
    }

    // Each palette's colours that are written right (the others are told above).
    let base = v["base"].as_str().unwrap_or("obsidian");
    let mut palettes = Vec::new();
    for (n, p) in v["palettes"].as_array().into_iter().flatten().enumerate() {
        let mut modes = BTreeMap::new();
        for mode in ["dark", "light"] {
            if let Some(m) = p.get(mode).filter(|m| m.is_object()) {
                let colors = m["colors"].as_object().into_iter().flatten();
                let colors = colors.filter(|(k, v)| {
                    COLOR_NAMES.contains(&k.as_str())
                        && v.as_str().is_some_and(|v| {
                            super::is_color(v.trim()) || super::is_radius(v.trim())
                        })
                });
                modes.insert(
                    mode.to_string(),
                    colors
                        .map(|(k, v)| {
                            (k.clone(), v.as_str().unwrap_or_default().trim().to_string())
                        })
                        .collect(),
                );
                swatch(
                    m,
                    n,
                    p["id"].as_str().unwrap_or_default(),
                    mode,
                    resolved,
                    &line,
                    out,
                );
            }
        }
        let pid = p["id"].as_str().unwrap_or("palette").to_string();
        if modes.len() == 1 {
            let only = modes.keys().next().cloned().unwrap_or_default();
            out.push(
                Finding::new("one-mode", Hint)
                    .at("theme.json", line(&format!("palettes/{n}")))
                    .of(&pid, &only),
            );
        }
        language(&p["name"], &format!("palettes/{n}/name"), &line, out);
        let base = p["base"].as_str().unwrap_or(base);
        let base = if base == "warm" { "warm" } else { "obsidian" };
        palettes.push(Palette {
            n,
            id: pid,
            base: base.to_string(),
            modes,
            styles: style_list(p.get("styles")),
        });
    }
    language(&v["name"], "name", &line, out);

    let shared = style_list(v.get("styles"));
    let sheets = check_css(files, &id, &shared, &palettes, out);
    for p in &palettes {
        contrast_checks(p, &shared, &sheets, resolved, &line, out, uncomputed);
    }

    // Files nothing uses, and pictures that weigh a lot.
    let pictures: Vec<String> = ["icons", "logos"]
        .iter()
        .filter_map(|k| v[*k].as_object())
        .flat_map(|m| m.values())
        .chain([&v["home"]])
        .filter_map(Value::as_str)
        .map(|p| p.trim_start_matches("./").to_string())
        .collect();
    let used: BTreeSet<&String> = shared
        .iter()
        .chain(&pictures)
        .chain(palettes.iter().flat_map(|p| &p.styles))
        .chain(sheets.values().flat_map(|s| &s.urls))
        .collect();
    for (rel, data) in &files.map {
        if rel != "theme.json" && !used.contains(rel) {
            out.push(
                Finding::new("unused-file", Warning)
                    .at(rel, None)
                    .with("name", rel),
            );
        }
        if !rel.ends_with(".css")
            && !rel.ends_with(".woff2")
            && !rel.ends_with(".json")
            && data.len() > BIG_PICTURE
        {
            out.push(
                Finding::new("large-picture", Warning)
                    .at(rel, None)
                    .with("name", rel)
                    .with("size", format!("{:.1} MB", data.len() as f64 / 1048576.0)),
            );
        }
    }
    for note in theme
        .iter()
        .flat_map(|t| t["notices"].as_array().into_iter().flatten())
    {
        match note.as_str() {
            Some("scripts") => out.push(Finding::new("ignored-scripts", Warning)),
            Some("parts") => {
                out.push(Finding::new("ignored-parts", Warning).at("theme.json", line("parts")))
            }
            _ => {}
        }
    }
    // Installing and checking must agree on whether the theme can be used.
    if !out.iter().any(|f| f.severity == Error) {
        if let Err(why) = super::load(files) {
            out.push(Finding::new("unreadable", Error).with("detail", why));
        }
    }
}

fn language(
    name: &Value,
    path: &str,
    line: &dyn Fn(&str) -> Option<usize>,
    out: &mut Vec<Finding>,
) {
    let Some(map) = name.as_object().filter(|m| !m.is_empty()) else {
        return;
    };
    for lang in ["zh-TW", "en"] {
        if !map.contains_key(lang) {
            out.push(
                Finding::new("missing-language", Warning)
                    .at("theme.json", line(path))
                    .with("lang", lang)
                    .with(
                        "name",
                        map.values().find_map(Value::as_str).unwrap_or_default(),
                    ),
            );
        }
    }
}

/// A card that promises other colours than the theme has.
fn swatch(
    m: &Value,
    n: usize,
    palette: &str,
    mode: &str,
    resolved: &BTreeMap<String, String>,
    line: &dyn Fn(&str) -> Option<usize>,
    out: &mut Vec<Finding>,
) {
    let none = BTreeMap::new();
    for (i, name) in [(0, "background"), (2, "accent")] {
        let pair = (m["swatch"][i].as_str(), m["colors"][name].as_str());
        let (Some(card), Some(real)) = pair else {
            continue;
        };
        let (Some(a), Some(b)) = (
            eval(card, &none, resolved, 0),
            eval(real, &none, resolved, 0),
        ) else {
            continue;
        };
        if (0..3).any(|c| (a[c] - b[c]).abs() > 24.0) {
            let at = line(&format!("palettes/{n}/{mode}/swatch"));
            out.push(
                Finding::new("swatch-mismatch", Warning)
                    .at("theme.json", at)
                    .of(palette, mode)
                    .with("name", name)
                    .with("value", card)
                    .with("real", real),
            );
        }
    }
}

/// The line of every value in a JSON text, by its path (`palettes/0/dark`).
fn json_lines(text: &str) -> BTreeMap<String, usize> {
    struct Frame {
        path: String,
        array: Option<usize>,
    }
    let mut out = BTreeMap::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut key: Option<String> = None;
    let mut line = 1;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let value_path = |stack: &[Frame], key: &Option<String>| match stack.last() {
            None => String::new(),
            Some(f) => {
                let k = f
                    .array
                    .map(|i| i.to_string())
                    .or_else(|| key.clone())
                    .unwrap_or_default();
                if f.path.is_empty() {
                    k
                } else {
                    format!("{}/{k}", f.path)
                }
            }
        };
        match c {
            '\n' => line += 1,
            '"' => {
                let mut s = String::new();
                while let Some(c) = chars.next() {
                    match c {
                        '\\' => s.extend(chars.next()),
                        '"' => break,
                        c => s.push(c),
                    }
                }
                // A key (followed by `:`), or a text value.
                while chars.peek().is_some_and(|c| c.is_whitespace()) {
                    line += usize::from(chars.next() == Some('\n'));
                }
                if chars.peek() == Some(&':') {
                    key = Some(s);
                } else {
                    out.insert(value_path(&stack, &key), line);
                }
            }
            '{' | '[' => {
                let path = value_path(&stack, &key);
                out.insert(path.clone(), line);
                stack.push(Frame {
                    path,
                    array: (c == '[').then_some(0),
                });
            }
            '}' | ']' => {
                stack.pop();
            }
            ',' => {
                if let Some(Frame { array: Some(i), .. }) = stack.last_mut() {
                    *i += 1;
                }
            }
            c if c == '-' || c.is_ascii_alphanumeric() => {
                out.entry(value_path(&stack, &key)).or_insert(line);
            }
            _ => {}
        }
    }
    out
}

// ── CSS ─────────────────────────────────────────────────────────────────────

struct Rule {
    selectors: Vec<String>,
    line: usize,
    /// Property, value, line.
    decls: Vec<(String, String, usize)>,
}

#[derive(Default)]
struct Sheet {
    rules: Vec<Rule>,
    /// What `@keyframes` and `@font-face` call themselves.
    names: Vec<(&'static str, String, usize)>,
    /// Refused: line and why.
    errors: Vec<(usize, String)>,
    reduced_motion: bool,
    urls: Vec<String>,
}

/// The CSS with comments blanked; lines stay where they were.
fn uncomment(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut chars = css.chars().peekable();
    let mut quote = None;
    while let Some(c) = chars.next() {
        if let Some(q) = quote {
            out.push(c);
            if c == '\\' {
                out.extend(chars.next());
            } else if c == q || c == '\n' {
                quote = None;
            }
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut last = ' ';
            for c in chars.by_ref() {
                if c == '\n' {
                    out.push('\n');
                } else if last == '*' && c == '/' {
                    break;
                }
                last = c;
            }
            out.push(' ');
        } else {
            if c == '"' || c == '\'' {
                quote = Some(c);
            }
            out.push(c);
        }
    }
    out
}

/// Where the `{` at the start of `s` is closed.
fn closing(s: &str) -> Option<usize> {
    let mut depth = 0;
    outside(s, "{}")
        .find(|&(_, c)| {
            depth += if c == '{' { 1 } else { -1 };
            depth == 0
        })
        .map(|(i, _)| i)
}

fn split<'a>(s: &'a str, at: &'static str) -> impl Iterator<Item = (usize, &'a str)> {
    let mut from = 0;
    let ends: Vec<usize> = outside(s, at).map(|(i, _)| i).chain([s.len()]).collect();
    ends.into_iter().map(move |to| {
        let start = from;
        from = to + 1;
        (start, &s[start..to])
    })
}

/// Refuses a piece of CSS as installing would.
type Alone<'a> = &'a dyn Fn(&str) -> Result<String, String>;

/// `alone` refuses a piece of CSS as installing would (None: don't ask).
/// `depth`: how many groups it is in; as many are followed as installing allows.
fn parse(text: &str, mut line: usize, depth: usize, alone: Option<Alone>, sheet: &mut Sheet) {
    let lines = |s: &str| s.matches('\n').count();
    let mut s = text;
    loop {
        let skipped = s.len()
            - s.trim_start_matches(|c| SPACE.contains(&c) || c == ';')
                .len();
        line += lines(&s[..skipped]);
        s = &s[skipped..];
        if s.is_empty() {
            return;
        }
        let refused = |piece: &str, sheet: &mut Sheet| {
            if let Some(Err(why)) = alone.map(|f| f(piece)) {
                sheet.errors.push((line, why));
            }
        };
        let Some((start, c)) = outside(s, "{;").next() else {
            return refused(s, sheet);
        };
        if c == ';' {
            refused(&s[..=start], sheet);
            line += lines(&s[..=start]);
            s = &s[start + 1..];
            continue;
        }
        let Some(end) = closing(&s[start..]) else {
            return refused(s, sheet);
        };
        let (prelude, body) = (s[..start].trim(), &s[start + 1..start + end]);
        let whole = &s[..start + end + 1];
        let inside = line + lines(&s[..=start]);
        let word = prelude.strip_prefix('@').map(|a| {
            a.chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect::<String>()
                .to_ascii_lowercase()
        });
        match word.as_deref() {
            Some("media" | "supports" | "container" | "starting-style") if depth < MAX_GROUPS => {
                sheet.reduced_motion |= prelude.contains("prefers-reduced-motion");
                parse(body, inside, depth + 1, alone, sheet);
            }
            Some("keyframes" | "-webkit-keyframes") => {
                refused(whole, sheet);
                if let Some(name) = prelude.split_whitespace().nth(1) {
                    sheet.names.push((
                        "@keyframes",
                        name.trim_matches(['"', '\'']).to_string(),
                        line,
                    ));
                }
            }
            Some("font-face") => {
                refused(whole, sheet);
                if let Some(family) = declarations(body, inside)
                    .into_iter()
                    .find(|d| d.0 == "font-family")
                {
                    sheet.names.push((
                        "@font-face",
                        family.1.trim_matches(['"', '\'']).to_string(),
                        family.2,
                    ));
                }
            }
            Some(_) => refused(whole, sheet),
            None => {
                refused(whole, sheet);
                let selectors = split(prelude, ",")
                    .map(|(_, s)| s.trim().to_string())
                    .collect();
                sheet.rules.push(Rule {
                    selectors,
                    line,
                    decls: declarations(body, inside),
                });
            }
        }
        line += lines(&s[..start + end + 1]);
        s = &s[start + end + 1..];
    }
}

fn declarations(body: &str, line: usize) -> Vec<(String, String, usize)> {
    split(body, ";")
        .filter_map(|(at, d)| {
            let (prop, value) = d.split_once(':')?;
            let line = line
                + body[..at + d.len() - d.trim_start().len()]
                    .matches('\n')
                    .count();
            let prop = prop.trim();
            let prop = if prop.starts_with("--") {
                prop.to_string()
            } else {
                prop.to_ascii_lowercase()
            };
            Some((prop, value.trim().to_string(), line))
        })
        .collect()
}

/// The files `url()`s name, as paths in the theme.
fn urls(text: &str, folder: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    for i in 0..chars.len().saturating_sub(3) {
        if chars[i..i + 4]
            .iter()
            .collect::<String>()
            .eq_ignore_ascii_case("url(")
        {
            let Ok((path, _)) = url_at(&chars, i + 4) else {
                continue;
            };
            let mut parts: Vec<&str> = folder.split('/').filter(|p| !p.is_empty()).collect();
            for p in path.split('/') {
                match p {
                    "" | "." => {}
                    ".." => {
                        parts.pop();
                    }
                    p => parts.push(p),
                }
            }
            out.push(parts.join("/"));
        }
    }
    out
}

/// PLACES of js/theme-hooks.js: name and selector.
fn places() -> Vec<(&'static str, &'static str)> {
    let table = HOOKS
        .split("export const PLACES = [")
        .nth(1)
        .and_then(|s| s.split("\n];").next())
        .unwrap_or_default();
    table
        .lines()
        .filter_map(|l| {
            l.trim()
                .strip_prefix("['")?
                .strip_suffix("'],")?
                .split_once("', '")
        })
        .collect()
}

fn distance(a: &str, b: &str) -> usize {
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.bytes().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, y) in b.bytes().enumerate() {
            let next = (diagonal + usize::from(x != y))
                .min(row[j] + 1)
                .min(row[j + 1] + 1);
            diagonal = row[j + 1];
            row[j + 1] = next;
        }
    }
    row[b.len()]
}

/// The `.class` and `#id` names a selector asks for.
fn own_names(selector: &str) -> Vec<(char, String)> {
    let mut out = Vec::new();
    let (mut quote, mut depth) = (None, 0);
    let mut chars = selector.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) => quote = (c != q).then_some(q),
            (None, '"' | '\'') => quote = Some(c),
            (None, '[') => depth += 1,
            (None, ']') => depth -= 1,
            (None, '.' | '#') if depth == 0 => {
                let mut name = String::new();
                while chars
                    .peek()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                {
                    name.extend(chars.next());
                }
                if name.starts_with(|c: char| !c.is_ascii_digit()) {
                    out.push((c, name));
                }
            }
            _ => {}
        }
    }
    out
}

/// The values a selector asks of `[attr="…"]`.
fn asks<'a>(selector: &'a str, attr: &str) -> impl Iterator<Item = &'a str> {
    let start = format!("[{attr}=");
    let mut out = Vec::new();
    for (i, _) in selector.match_indices(&start) {
        if let Some(end) = selector[i + start.len()..].find(']') {
            out.push(selector[i + start.len()..i + start.len() + end].trim_matches(['"', '\'']));
        }
    }
    out.into_iter()
}

/// Rows of words, whose height must be able to grow with the text.
const TEXT_ROWS: &[&str] = &[
    "nav-item",
    "conversation-row",
    "project-row",
    "group-row",
    "settings-row",
    "settings-nav-item",
    "list-row",
    "button",
    "chip",
    "badge",
    "host-row",
    "skill-row",
    "job-row",
    "agent-row",
    "handoff-row",
    "feed-row",
];

fn check_css(
    files: &Files,
    id: &str,
    shared: &[String],
    palettes: &[Palette],
    out: &mut Vec<Finding>,
) -> BTreeMap<String, Sheet> {
    let listed: BTreeSet<&String> = shared
        .iter()
        .chain(palettes.iter().flat_map(|p| &p.styles))
        .collect();
    let scope = format!("#stage[data-palette=\"user-{id}\"]");
    let mut sheets = BTreeMap::new();
    for path in listed {
        let Some(data) = files.map.get(path) else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(data) else {
            out.push(
                Finding::new("css-refused", Error)
                    .at(path, None)
                    .with("detail", "not UTF-8 text"),
            );
            continue;
        };
        let text = text.trim_start_matches('\u{feff}');
        let folder = path.rsplit_once('/').map(|(d, _)| d).unwrap_or_default();
        let clean = uncomment(text);
        let mut sheet = Sheet {
            urls: urls(&clean, folder),
            ..Sheet::default()
        };
        let alone = |piece: &str| scope_css(piece, &scope, folder, &files.map);
        parse(&clean, 1, 0, Some(&alone), &mut sheet);
        // What a piece can't show: the whole file, as installing reads it.
        if sheet.errors.is_empty() {
            if let Err(why) = alone(text) {
                sheet.errors.push((1, why));
            }
        }
        for (line, why) in &sheet.errors {
            out.push(
                Finding::new("css-refused", Error)
                    .at(path, *line)
                    .with("detail", why),
            );
        }
        sheets.insert(path.clone(), sheet);
    }

    let places = places();
    let own_vars: BTreeSet<&str> = sheets
        .values()
        .flat_map(|s| &s.rules)
        .flat_map(|r| &r.decls)
        .filter_map(|d| d.0.strip_prefix("--"))
        .collect();
    let read_vars: BTreeSet<String> = sheets
        .values()
        .flat_map(|s| &s.rules)
        .flat_map(|r| &r.decls)
        .flat_map(|d| var_uses(&d.1).into_iter().map(|u| u.0))
        .collect();
    let reduced = sheets.values().any(|s| s.reduced_motion);
    let mut moves: Option<(String, usize)> = None;
    for (path, sheet) in &sheets {
        // The palettes a file is used with.
        let with: Vec<&Palette> = palettes
            .iter()
            .filter(|p| shared.contains(path) || p.styles.contains(path))
            .collect();
        // One finding per name and file, at its first line.
        let mut seen = BTreeSet::new();
        let mut once = |code: &'static str, name: &str| seen.insert((code, name.to_string()));
        let mut important = (0, 0);
        for (what, name, line) in &sheet.names {
            if !name
                .to_ascii_lowercase()
                .starts_with(&id.to_ascii_lowercase())
                && once("unprefixed-name", name)
            {
                out.push(
                    Finding::new("unprefixed-name", Warning)
                        .at(path, *line)
                        .with("kind", what)
                        .with("name", name)
                        .with("id", id),
                );
            }
        }
        for rule in &sheet.rules {
            for selector in &rule.selectors {
                for name in asks(selector, "data-ui") {
                    if !places.iter().any(|p| p.0 == name) && once("unknown-place", name) {
                        let near = places
                            .iter()
                            .map(|p| (distance(name, p.0), p.0))
                            .min()
                            .unwrap_or_default()
                            .1;
                        out.push(
                            Finding::new("unknown-place", Warning)
                                .at(path, rule.line)
                                .with("name", name)
                                .with("near", near),
                        );
                    }
                }
                for (sign, name) in own_names(selector) {
                    let full = format!("{sign}{name}");
                    if name == "true-black" || name == "stage" || !once("private-class", &full) {
                        continue;
                    }
                    let place = places
                        .iter()
                        .find(|p| p.1.split(", ").any(|s| s == full))
                        .map(|p| p.0);
                    let f = match place {
                        Some(ui) => Finding::new("private-class", Warning)
                            .with("ui", format!("[data-ui=\"{ui}\"]")),
                        None => Finding::new("private-class", Hint).with("ui", "—"),
                    };
                    out.push(f.at(path, rule.line).with("name", full));
                }
                let never = asks(selector, "data-style")
                    .find(|v| !with.iter().any(|p| p.id == *v))
                    .map(|v| format!("data-style=\"{v}\""))
                    .or_else(|| {
                        asks(selector, "data-theme")
                            .find(|v| !with.iter().any(|p| p.modes.contains_key(*v)))
                            .map(|v| format!("data-theme=\"{v}\""))
                    })
                    .or_else(|| {
                        asks(selector, "data-palette")
                            .find(|v| *v != format!("user-{id}"))
                            .map(|v| format!("data-palette=\"{v}\""))
                    });
                if let Some(never) = never.filter(|_| !selector.contains(":not(")) {
                    if once("never-matches", &never) {
                        out.push(
                            Finding::new("never-matches", Warning)
                                .at(path, rule.line)
                                .with("name", never),
                        );
                    }
                }
            }
            let row = rule.selectors.iter().find_map(|s| {
                let last = asks(s, "data-ui").last()?;
                let tail = &s[s.rfind("data-ui")?..];
                (TEXT_ROWS.contains(&last) && !tail.contains([' ', '>'])).then_some(last)
            });
            for (prop, value, line) in &rule.decls {
                let bare = value.trim_end_matches("!important").trim();
                if value.ends_with("!important") {
                    important = (
                        important.0 + 1,
                        if important.0 == 0 { *line } else { important.1 },
                    );
                }
                if (prop == "animation" || prop == "animation-name")
                    && bare != "none"
                    && moves.is_none()
                {
                    moves = Some((path.clone(), *line));
                }
                if prop == "height"
                    && bare
                        .strip_suffix("px")
                        .is_some_and(|n| n.parse::<f64>().is_ok_and(|n| n > 0.0 && n <= 64.0))
                {
                    if let Some(row) = row {
                        out.push(
                            Finding::new("fixed-height", Hint)
                                .at(path, *line)
                                .with("name", row)
                                .with("value", bare),
                        );
                    }
                }
                for (name, fallback) in var_uses(value) {
                    let known = UI_SETS.contains(&name.as_str())
                        || own_vars.contains(name.as_str())
                        || UI_READS.contains(&name.as_str());
                    if !known && !fallback && once("unknown-variable", &name) {
                        out.push(
                            Finding::new("unknown-variable", Warning)
                                .at(path, *line)
                                .with("name", format!("--{name}")),
                        );
                    }
                }
                if let Some(name) = prop.strip_prefix("--") {
                    let read = UI_READS.contains(&name)
                        || UI_SETS.contains(&name)
                        || read_vars.contains(name);
                    if !read && once("unused-variable", name) {
                        out.push(
                            Finding::new("unused-variable", Hint)
                                .at(path, *line)
                                .with("name", prop),
                        );
                    }
                }
            }
        }
        if important.0 > 0 {
            out.push(
                Finding::new("important", Hint)
                    .at(path, important.1)
                    .with("count", important.0),
            );
        }
    }
    if let Some((path, line)) = moves.filter(|_| !reduced) {
        out.push(Finding::new("no-reduced-motion", Warning).at(&path, line));
    }
    sheets
}

/// The variables a value reads: name, and whether it says what to use without it.
fn var_uses(value: &str) -> Vec<(String, bool)> {
    value
        .match_indices("var(")
        .filter_map(|(i, _)| {
            let rest = value[i + 4..].trim_start().strip_prefix("--")?;
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            let fallback = rest[name.len()..].trim_start().starts_with(',');
            Some((name, fallback))
        })
        .collect()
}

// ── Colours ─────────────────────────────────────────────────────────────────

type Rgba = [f64; 4];

const NAMED: &[(&str, u32)] = &[
    ("black", 0x000000),
    ("white", 0xffffff),
    ("red", 0xff0000),
    ("lime", 0x00ff00),
    ("blue", 0x0000ff),
    ("yellow", 0xffff00),
    ("aqua", 0x00ffff),
    ("cyan", 0x00ffff),
    ("fuchsia", 0xff00ff),
    ("magenta", 0xff00ff),
    ("silver", 0xc0c0c0),
    ("gray", 0x808080),
    ("grey", 0x808080),
    ("maroon", 0x800000),
    ("olive", 0x808000),
    ("green", 0x008000),
    ("purple", 0x800080),
    ("teal", 0x008080),
    ("navy", 0x000080),
    ("orange", 0xffa500),
];

fn hex(h: &str) -> Option<Rgba> {
    let long: String = if h.len() < 5 {
        h.chars().flat_map(|c| [c, c]).collect()
    } else {
        h.to_string()
    };
    if !matches!(long.len(), 6 | 8) || !long.is_ascii() {
        return None;
    }
    let byte = |i: usize| u8::from_str_radix(&long[i..i + 2], 16).ok().map(f64::from);
    Some([
        byte(0)?,
        byte(2)?,
        byte(4)?,
        if long.len() == 8 {
            byte(6)? / 255.0
        } else {
            1.0
        },
    ])
}

/// The parts of `s` between the commas that are outside brackets.
fn args(s: &str) -> Vec<&str> {
    split(s, ",").map(|(_, a)| a.trim()).collect()
}

/// A colour as sRGB: hex, a basic name, rgb(), hsl(), var() and color-mix() in
/// sRGB, which is what Prism's variables are made of. None: only a browser can say.
fn eval(
    value: &str,
    vars: &BTreeMap<String, String>,
    resolved: &BTreeMap<String, String>,
    depth: usize,
) -> Option<Rgba> {
    let v = value.trim().trim_end_matches("!important").trim();
    if depth > 24 {
        return None;
    }
    if let Some(shown) = resolved.get(v) {
        return hex(shown.strip_prefix('#')?);
    }
    if let Some(h) = v.strip_prefix('#') {
        return hex(h);
    }
    let lower = v.to_ascii_lowercase();
    if lower == "transparent" {
        return Some([0.0; 4]);
    }
    if let Some((_, n)) = NAMED.iter().find(|(name, _)| *name == lower) {
        return hex(&format!("{n:06x}"));
    }
    let (function, rest) = v.split_once('(')?;
    let inner = rest.strip_suffix(')')?;
    match function.to_ascii_lowercase().as_str() {
        "var" => {
            let a = args(inner);
            match vars.get(a.first()?.strip_prefix("--")?) {
                Some(to) => eval(to, vars, resolved, depth + 1),
                None => eval(a.get(1)?, vars, resolved, depth + 1),
            }
        }
        "color-mix" => {
            let a = args(inner);
            if a.len() != 3 || !a[0].eq_ignore_ascii_case("in srgb") {
                return None;
            }
            let part = |s: &str| {
                let (color, share) = match s
                    .rsplit_once(' ')
                    .and_then(|(c, p)| Some((c, p.strip_suffix('%')?.parse::<f64>().ok()?)))
                {
                    Some((c, p)) => (c, Some(p / 100.0)),
                    None => (s, None),
                };
                Some((eval(color, vars, resolved, depth + 1)?, share))
            };
            let ((x, p), (y, q)) = (part(a[1])?, part(a[2])?);
            let (p, q) = match (p, q) {
                (Some(p), Some(q)) => (p, q),
                (Some(p), None) => (p, 1.0 - p),
                (None, Some(q)) => (1.0 - q, q),
                (None, None) => (0.5, 0.5),
            };
            let sum = p + q;
            if sum <= 0.0 {
                return None;
            }
            let (p, q, scale) = (p / sum, q / sum, sum.min(1.0));
            let alpha = x[3] * p + y[3] * q;
            let mut out = [0.0, 0.0, 0.0, alpha * scale];
            if alpha > 0.0 {
                for i in 0..3 {
                    out[i] = (x[i] * x[3] * p + y[i] * y[3] * q) / alpha;
                }
            }
            Some(out)
        }
        f @ ("rgb" | "rgba" | "hsl" | "hsla") => {
            let parts: Vec<&str> = inner
                .split([' ', ',', '/'])
                .filter(|p| !p.is_empty())
                .collect();
            if !(3..=4).contains(&parts.len()) {
                return None;
            }
            let num = |s: &str, full: f64| match s.strip_suffix('%') {
                Some(p) => p.parse::<f64>().ok().map(|p| p / 100.0 * full),
                None => s.trim_end_matches("deg").parse::<f64>().ok(),
            };
            let alpha = parts
                .get(3)
                .map_or(Some(1.0), |a| num(a, 1.0))?
                .clamp(0.0, 1.0);
            if f.starts_with("rgb") {
                Some([
                    num(parts[0], 255.0)?.clamp(0.0, 255.0),
                    num(parts[1], 255.0)?.clamp(0.0, 255.0),
                    num(parts[2], 255.0)?.clamp(0.0, 255.0),
                    alpha,
                ])
            } else {
                let h = num(parts[0], 360.0)?.rem_euclid(360.0) / 30.0;
                let (s, l) = (
                    (num(parts[1], 100.0)? / 100.0).clamp(0.0, 1.0),
                    (num(parts[2], 100.0)? / 100.0).clamp(0.0, 1.0),
                );
                let channel = |n: f64| {
                    let k = (n + h) % 12.0;
                    (l - s * l.min(1.0 - l) * (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0)) * 255.0
                };
                Some([channel(0.0), channel(8.0), channel(4.0), alpha])
            }
        }
        _ => None,
    }
}

fn over(top: Rgba, under: Rgba) -> Rgba {
    let a = top[3];
    [
        top[0] * a + under[0] * (1.0 - a),
        top[1] * a + under[1] * (1.0 - a),
        top[2] * a + under[2] * (1.0 - a),
        1.0,
    ]
}

fn luminance(c: Rgba) -> f64 {
    let part = |x: f64| {
        let x = x / 255.0;
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * part(c[0]) + 0.7152 * part(c[1]) + 0.0722 * part(c[2])
}

fn ratio(a: Rgba, b: Rgba) -> f64 {
    let (x, y) = (luminance(a), luminance(b));
    (x.max(y) + 0.05) / (x.min(y) + 0.05)
}

fn hex_of(c: Rgba) -> String {
    format!(
        "#{:02x}{:02x}{:02x}",
        c[0].round() as u8,
        c[1].round() as u8,
        c[2].round() as u8
    )
}

fn ink_on(c: Rgba) -> &'static str {
    let near_black = [17.0, 17.0, 20.0, 1.0];
    if ratio(c, [255.0, 255.0, 255.0, 1.0]) >= ratio(c, near_black) {
        "#ffffff"
    } else {
        "#111114"
    }
}

/// The nearest colour toward white or black that reads on all of `bgs`.
fn readable(c: Rgba, bgs: &[Rgba], need: f64) -> Option<String> {
    let dark = bgs.iter().map(|b| luminance(*b)).sum::<f64>() / (bgs.len().max(1) as f64) < 0.18;
    for to in if dark { [255.0, 0.0] } else { [0.0, 255.0] } {
        for step in 0..=50 {
            let share = f64::from(step) / 50.0;
            let out = [
                c[0] + (to - c[0]) * share,
                c[1] + (to - c[1]) * share,
                c[2] + (to - c[2]) * share,
                1.0,
            ];
            let shown = hex(&hex_of(out)[1..])?;
            if bgs.iter().all(|bg| ratio(shown, *bg) >= need) {
                return Some(hex_of(shown));
            }
        }
    }
    None
}

/// A theme's colour names → the variables they set (COLORS of js/user-themes.js).
const SETS: &[(&str, &[&str])] = &[
    ("background", &["background", "content"]),
    ("sidebar", &["sidebar"]),
    ("surface", &["surface-1", "card"]),
    ("surfaceRaised", &["surface-2"]),
    ("surfaceStrong", &["surface-3"]),
    ("text", &["foreground"]),
    ("textSecondary", &["secondary-foreground"]),
    ("textMuted", &["muted-foreground"]),
    ("placeholder", &["placeholder"]),
    ("accent", &["primary"]),
    ("onAccent", &["primary-foreground"]),
    ("link", &["link"]),
    ("success", &["success"]),
    ("warning", &["warning"]),
    ("danger", &["danger"]),
    ("border", &["border"]),
    ("code", &["code-bg"]),
    ("codeHeader", &["code-header-bg"]),
    ("userBubble", &["user-bubble-bg"]),
    ("composer", &["composer-bg"]),
    ("popover", &["popover-bg", "ag-cs-popover-bg"]),
    ("backdrop", &["scrim"]),
    ("radius", &["ag-v2-radius"]),
    ("glow", &["glow-1"]),
    ("glow2", &["glow-2"]),
    ("syntaxKeyword", &["tk-k"]),
    ("syntaxString", &["tk-s"]),
    ("syntaxNumber", &["tk-n"]),
    ("syntaxFunction", &["tk-f"]),
    ("syntaxType", &["tk-t"]),
    ("syntaxComment", &["tk-c"]),
];

/// What follows from the colours given (derived() of js/theme-colors.js, as far
/// as text is concerned).
fn derived(colors: &BTreeMap<String, String>, dark: bool) -> Vec<(&'static str, String)> {
    let mix = |a: &str, b: &str, share: u8| format!("color-mix(in srgb, {a}, {b} {share}%)");
    let tint = |c: &str, share: u8| format!("color-mix(in srgb, {c} {share}%, transparent)");
    let (bg, fg) = ("var(--background)", "var(--foreground)");
    let has = |names: &[&str]| names.iter().any(|n| colors.contains_key(*n));
    let mut out: Vec<(&str, String)> = Vec::new();
    if has(&["background", "text"]) {
        out.extend([
            (
                "sidebar",
                if dark {
                    mix(bg, "#000", 30)
                } else {
                    mix(bg, fg, 5)
                },
            ),
            (
                "surface-1",
                if dark {
                    mix(bg, fg, 4)
                } else {
                    mix(bg, "#fff", 70)
                },
            ),
            (
                "surface-2",
                if dark { mix(bg, fg, 7) } else { mix(bg, fg, 3) },
            ),
            (
                "surface-3",
                if dark {
                    mix(bg, fg, 11)
                } else {
                    mix(bg, fg, 8)
                },
            ),
            ("secondary-foreground", mix(bg, fg, 80)),
            ("muted-foreground", mix(bg, fg, 64)),
            ("placeholder", mix(bg, fg, 46)),
            (
                "code-bg",
                if dark {
                    mix(bg, "#000", 30)
                } else {
                    mix(bg, fg, 5)
                },
            ),
            ("user-bubble-bg", tint(fg, 6)),
        ]);
    } else if has(&["surface"]) {
        out.extend([
            ("surface-2", mix("var(--surface-1)", fg, 4)),
            ("surface-3", mix("var(--surface-1)", fg, 8)),
        ]);
    }
    if has(&["background", "text", "surface", "surfaceRaised", "sidebar"]) {
        out.push(("composer-bg", "var(--surface-1)".into()));
        out.push((
            "popover-bg",
            tint(
                if dark {
                    "var(--surface-2)"
                } else {
                    "var(--surface-1)"
                },
                96,
            ),
        ));
    }
    if has(&["accent"]) {
        out.push(("link", mix("var(--primary)", fg, 18)));
    }
    out
}

/// Text colours a theme that sets backgrounds may leave out, the ratio they are
/// brought to, and whether they move toward the text colour (else black or white).
const LEGIBLE: &[(&str, f64, bool)] = &[
    ("secondary-foreground", 4.5, true),
    ("muted-foreground", 4.5, true),
    ("placeholder", 3.0, true),
    ("link", 4.5, false),
    ("success", 4.5, false),
    ("warning", 4.5, false),
    ("danger", 4.5, false),
];
const GROUNDS: &[&str] = &[
    "background",
    "sidebar",
    "surface-1",
    "surface-2",
    "code-bg",
    "composer-bg",
    "popover-bg",
    "user-bubble-bg",
];

/// legible() of js/user-themes.js: the text colours the theme didn't choose,
/// readable on its own backgrounds.
fn legible(
    vars: &mut BTreeMap<String, String>,
    colors: &BTreeMap<String, String>,
    resolved: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut made = BTreeMap::new();
    let sets_ground = [
        "background",
        "text",
        "surface",
        "surfaceRaised",
        "surfaceStrong",
        "code",
        "codeHeader",
        "composer",
        "popover",
        "userBubble",
    ];
    if !sets_ground.iter().any(|n| colors.contains_key(*n)) {
        return made;
    }
    let get = |vars: &BTreeMap<String, String>, name: &str| {
        vars.get(name).and_then(|v| eval(v, vars, resolved, 0))
    };
    let (Some(bg), Some(fg)) = (get(vars, "background"), get(vars, "foreground")) else {
        return made;
    };
    let grounds: Vec<Rgba> = GROUNDS
        .iter()
        .filter_map(|g| get(vars, g))
        .map(|c| over(c, bg))
        .collect();
    let dark = ratio(bg, [255.0, 255.0, 255.0, 1.0]) > 1.05 / 0.23;
    let far = if dark { 255.0 } else { 0.0 };
    for &(name, least, grey) in LEGIBLE {
        if colors
            .keys()
            .any(|c| SETS.iter().any(|s| s.0 == c && s.1.contains(&name)))
        {
            continue;
        }
        let Some(start) = get(vars, name).map(|c| over(c, bg)) else {
            continue;
        };
        let to = if grey {
            over(fg, bg)
        } else {
            [far, far, far, 1.0]
        };
        let worst = |c: Rgba| {
            grounds
                .iter()
                .map(|&g| ratio(c, g))
                .fold(f64::MAX, f64::min)
        };
        let mut now = start;
        for step in 1..=20 {
            if worst(now) >= least {
                break;
            }
            let share = f64::from(step) * 0.05;
            for i in 0..3 {
                now[i] = start[i] + (to[i] - start[i]) * share;
            }
        }
        vars.insert(name.into(), hex_of(now));
        made.insert(name.into(), hex_of(now));
    }
    made
}

struct Scheme {
    vars: BTreeMap<String, String>,
    /// The variables the theme has a say in.
    set: BTreeSet<String>,
    /// Text colours worked out for it: as readable as its own colours allow.
    made: BTreeSet<String>,
    left_out: Vec<String>,
}

/// What is written with (INKS of js/user-themes.js).
const INKS: [&str; 15] = [
    "text", "textSecondary", "textMuted", "placeholder", "link", "onAccent", "success", "warning", "danger",
    "syntaxKeyword", "syntaxString", "syntaxNumber", "syntaxFunction", "syntaxType", "syntaxComment",
];

/// What Prism's own style sheet sets for a built-in palette.
fn base_vars(base: &str, mode: &str) -> BTreeMap<String, String> {
    let want = format!(".ag-v2-stage[data-palette=\"{base}\"][data-theme=\"{mode}\"]");
    let mut sheet = Sheet::default();
    parse(&uncomment(TOKENS), 1, 0, None, &mut sheet);
    let rules = sheet.rules.iter().filter(|r| r.selectors.contains(&want));
    rules
        .flat_map(|r| &r.decls)
        .filter_map(|d| Some((d.0.strip_prefix("--")?.to_string(), d.1.clone())))
        .collect()
}

/// The variables of one palette in one mode, as userCss() of js/user-themes.js
/// makes them, then the theme's own `:root` variables.
fn scheme(
    p: &Palette,
    mode: &str,
    shared: &[String],
    sheets: &BTreeMap<String, Sheet>,
    resolved: &BTreeMap<String, String>,
) -> Scheme {
    let mut vars = base_vars(&p.base, mode);
    let mut set = BTreeSet::new();
    let mut colors = p.modes[mode].clone();
    let mut left_out = Vec::new();
    let none = BTreeMap::new();
    let get = |v: &str| eval(v, &none, resolved, 0);
    let base_of = |name: &str| {
        vars.get(name)
            .and_then(|v| eval(v, &vars, resolved, 0))
            .unwrap_or([0.0, 0.0, 0.0, 1.0])
    };
    let (base_bg, base_fg) = (base_of("background"), base_of("foreground"));
    let bg = colors
        .get("background")
        .and_then(|v| get(v))
        .map_or(base_bg, |c| over(c, base_bg));
    // usable(): what is written with isn't see-through, and what would hide text is left out, as if it weren't given.
    let accent = colors.get("accent").and_then(|v| get(v)).map(|c| over(c, bg));
    for name in INKS {
        if let Some(c) = colors.get(name).and_then(|v| get(v)) {
            let under = accent.filter(|_| name == "onAccent").unwrap_or(bg);
            colors.insert(name.to_string(), hex_of(over(c, under)));
        }
    }
    let contrast = |a: Rgba, b: Rgba| ratio(over(a, bg), over(b, bg));
    let mut drop = |colors: &mut BTreeMap<String, String>, name: &str| {
        colors.remove(name);
        left_out.push(name.to_string());
    };
    if colors
        .get("text")
        .and_then(|v| get(v))
        .is_some_and(|c| ratio(over(c, bg), bg) < 3.0)
    {
        drop(&mut colors, "text");
    }
    let text = colors.get("text").and_then(|v| get(v)).unwrap_or_else(|| {
        if ratio(base_fg, bg) >= 4.5 {
            base_fg
        } else {
            get(ink_on(bg)).unwrap_or(base_fg)
        }
    });
    for name in [
        "surface",
        "surfaceRaised",
        "surfaceStrong",
        "code",
        "codeHeader",
        "composer",
        "popover",
        "userBubble",
    ] {
        if colors
            .get(name)
            .and_then(|v| get(v))
            .is_some_and(|c| contrast(text, c) < 3.0)
        {
            drop(&mut colors, name);
        }
    }
    if colors.get("onAccent").and_then(|v| get(v)).is_some_and(|c| accent.is_none_or(|a| ratio(c, a) < 3.0)) {
        drop(&mut colors, "onAccent");
    }
    let paper: Vec<Rgba> = [Some(bg)].into_iter().chain(["code", "surface"].map(|n| colors.get(n).and_then(|v| get(v)))).flatten().map(|c| over(c, bg)).collect();
    for name in &INKS[6..] {
        if colors.get(*name).and_then(|v| get(v)).is_some_and(|c| paper.iter().any(|p| ratio(c, *p) < 2.0)) {
            drop(&mut colors, name);
        }
    }
    for (name, least) in [
        ("textSecondary", 3.0),
        ("placeholder", 2.0),
        ("textMuted", 2.0),
    ] {
        let Some(c) = colors.get(name).and_then(|v| get(v)) else {
            continue;
        };
        let on = [
            Some(bg),
            colors.get("code").and_then(|v| get(v)),
            colors.get("composer").and_then(|v| get(v)),
        ];
        if on.into_iter().flatten().any(|b| contrast(c, b) < least) {
            drop(&mut colors, name);
        }
    }
    let mut put = |vars: &mut BTreeMap<String, String>, name: &str, value: String| {
        set.insert(name.to_string());
        vars.insert(name.to_string(), value);
    };
    for (name, value) in derived(&colors, mode == "dark") {
        put(&mut vars, name, value);
    }
    if let (Some(a), false) = (
        colors.get("accent").and_then(|v| get(v)),
        colors.contains_key("onAccent"),
    ) {
        put(&mut vars, "primary-foreground", ink_on(a).into());
    }
    if colors.contains_key("background") {
        put(&mut vars, "foreground", hex_of(text));
    }
    for (name, value) in &colors {
        for to in SETS.iter().filter(|s| s.0 == name).flat_map(|s| s.1) {
            put(&mut vars, to, value.clone());
        }
    }
    let made = legible(&mut vars, &colors, resolved);
    for path in shared.iter().chain(&p.styles) {
        for rule in sheets.get(path).into_iter().flat_map(|s| &s.rules) {
            if rule.selectors.iter().any(|s| is_root(s, &p.id, mode)) {
                for (prop, value, _) in &rule.decls {
                    if let Some(name) = prop.strip_prefix("--") {
                        put(
                            &mut vars,
                            name,
                            value.trim_end_matches("!important").trim().to_string(),
                        );
                    }
                }
            }
        }
    }
    // (Unless the theme's CSS sets it after all.)
    let made = made
        .into_iter()
        .filter(|(k, v)| vars.get(k) == Some(v))
        .map(|(k, _)| k)
        .collect();
    Scheme {
        vars,
        set,
        made,
        left_out,
    }
}

/// Whether `selector` is the theme's stage itself, in this palette and mode.
fn is_root(selector: &str, palette: &str, mode: &str) -> bool {
    let mut rest = selector;
    let Some(after) = [":root", "#stage", "html", "body", ":scope"]
        .iter()
        .find_map(|r| rest.strip_prefix(r))
    else {
        return false;
    };
    rest = after;
    while let Some(after) = rest.strip_prefix('[') {
        let Some((attr, after)) = after.split_once(']') else {
            return false;
        };
        let Some((name, value)) = attr.split_once('=') else {
            return false;
        };
        let value = value.trim_matches(['"', '\'']);
        if !((name == "data-theme" && value == mode) || (name == "data-style" && value == palette))
        {
            return false;
        }
        rest = after;
    }
    rest.is_empty()
}

/// Text on what it lies on: the variable, the backgrounds, the ratio needed,
/// and under which ratios it is an error or a warning (else a hint).
const PAIRS: &[(&str, &[&str], f64, f64, f64)] = &[
    (
        "foreground",
        &[
            "background",
            "sidebar",
            "surface-1",
            "code-bg",
            "composer-bg",
            "popover-bg",
            "user-bubble-bg",
        ],
        4.5,
        3.0,
        4.5,
    ),
    (
        "secondary-foreground",
        &[
            "background",
            "sidebar",
            "surface-1",
            "code-bg",
            "composer-bg",
            "popover-bg",
            "user-bubble-bg",
        ],
        4.5,
        3.0,
        4.5,
    ),
    (
        "muted-foreground",
        &[
            "background",
            "sidebar",
            "surface-1",
            "composer-bg",
            "popover-bg",
        ],
        4.5,
        0.0,
        3.0,
    ),
    ("placeholder", &["composer-bg", "surface-1"], 3.0, 0.0, 0.0),
    (
        "link",
        &["background", "surface-1", "user-bubble-bg"],
        4.5,
        3.0,
        4.5,
    ),
    ("success", &["background", "surface-1"], 4.5, 0.0, 3.0),
    ("warning", &["background", "surface-1"], 4.5, 0.0, 3.0),
    ("danger", &["background", "surface-1"], 4.5, 0.0, 3.0),
    ("primary-foreground", &["primary"], 4.5, 3.0, 4.5),
    ("tk-k", &["code-bg", "surface-1"], 4.5, 0.0, 3.0),
    ("tk-s", &["code-bg", "surface-1"], 4.5, 0.0, 3.0),
    ("tk-n", &["code-bg", "surface-1"], 4.5, 0.0, 3.0),
    ("tk-f", &["code-bg", "surface-1"], 4.5, 0.0, 3.0),
    ("tk-t", &["code-bg", "surface-1"], 4.5, 0.0, 3.0),
    ("tk-c", &["code-bg", "surface-1"], 4.5, 0.0, 3.0),
    // The focus ring.
    ("primary", &["background", "surface-1"], 3.0, 0.0, 3.0),
];

/// The `colors` name that sets a variable (or, for the message, the variable).
fn colour_name(var: &str) -> String {
    SETS.iter()
        .find(|s| s.1.contains(&var))
        .map_or_else(|| format!("--{var}"), |s| s.0.to_string())
}

fn contrast_checks(
    p: &Palette,
    shared: &[String],
    sheets: &BTreeMap<String, Sheet>,
    resolved: &BTreeMap<String, String>,
    line: &dyn Fn(&str) -> Option<usize>,
    out: &mut Vec<Finding>,
    uncomputed: &mut BTreeSet<String>,
) {
    for mode in p.modes.keys() {
        let none = BTreeMap::new();
        for (name, value) in &p.modes[mode] {
            if name != "radius" && eval(value, &none, resolved, 0).is_none() {
                uncomputed.insert(value.clone());
                let at = line(&format!("palettes/{}/{mode}/colors/{name}", p.n));
                out.push(
                    Finding::new("uncomputed-colour", Hint)
                        .at("theme.json", at)
                        .of(&p.id, mode)
                        .with("name", name)
                        .with("value", value),
                );
            }
        }
        let s = scheme(p, mode, shared, sheets, resolved);
        let at = |name: &str| {
            line(&format!("palettes/{}/{mode}/colors/{name}", p.n))
                .or_else(|| line(&format!("palettes/{}/{mode}", p.n)))
        };
        for name in &s.left_out {
            out.push(
                Finding::new("colour-left-out", Warning)
                    .at("theme.json", at(name))
                    .of(&p.id, mode)
                    .with("name", name)
                    .with("value", &p.modes[mode][name]),
            );
        }
        let get = |var: &str| s.vars.get(var).and_then(|v| eval(v, &s.vars, resolved, 0));
        let Some(page) = get("background") else {
            continue;
        };
        for &(fg, bgs, need, error, warning) in PAIRS {
            let Some(front) = get(fg) else { continue };
            if s.made.contains(fg) {
                continue;
            }
            let mut failing = Vec::new();
            for &bg in bgs {
                // Prism's own colours on Prism's own are not the theme's to fix.
                if !s.set.contains(fg) && !s.set.contains(bg) {
                    continue;
                }
                let Some(back) = get(bg).map(|c| over(c, page)) else {
                    continue;
                };
                let got = ratio(over(front, back), back);
                if got + 0.005 < need {
                    failing.push((got, bg, back));
                }
            }
            let Some(worst) = failing.iter().min_by(|a, b| a.0.total_cmp(&b.0)).copied() else {
                continue;
            };
            let severity = if worst.0 < error {
                Error
            } else if worst.0 < warning {
                Warning
            } else {
                Hint
            };
            let code = if fg == "primary" {
                "low-contrast-ring"
            } else {
                "low-contrast"
            };
            let all: Vec<Rgba> = failing.iter().map(|f| f.2).collect();
            let on: Vec<String> = failing.iter().map(|f| colour_name(f.1)).collect();
            let name = colour_name(fg);
            let shown = over(front, worst.2);
            out.push(
                // Text that can't be read doesn't stop the theme: a warning at worst.
                Finding::new(code, if severity == Error { Warning } else { severity })
                    .at("theme.json", at(&name))
                    .of(&p.id, mode)
                    .with("name", &name)
                    .with("on", on.join(", "))
                    .with("value", hex_of(shown))
                    .with("ratio", format!("{:.1}", (worst.0 * 10.0).floor() / 10.0))
                    .with("need", need)
                    .with(
                        "suggest",
                        readable(shown, &all, need).unwrap_or_else(|| "—".into()),
                    ),
            );
        }
        // The accents Settings offers, moved as js/theme-colors.js moves them.
        let surfaces: Vec<Rgba> = ["background", "surface-1", "user-bubble-bg"]
            .iter()
            .filter_map(|v| get(v))
            .map(|c| over(c, page))
            .collect();
        let Some(fg) = get("foreground") else {
            continue;
        };
        if !s.set.contains("background") && !s.set.contains("surface-1") {
            continue;
        }
        let weak: Vec<&str> = ACCENTS
            .iter()
            .copied()
            .filter(|a| {
                let Some(c) = hex(&a[1..]) else { return false };
                let moved = readable(c, &[page], 4.5)
                    .and_then(|h| hex(&h[1..]))
                    .unwrap_or(c);
                let link = [0, 1, 2, 3].map(|i| moved[i] * 0.82 + fg[i] * 0.18);
                surfaces.iter().any(|bg| ratio(link, *bg) < 3.0)
            })
            .collect();
        if !weak.is_empty() {
            out.push(
                Finding::new("low-contrast-accent", Warning)
                    .at("theme.json", at("background"))
                    .of(&p.id, mode)
                    .with("name", weak.join(", ")),
            );
        }
    }
}

// ── Words ───────────────────────────────────────────────────────────────────

/// What a finding says in `lang`: what is wrong, what a person would notice,
/// and how to fix it.
pub fn words(f: &Finding, lang: &str) -> [String; 3] {
    let json = WORDS
        .split_once("export default ")
        .and_then(|(_, s)| s.rsplit_once('}').map(|(s, _)| format!("{s}}}")))
        .unwrap_or_default();
    let all: Value = serde_json::from_str(&json).unwrap_or(Value::Null);
    let dict = &all[if lang == "zh-TW" { "zh-TW" } else { "en" }];
    ["", ".see", ".fix"].map(|part| {
        let mut text = dict[format!("ck.{}{part}", f.code)]
            .as_str()
            .unwrap_or_default()
            .to_string();
        for (k, v) in &f.params {
            text = text.replace(&format!("{{{k}}}"), v);
        }
        text
    })
}

/// The report as text, for the command line.
pub fn render(report: &Report, lang: &str) -> String {
    let zh = lang == "zh-TW";
    let mut out = String::new();
    for f in &report.findings {
        let kind = match (f.severity, zh) {
            (Error, false) => "error",
            (Warning, false) => "warning",
            (Hint, false) => "hint",
            (Error, true) => "錯誤",
            (Warning, true) => "警告",
            (Hint, true) => "提示",
        };
        let at = [
            Some(f.file.clone()).filter(|s| !s.is_empty()),
            f.line.map(|l| l.to_string()),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(":");
        let palette = f
            .palette
            .as_ref()
            .map(|p| {
                format!(
                    " [{p}{}]",
                    f.mode.as_ref().map(|m| format!(" {m}")).unwrap_or_default()
                )
            })
            .unwrap_or_default();
        let [what, see, fix] = words(f, lang);
        out.push_str(&format!(
            "{kind} {}{}{palette}\n  {what}\n  {see}\n  → {fix}\n",
            f.code,
            if at.is_empty() {
                String::new()
            } else {
                format!("  {at}")
            }
        ));
    }
    let (e, w, h) = (report.errors, report.warnings, report.hints);
    out.push_str(&if zh {
        format!("{e} 個錯誤、{w} 個警告、{h} 個提示\n")
    } else {
        format!("{e} error(s), {w} warning(s), {h} hint(s)\n")
    });
    out
}

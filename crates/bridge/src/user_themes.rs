//! The person's own themes, in `$PRISM_HOME/themes/<id>/`: a `theme.json` with
//! optional CSS, pictures and fonts (app/ui/themes/README.md).
//!
//! A theme is data and CSS only. No script is ever read from these folders: it
//! could run commands through Prism. Its CSS is rebuilt here, so that every
//! rule starts at the theme's own scope and nothing is loaded from elsewhere.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::{json, Map, Value};

pub mod check;

/// Themes that come with Prism (js/theme.js, themes/*/theme.js) and its palettes.
const BUILT_IN: &[&str] = &["prism", "yunui", "shadcn", "heroui", "once-ui", "obsidian", "warm", "titanium"];

/// The names `colors` may use. What each one sets: js/user-themes.js.
const COLOR_NAMES: &[&str] = &[
    "background",
    "sidebar",
    "surface",
    "surfaceRaised",
    "surfaceStrong",
    "text",
    "textSecondary",
    "textMuted",
    "placeholder",
    "accent",
    "onAccent",
    "link",
    "success",
    "warning",
    "danger",
    "border",
    "code",
    "codeHeader",
    "userBubble",
    "composer",
    "popover",
    "backdrop",
    "radius",
    "glow",
    "glow2",
    "syntaxKeyword",
    "syntaxString",
    "syntaxNumber",
    "syntaxFunction",
    "syntaxType",
    "syntaxComment",
];

/// What `scale` may have, from and to. (Text much larger or smaller would no
/// longer fit its rows; what leaves the screen is taken away after a set time.)
const SCALES: &[(&str, f64, f64)] = &[
    ("radius", 0.0, 3.0),
    ("text", 0.85, 1.2),
    ("motion", 0.0, 1.25),
    ("space", 0.75, 1.3),
    ("line", 0.0, 3.0),
    ("shadow", 0.0, 2.0),
];

/// Icons that say something about safety are always Prism's.
const FIXED_ICONS: &[&str] = &[
    "shield",
    "shield-check",
    "shield-alert",
    "alert-triangle",
    "ban",
    "lock",
    "unlock",
];
const MAX_ICONS: usize = 160;

/// What a theme may leave out (js/features.js). Never the conversation, what
/// asks for a decision, or Settings, where all of it can be brought back.
const HIDEABLE: &[&str] = &[
    "images",
    "groups",
    "workbench",
    "inspector",
    "inspector.plan",
    "inspector.background",
    "inspector.checkpoints",
    "inspector.usage",
];

const MAX_THEMES: usize = 50;
const MAX_FILES: usize = 64;
const MAX_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FILE: u64 = 4 * 1024 * 1024;
const MAX_CSS: u64 = 256 * 1024;
const MAX_JSON: u64 = 64 * 1024;
const MAX_ZIP: u64 = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 256;
const MAX_PALETTES: usize = 8;
const MAX_STYLES: usize = 8;
/// A theme's CSS with its pictures and fonts inside it.
const MAX_BUILT: usize = 12 * 1024 * 1024;
const MAX_DEPTH: usize = 4;
/// `@media` and the like inside each other.
const MAX_GROUPS: usize = 4;

type Result<T> = std::result::Result<T, String>;

/// A theme's files by their path in it (`/` between folders), and what was left out.
#[derive(Default)]
struct Files {
    map: BTreeMap<String, Vec<u8>>,
    notices: BTreeSet<&'static str>,
    bytes: u64,
    /// Files that make the theme unusable: path and why. All of them are kept,
    /// for the checker; the first is what installing says.
    refused: Vec<(String, String)>,
}

impl Files {
    fn ok(self) -> Result<Self> {
        match self.refused.first() {
            Some((_, why)) => Err(why.clone()),
            None => Ok(self),
        }
    }

    fn refuse(&mut self, rel: &str, why: String) {
        if !self.refused.iter().any(|(_, w)| *w == why) {
            self.refused.push((rel.to_string(), why));
        }
    }

    /// Takes one file in, leaves it out, or refuses the whole theme for it.
    fn add(&mut self, rel: &str, open: impl FnOnce() -> Result<Box<dyn Read>>) -> Result<()> {
        let parts: Vec<&str> = rel.split('/').collect();
        // Hidden files and what macOS adds to archives.
        if parts.iter().any(|p| p.starts_with('.') || *p == "__MACOSX") {
            return Ok(());
        }
        let name = parts
            .last()
            .copied()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or_default();
        let limit = match ext {
            "css" => MAX_CSS,
            "json" => MAX_JSON,
            "png" | "jpg" | "webp" | "svg" | "woff2" => MAX_FILE,
            // Never read, so a theme made for the repository still installs.
            "js" | "mjs" | "cjs" | "ts" | "wasm" => {
                self.notices.insert("scripts");
                return Ok(());
            }
            "md" | "txt" => return Ok(()),
            _ if ["license", "licence", "readme", "notice", "copying"].contains(&name.as_str()) => return Ok(()),
            _ => return Err(format!("{rel}: a theme may only have .json, .css, .png, .jpg, .webp, .svg and .woff2 files")),
        };
        if parts.len() > MAX_DEPTH {
            return Err(format!("{rel}: folders are nested too deeply"));
        }
        let mut data = Vec::new();
        open()?
            .take(limit + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("{rel}: {e}"))?;
        if data.len() as u64 > limit {
            return Err(format!("{rel}: larger than {} KB", limit / 1024));
        }
        self.bytes += data.len() as u64;
        if self.map.len() >= MAX_FILES || self.bytes > MAX_BYTES {
            return Err(format!(
                "too large for a theme (at most {MAX_FILES} files, {} MB)",
                MAX_BYTES / 1024 / 1024
            ));
        }
        self.map.insert(rel.to_string(), data);
        Ok(())
    }
}

/// The files of a theme's folder. Links are refused: they could lead anywhere.
fn read_folder(dir: &Path) -> Result<Files> {
    fn walk(
        dir: &Path,
        prefix: &str,
        depth: usize,
        seen: &mut usize,
        out: &mut Files,
    ) -> Result<()> {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .map_err(|e| format!("{}: {e}", dir.display()))?
            .flatten()
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "__MACOSX" {
                continue;
            }
            *seen += 1;
            if *seen > MAX_ENTRIES || depth > MAX_DEPTH {
                return Err("too many files or folders for a theme".into());
            }
            let rel = format!("{prefix}{name}");
            let kind = e.file_type().map_err(|e| format!("{rel}: {e}"))?;
            if kind.is_symlink() {
                out.refuse(&rel, format!("{rel}: links aren't allowed in a theme"));
            } else if kind.is_dir() {
                walk(&e.path(), &format!("{rel}/"), depth + 1, seen, out)?;
            } else if kind.is_file() {
                let path = e.path();
                if let Err(why) = out.add(&rel, || {
                    Ok(Box::new(
                        std::fs::File::open(path).map_err(|e| e.to_string())?,
                    ))
                }) {
                    out.refuse(&rel, why);
                }
            }
        }
        Ok(())
    }
    let mut out = Files::default();
    walk(dir, "", 1, &mut 0, &mut out)?;
    Ok(out)
}

fn read_zip(bytes: &[u8]) -> Result<Files> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("not a readable zip file: {e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err("too many files or folders for a theme".into());
    }
    let mut names = Vec::new();
    for i in 0..zip.len() {
        let f = zip.by_index(i).map_err(|e| e.to_string())?;
        let raw = f.name().map_err(|e| e.to_string())?.replace('\\', "/");
        let outside = f.enclosed_name().is_none()
            || raw.starts_with('/')
            || raw.contains(':')
            || raw.split('/').any(|p| p == "..");
        if outside {
            return Err(format!(
                "{raw}: the archive has a path that leaves the theme"
            ));
        }
        if f.is_symlink() {
            return Err(format!("{raw}: links aren't allowed in a theme"));
        }
        if !f.is_dir() && !raw.starts_with("__MACOSX/") {
            names.push((i, raw.trim_start_matches("./").to_string()));
        }
    }
    // Archives often wrap everything in one folder.
    let wrapper = if names.iter().any(|(_, n)| n == "theme.json") {
        String::new()
    } else {
        names
            .iter()
            .find_map(|(_, n)| {
                n.strip_suffix("/theme.json")
                    .filter(|d| !d.contains('/'))
                    .map(|d| format!("{d}/"))
            })
            .unwrap_or_default()
    };
    let mut out = Files::default();
    for (i, name) in names {
        let Some(rel) = name.strip_prefix(&wrapper) else {
            continue;
        };
        // The size an archive claims isn't trusted: `add` counts what it reads.
        let mut data = Vec::new();
        zip.by_index(i)
            .map_err(|e| e.to_string())?
            .take(MAX_FILE + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("{name}: {e}"))?;
        if let Err(why) = out.add(rel, || Ok(Box::new(Cursor::new(data)))) {
            out.refuse(rel, why);
        }
    }
    Ok(out)
}

// ── theme.json ──────────────────────────────────────────────────────────────

fn valid_id(id: &str) -> bool {
    (1..=40).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A plain CSS colour: a hex, a keyword, or one colour function with numbers in it.
fn is_color(v: &str) -> bool {
    if v.len() > 80 {
        return false;
    }
    if let Some(hex) = v.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    if let Some((f, rest)) = v.split_once('(') {
        let Some(inner) = rest.strip_suffix(')') else {
            return false;
        };
        return [
            "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color",
        ]
        .contains(&f.to_ascii_lowercase().as_str())
            && !inner.trim().is_empty()
            && inner
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || " .,%/+-".contains(c));
    }
    let word = v.to_ascii_lowercase();
    (3..=25).contains(&word.len())
        && word.bytes().all(|b| b.is_ascii_lowercase())
        && !["inherit", "initial", "unset", "revert", "none", "auto"].contains(&word.as_str())
}

/// Corner radius: 0 to 24px (or the same in rem / em).
fn is_radius(v: &str) -> bool {
    if v == "0" {
        return true;
    }
    [("px", 24.0), ("rem", 1.5), ("em", 1.5)]
        .iter()
        .any(|(unit, max)| {
            v.strip_suffix(unit).is_some_and(|n| {
                !n.is_empty()
                    && n.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                    && n.parse::<f64>().is_ok_and(|n| n <= *max)
            })
        })
}

fn text(v: &Value, what: &str, max: usize) -> Result<String> {
    let s = v.as_str().map(str::trim).unwrap_or_default();
    if s.is_empty() || s.chars().count() > max || s.chars().any(char::is_control) {
        return Err(format!(
            "theme.json: `{what}` must be a text of 1 to {max} characters"
        ));
    }
    Ok(s.to_string())
}

/// How much of Prism's own the corners, the text sizes and the length of
/// animations are.
fn scale_of(v: &Value) -> Result<Value> {
    let map = v
        .as_object()
        .ok_or("theme.json: `scale` must be an object")?;
    for (k, v) in map {
        let Some((_, least, most)) = SCALES.iter().find(|s| s.0 == k) else {
            return Err(format!(
                "theme.json: `scale` may only have \"radius\", \"text\", \"motion\", \"space\", \"line\" and \"shadow\", not \"{k}\""
            ));
        };
        if !v.as_f64().is_some_and(|n| (*least..=*most).contains(&n)) {
            return Err(format!(
                "theme.json: `scale.{k}` must be a number from {least} to {most}"
            ));
        }
    }
    Ok(json!(map))
}

/// Where the sidebar stands and how wide the conversation is.
fn layout_of(v: &Value) -> Result<Value> {
    let map = v
        .as_object()
        .ok_or("theme.json: `layout` must be an object")?;
    for (k, v) in map {
        let ok = match k.as_str() {
            "sidebar" => matches!(v.as_str(), Some("left" | "right")),
            "sidebarWidth" => v.as_u64().is_some_and(|n| (200..=360).contains(&n)),
            "width" => v.as_u64().is_some_and(|n| (560..=1400).contains(&n)),
            _ => {
                return Err(format!(
                    "theme.json: `layout` may only have \"sidebar\", \"sidebarWidth\" and \"width\", not \"{k}\""
                ))
            }
        };
        if !ok {
            return Err(format!(
                "theme.json: `layout.{k}` isn't right: \"sidebar\" is \"left\" or \"right\", \"sidebarWidth\" 200 to 360 and \"width\" 560 to 1400 (px)"
            ));
        }
    }
    Ok(json!(map))
}

/// Typefaces by the names the system knows them by. (A font file of the theme's
/// own could draw one letter as another; those are for its CSS, which is off
/// while a decision is asked for.)
fn fonts_of(v: &Value) -> Result<Value> {
    let map = v
        .as_object()
        .ok_or("theme.json: `fonts` must be an object")?;
    for (k, v) in map {
        if !["text", "code", "title"].contains(&k.as_str()) {
            return Err(format!(
                "theme.json: `fonts` may only have \"text\", \"code\" and \"title\", not \"{k}\""
            ));
        }
        let plain = |c: char| c.is_alphanumeric() || " ,-_'\"".contains(c);
        if !v.as_str().is_some_and(|s| {
            !s.trim().is_empty()
                && s.len() <= 300
                && s.chars().all(plain)
                && s.matches('"').count() % 2 == 0
                && s.matches('\'').count() % 2 == 0
        }) {
            return Err(format!(
                "theme.json: `fonts.{k}` must be a list of font names, like \"Menlo, monospace\""
            ));
        }
    }
    Ok(json!(map))
}

/// Pictures by name (`icons`, `logos`), put in line.
fn pictures_of(v: &Value, what: &str, files: &Files, built: &mut usize) -> Result<Value> {
    let map = v
        .as_object()
        .filter(|m| m.len() <= MAX_ICONS)
        .ok_or_else(|| {
            format!("theme.json: `{what}` must be an object of at most {MAX_ICONS} pictures")
        })?;
    let mut out = Map::new();
    for (name, path) in map {
        if !valid_id(name) {
            return Err(format!(
                "theme.json: `{what}` has a name that can't be one: \"{name}\""
            ));
        }
        if what == "icons" && FIXED_ICONS.contains(&name.as_str()) {
            return Err(format!(
                "theme.json: `icons.{name}` can't be changed: it says something about safety"
            ));
        }
        let path = path
            .as_str()
            .ok_or_else(|| format!("theme.json: `{what}.{name}` must be a file name"))?;
        out.insert(name.clone(), json!(picture(path, files, built)?));
    }
    Ok(json!(out))
}

/// A picture of the theme's own, as a `data:` URL.
fn picture(path: &str, files: &Files, built: &mut usize) -> Result<String> {
    let url = data_url(path, "", &files.map)?;
    if !url.starts_with("data:image/") {
        return Err(format!("theme.json: {path} isn't a picture"));
    }
    *built += url.len();
    if *built > MAX_BUILT {
        return Err("theme.json: the theme's pictures are too large together".into());
    }
    Ok(url)
}

/// The features and panels it leaves out.
fn hide_of(v: &Value) -> Result<Value> {
    let list = v.as_array().ok_or("theme.json: `hide` must be a list")?;
    for x in list {
        if !x.as_str().is_some_and(|x| HIDEABLE.contains(&x)) {
            return Err(format!(
                "theme.json: `hide` may only have {}, not {x}",
                HIDEABLE.join(", ")
            ));
        }
    }
    Ok(json!(list))
}

/// A name: a text, or `{ "zh-TW": …, "en": … }`.
fn name_of(v: &Value, what: &str) -> Result<Value> {
    match v.as_object() {
        Some(map) if !map.is_empty() && map.keys().all(|k| k == "zh-TW" || k == "en") => {
            for n in map.values() {
                text(n, what, 60)?;
            }
            Ok(v.clone())
        }
        Some(_) => Err(format!(
            "theme.json: `{what}` may only have \"zh-TW\" and \"en\""
        )),
        None => Ok(json!(text(v, what, 60)?)),
    }
}

fn unknown_keys(
    map: &Map<String, Value>,
    allowed: &[&str],
    here: &str,
    at: &str,
    bad: &mut Refusals,
) {
    for k in map.keys().filter(|k| !allowed.contains(&k.as_str())) {
        let path = if here.is_empty() {
            k.clone()
        } else {
            format!("{here}/{k}")
        };
        bad.add(
            "unknown-field",
            path,
            k,
            format!("theme.json: {at}unknown field `{k}`"),
        );
    }
}

/// `base`: which of Prism's palettes fills in what isn't given (`or` when not said).
fn base_of<'a>(map: &'a Map<String, Value>, or: &'a str, at: &str) -> Result<&'a str> {
    let base = map
        .get("base")
        .map_or(Some(or), Value::as_str)
        .filter(|b| ["obsidian", "warm"].contains(b));
    base.ok_or_else(|| format!("theme.json: {at}`base` must be \"obsidian\" or \"warm\""))
}

/// The CSS of the files `map.styles` lists, scoped to the theme (`""` when there is none).
fn styles_of(
    map: &Map<String, Value>,
    at: &str,
    id: &str,
    files: &Files,
    built: &mut usize,
) -> Result<String> {
    let mut css = String::new();
    let Some(list) = map.get("styles") else {
        return Ok(css);
    };
    let list = list
        .as_array()
        .filter(|a| a.len() <= MAX_STYLES)
        .ok_or_else(|| {
            format!("theme.json: {at}`styles` must be a list of at most {MAX_STYLES} .css files")
        })?;
    for path in list {
        let path = path
            .as_str()
            .map(|p| p.trim_start_matches("./"))
            .filter(|p| p.to_ascii_lowercase().ends_with(".css"));
        let path = path.ok_or_else(|| format!("theme.json: {at}`styles` must name .css files"))?;
        let data = files.map.get(path).ok_or_else(|| format!("{path} is listed in `styles` but isn't in the theme (import the whole folder or zip)"))?;
        let author = std::str::from_utf8(data).map_err(|_| format!("{path}: not UTF-8 text"))?;
        let folder = path.rsplit_once('/').map(|(d, _)| d).unwrap_or_default();
        let scoped = scope_css(
            author.trim_start_matches('\u{feff}'),
            &format!("#stage[data-palette=\"user-{id}\"]"),
            folder,
            &files.map,
        );
        let scoped = scoped.map_err(|e| format!("{path}: {e}"))?;
        *built += scoped.len();
        if *built > MAX_BUILT {
            return Err("the CSS is too large with its pictures and fonts inside it".into());
        }
        css.push_str(&scoped);
    }
    Ok(css)
}

/// One mode (`dark` or `light`) of a palette: its colours and card swatch.
fn mode_of(
    v: &Value,
    here: &str,
    at: &str,
    notices: &mut BTreeSet<&'static str>,
    bad: &mut Refusals,
) -> Value {
    let Some(v) = v.as_object() else {
        bad.add(
            "bad-mode",
            here,
            "",
            format!("theme.json: {at}each mode must be an object"),
        );
        return json!({ "colors": {} });
    };
    unknown_keys(v, &["colors", "swatch", "parts"], here, at, bad);
    if v.contains_key("parts") {
        notices.insert("parts");
    }
    let mut colors = Map::new();
    if let Some(c) = v.get("colors") {
        match c.as_object() {
            None => bad.add(
                "bad-mode",
                format!("{here}/colors"),
                "colors",
                format!("theme.json: {at}`colors` must be an object"),
            ),
            Some(c) => {
                for (name, value) in c {
                    let path = format!("{here}/colors/{name}");
                    if !COLOR_NAMES.contains(&name.as_str()) {
                        bad.add(
                            "unknown-colour",
                            path,
                            name,
                            format!("theme.json: {at}unknown colour name `{name}`"),
                        );
                        continue;
                    }
                    let value = value.as_str().map(str::trim).unwrap_or_default();
                    let ok = if name == "radius" {
                        is_radius(value)
                    } else {
                        is_color(value)
                    };
                    if !ok {
                        let want = if name == "radius" {
                            "a length from 0 to 24px"
                        } else {
                            "a plain CSS colour such as #1a2b3c or rgb(1 2 3 / 50%)"
                        };
                        bad.add(
                            if name == "radius" {
                                "bad-radius"
                            } else {
                                "bad-colour"
                            },
                            path,
                            name,
                            format!("theme.json: {at}`{name}` must be {want}"),
                        );
                        continue;
                    }
                    colors.insert(name.clone(), json!(value));
                }
            }
        }
    }
    let mut mode = json!({ "colors": colors });
    if let Some(s) = v.get("swatch") {
        let three = s
            .as_array()
            .filter(|a| a.len() == 3 && a.iter().all(|c| c.as_str().is_some_and(is_color)));
        match three {
            Some(three) => mode["swatch"] = json!(three),
            None => bad.add(
                "bad-swatch",
                format!("{here}/swatch"),
                "swatch",
                format!("theme.json: {at}`swatch` must be three colours"),
            ),
        }
    }
    mode
}

/// One thing `load` refuses: `at` is where in theme.json (`palettes/0/dark`).
struct Refusal {
    code: &'static str,
    at: String,
    name: String,
    why: String,
}

/// What `load` finds wrong, in the order it looks.
#[derive(Default)]
struct Refusals(Vec<Refusal>);

impl Refusals {
    fn add(
        &mut self,
        code: &'static str,
        at: impl Into<String>,
        name: &str,
        why: impl Into<String>,
    ) {
        self.0.push(Refusal {
            code,
            at: at.into(),
            name: name.to_string(),
            why: why.into(),
        });
    }

    fn take<T>(&mut self, code: &'static str, at: &str, name: &str, r: Result<T>) -> Option<T> {
        r.map_err(|why| self.add(code, at, name, why)).ok()
    }
}

/// Checks `theme.json` and builds its CSS: what the UI gets.
fn load(files: &Files) -> Result<Value> {
    let mut bad = Refusals::default();
    let out = read_theme(files, &mut bad);
    match bad.0.into_iter().next() {
        Some(first) => Err(first.why),
        None => out.ok_or_else(|| "this theme can't be read".into()),
    }
}

/// `load`, going on past what is wrong, so that all of it can be told at once.
fn read_theme(files: &Files, bad: &mut Refusals) -> Option<Value> {
    let Some(bytes) = files.map.get("theme.json") else {
        bad.add(
            "no-manifest",
            "",
            "theme.json",
            "there is no theme.json in it",
        );
        return None;
    };
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let v: Value = match serde_json::from_slice(bytes) {
        Ok(v) => v,
        Err(e) => {
            bad.add(
                "bad-json",
                "",
                &e.line().to_string(),
                format!("theme.json isn't valid JSON: {e}"),
            );
            return None;
        }
    };
    let Some(top) = v.as_object() else {
        bad.add("bad-json", "", "1", "theme.json must be an object");
        return None;
    };
    unknown_keys(
        top,
        &[
            "$schema", "id", "name", "author", "version", "homepage", "base", "scale", "hide",
            "layout", "fonts", "icons", "logos", "home", "styles", "palettes", "parts",
        ],
        "",
        "",
        bad,
    );
    let id = top
        .get("id")
        .and_then(Value::as_str)
        .filter(|i| valid_id(i));
    match id {
        None => bad.add(
            "bad-id",
            "id",
            "id",
            "theme.json: `id` must be 1 to 40 of a-z, 0-9 and -",
        ),
        Some(id) if BUILT_IN.contains(&id) => bad.add(
            "built-in-id",
            "id",
            id,
            format!("theme.json: the id `{id}` belongs to a theme that comes with Prism"),
        ),
        Some(_) => {}
    }
    let id = id.unwrap_or("theme");
    let mut notices = files.notices.clone();
    if top.contains_key("parts") {
        notices.insert("parts");
    }
    let name = bad.take(
        "bad-text",
        "name",
        "name",
        name_of(top.get("name").unwrap_or(&Value::Null), "name"),
    );
    let mut out = json!({ "id": id, "name": name });
    for (key, max) in [("author", 80), ("version", 40), ("homepage", 200)] {
        if let Some(v) = top.get(key) {
            out[key] = json!(bad.take("bad-text", key, key, text(v, key, max)));
        }
    }
    if out["homepage"]
        .as_str()
        .is_some_and(|h| !h.starts_with("https://") && !h.starts_with("http://"))
    {
        bad.add(
            "bad-homepage",
            "homepage",
            "homepage",
            "theme.json: `homepage` must start with https:// or http://",
        );
    }

    if let Some(v) = top.get("scale") {
        out["scale"] = json!(bad.take("bad-scale", "scale", "scale", scale_of(v)));
    }
    if let Some(v) = top.get("hide") {
        out["hide"] = json!(bad.take("bad-hide", "hide", "hide", hide_of(v)));
    }

    let base = bad
        .take("bad-base", "base", "base", base_of(top, "obsidian", ""))
        .unwrap_or("obsidian");
    let mut built = 0;
    if let Some(v) = top.get("layout") {
        out["layout"] = json!(bad.take("bad-layout", "layout", "layout", layout_of(v)));
    }
    if let Some(v) = top.get("fonts") {
        out["fonts"] = json!(bad.take("bad-fonts", "fonts", "fonts", fonts_of(v)));
    }
    for key in ["icons", "logos"] {
        if let Some(v) = top.get(key) {
            let got = pictures_of(v, key, files, &mut built);
            out[key] = json!(bad.take("bad-pictures", key, key, got));
        }
    }
    if let Some(v) = top.get("home") {
        let got = v
            .as_str()
            .ok_or_else(|| "theme.json: `home` must be a file name".to_string())
            .and_then(|p| picture(p, files, &mut built));
        out["home"] = json!(bad.take("bad-pictures", "home", "home", got));
    }
    out["css"] = json!(bad.take(
        "bad-styles",
        "styles",
        "styles",
        styles_of(top, "", id, files, &mut built)
    ));
    let list = top
        .get("palettes")
        .and_then(Value::as_array)
        .filter(|l| (1..=MAX_PALETTES).contains(&l.len()));
    let Some(list) = list else {
        bad.add(
            "bad-palettes",
            "palettes",
            "palettes",
            format!("theme.json: `palettes` must list 1 to {MAX_PALETTES} palettes"),
        );
        return Some(out);
    };
    let mut palettes = Vec::new();
    let mut seen = BTreeSet::new();
    for (n, v) in list.iter().enumerate() {
        let here = format!("palettes/{n}");
        let Some(v) = v.as_object() else {
            bad.add(
                "bad-palettes",
                here,
                "palettes",
                "theme.json: each palette must be an object",
            );
            continue;
        };
        let pid = v.get("id").and_then(Value::as_str).filter(|i| valid_id(i));
        if pid.is_none() {
            bad.add(
                "bad-id",
                format!("{here}/id"),
                "palettes[].id",
                "theme.json: each palette needs an `id` of a-z, 0-9 and -",
            );
        }
        let pid = pid.unwrap_or("palette");
        let at = format!("palette `{pid}`: ");
        if !seen.insert(pid) && v.get("id").is_some() {
            bad.add(
                "duplicate-palette",
                format!("{here}/id"),
                pid,
                format!("theme.json: {at}listed twice"),
            );
        }
        unknown_keys(
            v,
            &["id", "name", "base", "styles", "dark", "light", "parts"],
            &here,
            &at,
            bad,
        );
        if v.contains_key("parts") {
            notices.insert("parts");
        }
        let own_base = bad
            .take(
                "bad-base",
                &format!("{here}/base"),
                "base",
                base_of(v, base, &at),
            )
            .unwrap_or(base);
        let css = bad.take(
            "bad-styles",
            &format!("{here}/styles"),
            "styles",
            styles_of(v, &at, id, files, &mut built),
        );
        let mut palette = json!({ "id": pid, "base": own_base, "css": css });
        if let Some(n) = v.get("name") {
            palette["name"] = json!(bad.take(
                "bad-text",
                &format!("{here}/name"),
                "name",
                name_of(n, "name")
            ));
        }
        for mode in ["dark", "light"] {
            if let Some(m) = v.get(mode) {
                palette[mode] = mode_of(
                    m,
                    &format!("{here}/{mode}"),
                    &format!("{at}{mode}: "),
                    &mut notices,
                    bad,
                );
            }
        }
        if v.get("dark").is_none() && v.get("light").is_none() {
            bad.add(
                "no-mode",
                here,
                pid,
                format!("theme.json: {at}needs `dark`, `light` or both"),
            );
        }
        palettes.push(palette);
    }
    out["palettes"] = json!(palettes);
    out["notices"] = json!(notices);
    Some(out)
}

// ── CSS ─────────────────────────────────────────────────────────────────────

/// The author's CSS rebuilt: every selector starts at `scope`, `url()`s of the
/// theme's own files are put inline, and anything else that loads is refused.
pub fn scope_css(
    css: &str,
    scope: &str,
    folder: &str,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<String> {
    let clean = tokens(css, folder, files)?;
    let mut out = String::new();
    rules(&clean, scope, 0, &mut out)?;
    Ok(out)
}

const SPACE: [char; 5] = [' ', '\t', '\n', '\r', '\x0c'];

fn ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_' || !c.is_ascii()
}

/// First pass, over the characters: comments go, `url()`s are replaced, strings
/// and brackets must be closed. It refuses whatever a browser could read
/// differently from this: escapes outside strings, broken strings and the like.
fn tokens(css: &str, folder: &str, files: &BTreeMap<String, Vec<u8>>) -> Result<String> {
    let c: Vec<char> = css.chars().collect();
    let at = |i: usize| c.get(i).copied().unwrap_or('\0');
    let mut out = String::new();
    let mut open = Vec::new();
    let mut i = 0;
    while i < c.len() {
        let ch = c[i];
        if ch == '/' && at(i + 1) == '*' {
            let end = (i + 2..c.len())
                .find(|&j| c[j] == '*' && at(j + 1) == '/')
                .ok_or("a comment isn't closed")?;
            out.push(' ');
            i = end + 2;
        } else if ch == '"' || ch == '\'' {
            let start = i;
            i += 1;
            loop {
                match at(i) {
                    q if q == ch => break,
                    '\\' if i + 1 < c.len() && !['\n', '\r', '\x0c', '\0'].contains(&at(i + 1)) => {
                        i += 2
                    }
                    '\\' | '\n' | '\r' | '\x0c' | '\0' => {
                        return Err("a text in quotes isn't closed on its line".into())
                    }
                    _ => i += 1,
                }
            }
            i += 1;
            out.extend(&c[start..i]);
        } else if (ch.is_control() && !SPACE.contains(&ch)) || ch == '\\' {
            return Err("backslashes and control characters are only allowed inside quotes".into());
        } else if (ch == '<' && c[i..].starts_with(&['<', '!', '-', '-']))
            || (ch == '-' && c[i..].starts_with(&['-', '-', '>']))
        {
            return Err("`<!--` and `-->` aren't allowed".into());
        } else if ident_char(ch) {
            let start = i;
            while i < c.len() && ident_char(c[i]) {
                i += 1;
            }
            let word: String = c[start..i].iter().collect();
            let lower = word.to_ascii_lowercase();
            if at(i) == '(' && lower == "url" {
                let (path, next) = url_at(&c, i + 1)?;
                out.push_str("url(\"");
                out.push_str(&data_url(&path, folder, files)?);
                out.push_str("\")");
                i = next;
                if out.len() > MAX_BUILT {
                    return Err("too large with its pictures and fonts inside it".into());
                }
            } else if lower == "import" && out.ends_with('@') {
                return Err("`@import` isn't allowed".into());
            } else if at(i) == '('
                && [
                    "image",
                    "image-set",
                    "-webkit-image-set",
                    "cross-fade",
                    "-webkit-cross-fade",
                    "src",
                    "element",
                    "-moz-element",
                ]
                .contains(&lower.as_str())
            {
                return Err(format!(
                    "`{lower}()` isn't allowed; use url() with a file of the theme"
                ));
            } else {
                out.push_str(&word);
            }
        } else {
            match ch {
                '(' => open.push(')'),
                '[' => open.push(']'),
                '{' => open.push('}'),
                ')' | ']' | '}' if open.pop() != Some(ch) => {
                    return Err(format!("a `{ch}` has no opening bracket"))
                }
                _ => {}
            }
            out.push(ch);
            i += 1;
        }
    }
    match open.pop() {
        Some(want) => Err(format!("a `{want}` is missing")),
        None => Ok(out),
    }
}

/// What is inside `url(` from `i`, and where the text goes on.
fn url_at(c: &[char], mut i: usize) -> Result<(String, usize)> {
    let bad = || "a url() isn't written as url(\"file\")".to_string();
    let skip = |mut i: usize| {
        while c.get(i).is_some_and(|x| SPACE.contains(x)) {
            i += 1;
        }
        i
    };
    i = skip(i);
    let quote = c.get(i).copied().filter(|q| *q == '"' || *q == '\'');
    i += usize::from(quote.is_some());
    let mut path = String::new();
    loop {
        let ch = *c.get(i).ok_or_else(bad)?;
        match quote {
            Some(q) if ch == q => break,
            None if ch == ')' || SPACE.contains(&ch) => break,
            None if "\"'({};".contains(ch) => return Err(bad()),
            _ if ch == '\\' || ch.is_control() => return Err(bad()),
            _ => path.push(ch),
        }
        i += 1;
    }
    i = skip(i + usize::from(quote.is_some()));
    if c.get(i) != Some(&')') {
        return Err(bad());
    }
    Ok((path, i + 1))
}

/// A picture or font of the theme as a `data:` URL. `path` is relative to the
/// CSS file's folder and can't leave the theme.
fn data_url(path: &str, folder: &str, files: &BTreeMap<String, Vec<u8>>) -> Result<String> {
    let refused = || format!("url({path}): only files in the theme's own folder can be used");
    if path.is_empty() || path.starts_with('/') || path.contains([':', '?', '#', '%']) {
        return Err(refused());
    }
    let mut parts: Vec<&str> = folder.split('/').filter(|p| !p.is_empty()).collect();
    for p in path.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop().ok_or_else(refused)?;
            }
            p => parts.push(p),
        }
    }
    let rel = parts.join("/");
    let mime = match rel
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        _ => {
            return Err(format!(
                "url({path}): only pictures and .woff2 fonts can be used"
            ))
        }
    };
    let data = files
        .get(&rel)
        .ok_or_else(|| format!("url({path}): there is no {rel} in the theme"))?;
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    ))
}

/// The places of `what` in `s` that are outside quotes and ( ) [ ].
fn outside<'a>(s: &'a str, what: &'static str) -> impl Iterator<Item = (usize, char)> + 'a {
    let (mut quote, mut escaped, mut depth) = (None, false, 0i32);
    s.char_indices().filter(move |&(_, c)| {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            return false;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            _ => return depth == 0 && what.contains(c),
        }
        false
    })
}

/// `{ … }` blocks of `s`: each one's text before it and inside it.
fn blocks(mut s: &str) -> Result<Vec<(&str, &str)>> {
    let mut out = Vec::new();
    loop {
        s = s.trim_start_matches(|c| SPACE.contains(&c) || c == ';');
        if s.is_empty() {
            return Ok(out);
        }
        let Some((start, c)) = outside(s, "{;").next() else {
            return Err("there is text that isn't part of a rule".into());
        };
        let prelude = s[..start].trim();
        if c == ';' {
            let word = prelude
                .split(|c| SPACE.contains(&c) || c == '(' || c == '"')
                .next()
                .unwrap_or_default();
            return Err(if word.starts_with('@') {
                format!("`{word}` isn't allowed")
            } else {
                "there is a `;` outside a rule".into()
            });
        }
        let mut depth = 0;
        let (end, _) = outside(&s[start..], "{}")
            .find(|&(_, c)| {
                depth += if c == '{' { 1 } else { -1 };
                depth == 0
            })
            .ok_or("a `}` is missing")?;
        out.push((prelude, &s[start + 1..start + end]));
        s = &s[start + end + 1..];
    }
}

fn flat(body: &str) -> Result<&str> {
    match outside(body, "{").next() {
        Some(_) => Err("rules inside rules aren't supported: write each one out in full".into()),
        None => Ok(body.trim()),
    }
}

fn rules(css: &str, scope: &str, depth: usize, out: &mut String) -> Result<()> {
    if depth > MAX_GROUPS {
        return Err("at-rules are nested too deeply".into());
    }
    for (prelude, body) in blocks(css)? {
        if let Some(at) = prelude.strip_prefix('@') {
            let name: String = at
                .chars()
                .take_while(|&c| ident_char(c))
                .collect::<String>()
                .to_ascii_lowercase();
            match name.as_str() {
                "media" | "supports" | "container" | "starting-style" => {
                    out.push_str(&format!("{prelude} {{\n"));
                    rules(body, scope, depth + 1, out)?;
                    out.push_str("}\n");
                }
                "keyframes" | "-webkit-keyframes" => {
                    out.push_str(&format!("{prelude} {{\n"));
                    for (frame, decls) in blocks(body)? {
                        out.push_str(&format!("{frame} {{ {} }}\n", flat(decls)?));
                    }
                    out.push_str("}\n");
                }
                "font-face" => out.push_str(&format!("@font-face {{ {} }}\n", flat(body)?)),
                _ => return Err(format!("`@{name}` isn't allowed")),
            }
        } else {
            let mut from = 0;
            let commas: Vec<usize> = outside(prelude, ",")
                .map(|(i, _)| i)
                .chain([prelude.len()])
                .collect();
            let mut selectors = Vec::new();
            for to in commas {
                selectors.push(scope_selector(prelude[from..to].trim(), scope)?);
                from = to + 1;
            }
            out.push_str(&format!("{} {{ {} }}\n", selectors.join(", "), flat(body)?));
        }
    }
    Ok(())
}

/// Whether the combinator at `at` is the first step away from the element `s` starts with.
fn first_step(s: &str, at: usize) -> bool {
    match outside(s, " \t\n\r\x0c>").next() {
        Some((i, _)) if i < at => s[i..at].trim_matches(SPACE).is_empty(),
        _ => true,
    }
}

/// `:root`, `html`, `body` and `#stage` stand for the theme's stage itself;
/// every other selector looks inside it.
fn scope_selector(selector: &str, scope: &str) -> Result<String> {
    let mut rest = selector;
    let mut rooted = false;
    loop {
        let next = if rooted { rest.trim_start() } else { rest };
        let Some(after) = [":root", "html", "body", "#stage", ":scope", "&"]
            .iter()
            .find_map(|r| {
                next.strip_prefix(r)
                    .filter(|a| *r == "&" || !a.starts_with(ident_char))
            })
        else {
            break;
        };
        rest = after;
        rooted = true;
    }
    let tail = rest.trim_start();
    if (!rooted && tail.is_empty()) || tail.starts_with(['+', '~', '|']) {
        return Err(format!(
            "the selector `{selector}` reaches outside the theme"
        ));
    }
    // What follows the root must still be a part of it, or inside it.
    if rooted
        && !rest.is_empty()
        && !rest.starts_with(|c: char| SPACE.contains(&c) || ">.#[:".contains(c))
    {
        return Err(format!("the selector `{selector}` isn't understood"));
    }
    // (`:root:not(.x) ~ y` is beside the theme too.)
    if rooted
        && outside(rest, " \t\n\r\x0c>+~")
            .find(|&(_, c)| !SPACE.contains(&c))
            .is_some_and(|(at, c)| c != '>' && first_step(rest, at))
    {
        return Err(format!(
            "the selector `{selector}` reaches outside the theme"
        ));
    }
    Ok(if rooted {
        format!("{scope}{rest}")
    } else {
        format!("{scope} {selector}")
    })
}

// ── The folder ──────────────────────────────────────────────────────────────

/// The installed themes, and the folders that can't be used with the reason.
pub fn list(root: &Path) -> Value {
    let mut names: Vec<_> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|k| k.is_dir() || k.is_symlink()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    names.sort();
    let (mut themes, mut broken) = (Vec::new(), Vec::new());
    for folder in names {
        let dir = root.join(&folder);
        let theme = if std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink()) {
            Err("the folder is a link; copy the theme here instead".into())
        } else if themes.len() >= MAX_THEMES {
            Err(format!("only {MAX_THEMES} themes can be installed"))
        } else {
            read_folder(&dir)
                .and_then(Files::ok)
                .and_then(|f| load(&f))
                .and_then(|t| match t["id"].as_str() {
                    Some(id) if id == folder => Ok(t),
                    id => Err(format!(
                        "the folder is named `{folder}` but the theme's id is `{}`",
                        id.unwrap_or_default()
                    )),
                })
        };
        match theme {
            Ok(t) => themes.push(t),
            Err(reason) => broken.push(json!({ "folder": folder, "reason": reason })),
        }
    }
    json!({ "themes": themes, "broken": broken, "dir": root })
}

/// The theme files of what was chosen: its folder, a `.zip` or a `theme.json`.
fn read_source(src: &Path) -> Result<Files> {
    let meta = std::fs::metadata(src).map_err(|e| format!("{}: {e}", src.display()))?;
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    Ok(if meta.is_dir() {
        // Itself, or the one folder in it that has a theme.json.
        let inner = || {
            std::fs::read_dir(src)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .find(|p| p.join("theme.json").is_file())
        };
        let dir = if src.join("theme.json").is_file() {
            src.to_path_buf()
        } else {
            inner().ok_or("there is no theme.json in it")?
        };
        read_folder(&dir)?
    } else if ext == "zip" || ext == "json" {
        if meta.len() > MAX_ZIP {
            return Err(format!("larger than {} MB", MAX_ZIP / 1024 / 1024));
        }
        let bytes = std::fs::read(src).map_err(|e| format!("{}: {e}", src.display()))?;
        if ext == "zip" {
            read_zip(&bytes)?
        } else {
            let mut files = Files::default();
            files.add("theme.json", || Ok(Box::new(Cursor::new(bytes))))?;
            files
        }
    } else {
        return Err("choose a theme's folder, a .zip or a theme.json".into());
    })
}

/// Copies the theme at `src` (its folder, a `.zip` or a `theme.json`) into `root`.
pub fn import(src: &Path, root: &Path) -> Result<Value> {
    let files = read_source(src)?.ok()?;
    let theme = load(&files)?;
    let id = theme["id"].as_str().unwrap_or_default();
    let target = root.join(id);
    if target.symlink_metadata().is_ok() {
        return Err(format!(
            "a theme with the id `{id}` is already installed; remove it first"
        ));
    }
    // Put together beside its place, so a copy that fails leaves nothing behind.
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let work = root.join(format!(".import-{}", uuid::Uuid::new_v4().simple()));
    let copied = files
        .map
        .iter()
        .try_for_each(|(rel, data)| {
            let to = work.join(rel);
            std::fs::create_dir_all(to.parent().unwrap_or(&work))?;
            std::fs::write(to, data)
        })
        .and_then(|()| std::fs::rename(&work, &target));
    let _ = std::fs::remove_dir_all(&work);
    copied.map_err(|e| format!("{}: {e}", target.display()))?;
    Ok(json!({ "id": id, "name": theme["name"], "notices": theme["notices"] }))
}

/// The folder of the installed theme `name`: a direct child of `root`, whatever
/// state it is in, so that a broken one can be removed too.
fn installed(root: &Path, name: &str) -> Result<PathBuf> {
    let plain = !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', ':']);
    let dir = root.join(name);
    if !plain
        || !dir
            .symlink_metadata()
            .is_ok_and(|m| m.is_dir() || m.file_type().is_symlink())
    {
        return Err("that theme isn't installed any more".into());
    }
    Ok(dir)
}

/// The theme commands, for the engine's bridge and the mock one. `root` is
/// `$PRISM_HOME/themes`. None: not one of them.
pub async fn call(root: PathBuf, cmd: &str, args: &Value) -> Option<Result<Value>> {
    if !matches!(
        cmd,
        "list_themes"
            | "import_theme"
            | "remove_theme"
            | "theme_folder"
            | "check_theme"
            | "theme_stamp"
    ) {
        return None;
    }
    let (cmd, args) = (cmd.to_string(), args.clone());
    let run = move || {
        let arg = |k: &str| {
            args.get(k)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("missing string argument '{k}'"))
        };
        match cmd.as_str() {
            "list_themes" => Ok(list(&root)),
            "import_theme" => import(Path::new(arg("path")?), &root),
            // `resolved`: colours the checker couldn't work out, as the page shows them.
            // Of an installed theme, or (`path`) of one that couldn't be imported.
            "check_theme" => {
                let resolved = args
                    .get("resolved")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                Ok(json!(match arg("path") {
                    Ok(path) => check::check(Path::new(path), false, &resolved),
                    Err(_) => check::check(&installed(&root, arg("id")?)?, true, &resolved),
                }))
            }
            // What the theme's files look like now, for the live mode to poll.
            "theme_stamp" => Ok(json!(check::stamp(&installed(&root, arg("id")?)?))),
            // To the Trash, like a removed skill.
            "remove_theme" => {
                crate::skill_files::remove(&installed(&root, arg("id")?)?).map(|()| Value::Null)
            }
            _ => {
                std::fs::create_dir_all(&root).map_err(|e| format!("{}: {e}", root.display()))?;
                Ok(json!({ "path": root }))
            }
        }
    };
    Some(
        tokio::task::spawn_blocking(run)
            .await
            .unwrap_or_else(|e| Err(e.to_string())),
    )
}

#[cfg(test)]
mod tests;

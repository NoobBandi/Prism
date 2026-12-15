//! Repo map: a compact, ranked outline of a project's files and their most
//! important definitions, so the model can find its way around a large
//! project without reading every file.
//!
//! The design follows Aider's repo map (<https://aider.chat/docs/repomap.html>):
//! definitions and references are extracted from every source file, files
//! form a graph (an edge from each file that uses a name to each file that
//! defines it), the graph is ranked with PageRank personalised toward the
//! files and names the caller is interested in, and the best-ranked
//! definitions are fitted into a token budget by binary search.
//!
//! Unlike Aider no tree-sitter grammars are linked in: a small lexer blanks
//! comments and strings ([`lex`]) and a line-based extractor reads the
//! structure ([`extract`]). Rust, Go, Python and JavaScript/TypeScript have
//! symbols; other files appear by path only.
//!
//! Scanning respects `.gitignore` (and `.ignore`), skips hidden, vendored and
//! build folders, binary, lock and minified files, and stops at
//! [`MAX_FILES`] files or a deadline. Extracted tags are cached per workspace
//! (in memory) and reused while a file's mtime and size stay the same.

pub mod extract;
pub mod lex;
mod rank;

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use tokio_util::sync::CancellationToken;

pub use extract::{Def, FileTags, Kind};

/// Languages with symbol extraction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lang {
    Rust,
    Go,
    Python,
    /// JavaScript and TypeScript (incl. JSX/TSX).
    JsTs,
}

/// The language of a file by its extension.
pub fn lang_of(path: &str) -> Option<Lang> {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase())?;
    Some(match ext.as_str() {
        "rs" => Lang::Rust,
        "go" => Lang::Go,
        "py" | "pyi" => Lang::Python,
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" => Lang::JsTs,
        _ => return None,
    })
}

/// Files listed at most (the walk stops there).
pub const MAX_FILES: usize = 20_000;
/// Larger files are listed by path only.
pub const MAX_PARSE_BYTES: u64 = 1024 * 1024;
/// Default token budget of a map.
pub const DEFAULT_TOKENS: usize = 2048;
/// Smallest and largest budget a caller may ask for.
pub const MIN_TOKENS: usize = 256;
pub const MAX_TOKENS: usize = 16_384;

/// Folders that hold dependencies or build output, skipped even without a
/// `.gitignore` saying so.
const SKIP_DIRS: &[&str] = &[
    "node_modules", "bower_components", "jspm_packages", "vendor", "third_party", "target", "dist", "build", "out", "coverage",
    "__pycache__", "venv", "site-packages", "Pods", "Carthage", "DerivedData",
];

/// Extensions of files that are not worth listing at all (binary, media,
/// archives, lock files, source maps).
const SKIP_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "ico", "icns", "webp", "avif", "tiff", "psd", "pdf", "zip", "gz", "tgz", "bz2", "xz", "zst", "7z",
    "rar", "tar", "jar", "war", "class", "o", "a", "so", "dylib", "dll", "exe", "lib", "obj", "pdb", "wasm", "woff", "woff2", "ttf",
    "otf", "eot", "mp3", "mp4", "m4a", "wav", "ogg", "flac", "mov", "avi", "mkv", "webm", "sqlite", "db", "bin", "dat", "pyc", "pyo",
    "lock", "map", "DS_Store",
];
const SKIP_NAMES: &[&str] = &["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock"];

/// Whether a file (by its workspace-relative path) is left out of the map.
pub fn skipped_file(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if SKIP_NAMES.contains(&name) || name.contains(".min.") {
        return true;
    }
    match name.rsplit_once('.') {
        Some((_, ext)) => SKIP_EXTS.iter().any(|e| e.eq_ignore_ascii_case(ext)),
        None => false,
    }
}

/// One file of the workspace and what is known about its symbols (`None`:
/// listed by path only).
#[derive(Debug, Clone)]
pub struct IndexedFile {
    pub rel: String,
    pub tags: Option<Arc<FileTags>>,
}

/// Every mapped file of a workspace.
#[derive(Debug, Clone, Default)]
pub struct Index {
    /// Sorted by path.
    pub files: Vec<IndexedFile>,
    /// The walk stopped at [`MAX_FILES`] (or the deadline).
    pub truncated: bool,
    /// Some source files were not parsed before the deadline (they show by
    /// path only until a later call parses them).
    pub partial: bool,
    /// Files parsed by this call (not taken from the cache).
    pub parsed_now: usize,
}

impl Index {
    pub fn with_symbols(&self) -> usize {
        self.files.iter().filter(|f| f.tags.as_ref().is_some_and(|t| !t.defs.is_empty())).count()
    }
}

#[derive(Debug, Clone)]
struct Cached {
    mtime: Option<SystemTime>,
    size: u64,
    tags: Option<Arc<FileTags>>,
}

#[derive(Default)]
struct RepoCache {
    files: HashMap<String, Cached>,
}

/// Workspaces whose tags are kept: past this, the one used longest ago is
/// dropped (if it has been idle for a minute; parallel work in more folders
/// than this isn't made to rescan).
const MAX_CACHED_ROOTS: usize = 6;

/// A workspace's cache and when it was last used.
type CacheSlot = (Instant, Arc<Mutex<RepoCache>>);

/// Tags per workspace root, kept in memory.
static CACHES: LazyLock<Mutex<HashMap<PathBuf, CacheSlot>>> = LazyLock::new(Default::default);

fn cache_for(root: &Path) -> Arc<Mutex<RepoCache>> {
    let mut all = CACHES.lock().unwrap_or_else(|e| e.into_inner());
    if !all.contains_key(root) && all.len() >= MAX_CACHED_ROOTS {
        let oldest = all.iter().min_by_key(|(_, (used, _))| *used).filter(|(_, (used, _))| used.elapsed() > Duration::from_secs(60));
        if let Some(k) = oldest.map(|(k, _)| k.clone()) {
            all.remove(&k);
        }
    }
    let entry = all.entry(root.to_path_buf()).or_insert_with(|| (Instant::now(), Default::default()));
    entry.0 = Instant::now();
    entry.1.clone()
}

/// The walk stopped because the call was cancelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cancelled;

struct Walked {
    rel: String,
    abs: PathBuf,
    size: u64,
    mtime: Option<SystemTime>,
}

/// Files under `root/scope` (paths relative to `root`).
fn walk(root: &Path, scope: &str, deadline: Instant, cancel: Option<&CancellationToken>) -> Result<(Vec<Walked>, bool), Cancelled> {
    let walker = ignore::WalkBuilder::new(if scope.is_empty() { root.to_path_buf() } else { root.join(scope) })
        .hidden(true)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|e| {
            let dir = e.file_type().is_some_and(|t| t.is_dir());
            !(dir && e.depth() > 0 && SKIP_DIRS.iter().any(|d| e.file_name() == *d))
        })
        .build();
    let mut out = Vec::new();
    let mut truncated = false;
    for (n, entry) in walker.enumerate() {
        if n % 256 == 0 {
            if cancel.is_some_and(|c| c.is_cancelled()) {
                return Err(Cancelled);
            }
            if Instant::now() > deadline {
                truncated = true;
                break;
            }
        }
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else { continue };
        let rel = rel.to_string_lossy().replace('\\', "/");
        if skipped_file(&rel) {
            continue;
        }
        if out.len() >= MAX_FILES {
            truncated = true;
            break;
        }
        let meta = entry.metadata().ok();
        out.push(Walked {
            rel,
            abs: entry.path().to_path_buf(),
            size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
            mtime: meta.and_then(|m| m.modified().ok()),
        });
    }
    Ok((out, truncated))
}

/// Read and extract one file; `None` if it isn't worth parsing (binary,
/// minified, unreadable).
fn parse_file(abs: &Path, lang: Lang) -> Option<FileTags> {
    let mut bytes = Vec::new();
    std::fs::File::open(abs).ok()?.take(MAX_PARSE_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if crate::tools::util::looks_binary(&bytes[..bytes.len().min(8192)]) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    // Minified or generated bundles: very long lines.
    let lines = text.lines().count().max(1);
    if text.len() > 20_000 && text.len() / lines > 300 {
        return None;
    }
    Some(extract::extract(&text, lang))
}

/// Scan `root` (a canonical path), or only its folder `scope` (relative,
/// `None` or empty: everything), and extract tags of new or changed files.
/// Files not parsed by `deadline` are listed by path only (and parsed by a
/// later call).
pub fn index(root: &Path, scope: Option<&str>, deadline: Instant, cancel: Option<&CancellationToken>) -> Result<Index, Cancelled> {
    let scope = scope.map(norm_rel).unwrap_or_default();
    let cache = cache_for(root);
    // One build per workspace at a time; a second caller waits and then
    // finds everything cached.
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    let (walked, truncated) = walk(root, &scope, deadline, cancel)?;

    let mut files: Vec<IndexedFile> = Vec::with_capacity(walked.len());
    let mut todo: Vec<(usize, &Walked, Lang)> = Vec::new();
    for w in &walked {
        let hit = cache.files.get(&w.rel).filter(|c| c.mtime == w.mtime && c.size == w.size && w.mtime.is_some());
        match (hit, lang_of(&w.rel)) {
            (Some(c), _) => files.push(IndexedFile { rel: w.rel.clone(), tags: c.tags.clone() }),
            (None, Some(lang)) if w.size <= MAX_PARSE_BYTES => {
                todo.push((files.len(), w, lang));
                files.push(IndexedFile { rel: w.rel.clone(), tags: None });
            }
            (None, _) => {
                cache.files.insert(w.rel.clone(), Cached { mtime: w.mtime, size: w.size, tags: None });
                files.push(IndexedFile { rel: w.rel.clone(), tags: None });
            }
        }
    }

    // Parse in parallel; each worker takes the next file until the list or
    // the time runs out.
    let next = AtomicUsize::new(0);
    let results: Mutex<Vec<(usize, Option<FileTags>)>> = Mutex::new(Vec::with_capacity(todo.len()));
    let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8).min(todo.len().div_ceil(16)).max(1);
    if !todo.is_empty() {
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| {
                    let mut mine = Vec::new();
                    loop {
                        if Instant::now() > deadline || cancel.is_some_and(|c| c.is_cancelled()) {
                            break;
                        }
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(&(_, w, lang)) = todo.get(i) else { break };
                        mine.push((i, parse_file(&w.abs, lang)));
                    }
                    results.lock().unwrap_or_else(|e| e.into_inner()).extend(mine);
                });
            }
        });
    }
    if cancel.is_some_and(|c| c.is_cancelled()) {
        return Err(Cancelled);
    }
    let results = results.into_inner().unwrap_or_else(|e| e.into_inner());
    let parsed_now = results.len();
    let partial = parsed_now < todo.len();
    for (i, tags) in results {
        let (slot, w, _) = todo[i];
        let tags = tags.map(Arc::new);
        files[slot].tags = tags.clone();
        cache.files.insert(w.rel.clone(), Cached { mtime: w.mtime, size: w.size, tags });
    }
    // Forget files of the scanned folder that are gone (unless the walk
    // stopped early).
    if !truncated {
        let seen: HashSet<&str> = walked.iter().map(|w| w.rel.as_str()).collect();
        let prefix = format!("{scope}/");
        cache.files.retain(|k, _| seen.contains(k.as_str()) || !(scope.is_empty() || k.starts_with(&prefix)));
    }
    Ok(Index { files, truncated, partial, parsed_now })
}

/// What to map.
#[derive(Debug, Clone, Default)]
pub struct MapOptions {
    /// Paths (files or folders) and symbol names to rank toward.
    pub focus: Vec<String>,
    /// Token budget of the map body.
    pub max_tokens: usize,
    /// Only files under this workspace-relative folder.
    pub scope: Option<String>,
}

/// A rendered map.
#[derive(Debug, Clone)]
pub struct RepoMap {
    pub text: String,
    /// Files in the map's range (the scope, if any).
    pub total_files: usize,
    /// Files that appear in the text.
    pub shown_files: usize,
    /// Focus entries that matched neither a path nor a symbol.
    pub unmatched_focus: Vec<String>,
}

/// Render a map of an index.
pub fn render(index: &Index, opts: &MapOptions) -> RepoMap {
    rank::render(index, opts)
}

/// Normalise a workspace-relative path given by the model.
pub(crate) fn norm_rel(p: &str) -> String {
    let p = p.trim().replace('\\', "/");
    let p = p.trim_start_matches("./").trim_end_matches('/');
    if p == "." {
        String::new()
    } else {
        p.to_string()
    }
}

/// Largest automatic map (`repo_map.auto_tokens` is clamped to this).
pub const AUTO_MAX_TOKENS: usize = 4096;
/// Time the automatic map may take at the start of a conversation.
pub const AUTO_DEADLINE: Duration = Duration::from_secs(3);

/// The short map put into the first message of a conversation, or `None` when
/// the folder isn't a code project worth mapping (home folder, filesystem
/// root, fewer than three source files with definitions).
pub fn auto_map(cwd: &Path, max_tokens: usize, cancel: Option<&CancellationToken>) -> Option<String> {
    let root = crate::tools::util::canonical_root(cwd).ok()?;
    let home = dirs::home_dir().and_then(|h| crate::tools::util::canonical_root(&h).ok());
    if root.parent().is_none() || home.as_deref() == Some(root.as_path()) {
        return None;
    }
    let index = index(&root, None, Instant::now() + AUTO_DEADLINE, cancel).ok()?;
    if index.with_symbols() < 3 {
        return None;
    }
    let map = render(&index, &MapOptions { focus: Vec::new(), max_tokens: max_tokens.clamp(MIN_TOKENS, AUTO_MAX_TOKENS), scope: None });
    if map.text.trim().is_empty() {
        return None;
    }
    Some(format!(
        "<repo-map>\nA map of this project's files and main definitions (most used first; `line: first line of the definition`), made when the conversation started. It is not updated as files change; call the repo_map tool (optionally with `focus`) for a current or more detailed one.\n\n{}</repo-map>",
        map.text
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_and_skips() {
        assert_eq!(lang_of("a/b.rs"), Some(Lang::Rust));
        assert_eq!(lang_of("x.TSX"), Some(Lang::JsTs));
        assert_eq!(lang_of("x.pyi"), Some(Lang::Python));
        assert_eq!(lang_of("Makefile"), None);
        assert!(skipped_file("Cargo.lock"));
        assert!(skipped_file("web/app.min.js"));
        assert!(skipped_file("img/logo.PNG"));
        assert!(!skipped_file("src/main.rs"));
        assert!(!skipped_file("Makefile"));
        assert_eq!(norm_rel("./crates/engine/"), "crates/engine");
        assert_eq!(norm_rel("."), "");
    }
}

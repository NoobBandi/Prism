//! Shared helpers for built-in tools: workspace path resolution, argument
//! parsing, binary detection and unified diffs.

use std::path::{Component, Path, PathBuf};

use serde::de::DeserializeOwned;

use super::ToolError;

/// Parse a tool's JSON arguments into a typed struct.
pub fn parse_args<T: DeserializeOwned>(args: &serde_json::Value) -> Result<T, ToolError> {
    // Some models send the arguments object as a JSON-encoded string.
    if let serde_json::Value::String(s) = args {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(s) {
            if v.is_object() {
                return serde_json::from_value(v).map_err(|e| ToolError::InvalidArgs(e.to_string()));
            }
        }
    }
    serde_json::from_value(args.clone()).map_err(|e| ToolError::InvalidArgs(e.to_string()))
}

/// Canonical form of the workspace root.
pub fn canonical_root(cwd: &Path) -> Result<PathBuf, ToolError> {
    dunce(cwd.canonicalize().map_err(|e| ToolError::Failed(format!("workspace {} is not accessible: {e}", cwd.display())))?)
}

#[inline]
fn dunce(p: PathBuf) -> Result<PathBuf, ToolError> {
    // Strip the Windows verbatim prefix (`\\?\C:\...`) so paths stay readable and
    // comparable; no-op elsewhere.
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Ok(PathBuf::from(rest.to_string()));
            }
        }
    }
    Ok(p)
}

/// Lexically normalize `.` and `..` components (no filesystem access).
fn normalize_lexically(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                // Never pop past the root / prefix.
                let popped = matches!(out.components().next_back(), Some(Component::Normal(_)));
                if popped {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve `path` (relative to the workspace `cwd`, or absolute) to a canonical
/// absolute path that is guaranteed to lie inside the canonical workspace root.
///
/// Works for paths that do not exist yet: the longest existing ancestor is
/// canonicalized (resolving symlinks) and the remaining components appended.
/// Dangling symlinks are rejected because writing through them could escape
/// the workspace.
pub fn resolve_in_workspace(cwd: &Path, path: &str) -> Result<PathBuf, ToolError> {
    let root = canonical_root(cwd)?;
    let trimmed = path.trim();
    let raw = if trimmed.is_empty() { "." } else { trimmed };
    let expanded = expand_tilde(raw);
    let joined = if expanded.is_absolute() { expanded } else { root.join(expanded) };
    let normalized = normalize_lexically(&joined);

    // Walk up to the longest existing ancestor.
    let mut existing = normalized.clone();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let canon = loop {
        match existing.canonicalize() {
            Ok(c) => break dunce(c)?,
            Err(_) => {
                if existing.symlink_metadata().is_ok() {
                    // Exists as a link but its target does not: dangling symlink.
                    return Err(ToolError::OutsideWorkspace(format!("{path} is a link to a file that doesn't exist; file tools don't follow it.")));
                }
                match (existing.file_name().map(|s| s.to_os_string()), existing.parent()) {
                    (Some(name), Some(parent)) => {
                        rest.push(name);
                        existing = parent.to_path_buf();
                    }
                    _ => return Err(outside(path, &root)),
                }
            }
        }
    };
    let mut full = canon;
    for name in rest.into_iter().rev() {
        full.push(name);
    }
    if !full.starts_with(&root) {
        return Err(outside(path, &root));
    }
    Ok(full)
}

/// The error for a path outside the workspace: what is allowed, and what to
/// do instead (models used to retry the same path or guess at the rule).
fn outside(path: &str, root: &Path) -> ToolError {
    ToolError::OutsideWorkspace(format!(
        "{path} is outside the workspace ({}). The file tools (read_file, write_file, apply_patch, grep, list_dir) \
         only reach files inside it, and files attached to this conversation. Use a path inside the workspace; \
         for a file elsewhere, read it with the shell tool, or ask the user to attach it or open its folder.",
        root.display()
    ))
}

fn expand_tilde(p: &str) -> PathBuf {
    if p == "~" || p.starts_with("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(p.trim_start_matches('~').trim_start_matches('/'));
        }
    }
    PathBuf::from(p)
}

/// Workspace-relative display form (forward slashes). `"."` for the root.
pub fn display_rel(root: &Path, abs: &Path) -> String {
    match abs.strip_prefix(root) {
        Ok(r) if r.as_os_str().is_empty() => ".".to_string(),
        Ok(r) => r.to_string_lossy().replace('\\', "/"),
        Err(_) => abs.to_string_lossy().into_owned(),
    }
}

/// Heuristic binary detection: NUL byte in the first 8 KiB.
pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8192)].contains(&0)
}

/// Unified diff between two texts with `a/` and `b/` headers.
/// `old == None` means the file is being created; `new == None` deleted.
pub fn unified_diff(rel: &str, old: Option<&str>, new: Option<&str>) -> String {
    let o = old.unwrap_or("");
    let n = new.unwrap_or("");
    let a = if old.is_some() { format!("a/{rel}") } else { "/dev/null".to_string() };
    let b = if new.is_some() { format!("b/{rel}") } else { "/dev/null".to_string() };
    let diff = similar::TextDiff::from_lines(o, n);
    let body = diff.unified_diff().context_radius(3).missing_newline_hint(true).to_string();
    if body.is_empty() {
        return String::new();
    }
    format!("--- {a}\n+++ {b}\n{body}")
}

/// Line counts of a change: (added, removed). `None` means the file is absent
/// on that side (created / deleted).
pub fn line_stats(old: Option<&str>, new: Option<&str>) -> (u32, u32) {
    let diff = similar::TextDiff::from_lines(old.unwrap_or(""), new.unwrap_or(""));
    let (mut add, mut del) = (0u32, 0u32);
    for op in diff.iter_all_changes() {
        match op.tag() {
            similar::ChangeTag::Insert => add += 1,
            similar::ChangeTag::Delete => del += 1,
            similar::ChangeTag::Equal => {}
        }
    }
    (add, del)
}

/// A `FileChange` record for the UI.
pub fn file_change(rel: &str, old: Option<&str>, new: Option<&str>) -> prism_protocol::FileChange {
    use prism_protocol::FileChangeKind as K;
    let (added, removed) = line_stats(old, new);
    let mut diff = unified_diff(rel, old, new);
    if diff.len() > prism_protocol::FileChange::MAX_DIFF {
        diff.clear();
    }
    prism_protocol::FileChange {
        path: rel.to_string(),
        kind: match (old.is_some(), new.is_some()) {
            (false, _) => K::Created,
            (_, false) => K::Deleted,
            _ => K::Modified,
        },
        added,
        removed,
        diff,
        host: None,
        backup: None,
        note: None,
    }
}

/// Truncate a single line for display.
pub fn clip_line(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push_str(" …[line truncated]");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_stats_counts() {
        assert_eq!(line_stats(None, Some("a\nb\n")), (2, 0));
        assert_eq!(line_stats(Some("a\nb\nc\n"), Some("a\nB\nc\nd\n")), (2, 1));
        assert_eq!(line_stats(Some("x\n"), None), (0, 1));
        assert_eq!(file_change("f", Some("x"), Some("x")).added, 0);
    }

    #[test]
    fn resolve_basic() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        assert_eq!(resolve_in_workspace(&root, "a/b").unwrap(), root.join("a/b"));
        assert_eq!(resolve_in_workspace(&root, "a/new/x.txt").unwrap(), root.join("a/new/x.txt"));
        assert_eq!(resolve_in_workspace(&root, "a/../a/./b").unwrap(), root.join("a/b"));
        assert_eq!(resolve_in_workspace(&root, "").unwrap(), root);
        assert!(matches!(resolve_in_workspace(&root, "../x"), Err(ToolError::OutsideWorkspace(_))));
        assert!(matches!(resolve_in_workspace(&root, "/etc/passwd"), Err(ToolError::OutsideWorkspace(_))));
        assert!(matches!(resolve_in_workspace(&root, "a/../../x"), Err(ToolError::OutsideWorkspace(_))));
        let abs = root.join("a/b").to_string_lossy().into_owned();
        assert_eq!(resolve_in_workspace(&root, &abs).unwrap(), root.join("a/b"));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
        assert!(matches!(resolve_in_workspace(&root, "out/x"), Err(ToolError::OutsideWorkspace(_))));
        std::os::unix::fs::symlink("/nonexistent/zzz", root.join("dangling")).unwrap();
        assert!(matches!(resolve_in_workspace(&root, "dangling"), Err(ToolError::OutsideWorkspace(_))));
        std::fs::create_dir(root.join("real")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("inlink")).unwrap();
        assert_eq!(resolve_in_workspace(&root, "inlink/f").unwrap(), root.join("real/f"));
    }
}

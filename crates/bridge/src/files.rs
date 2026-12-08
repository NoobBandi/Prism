//! Workspace files for the side panel's viewer / editor (shared by the real
//! bridge and the mock dev server).
//!
//! Commands:
//! - `file_read { path, root? }`  → text (with mtime for conflict checks), an
//!   image as a data URL, or a note that the file is binary / too large.
//! - `file_write { path, root?, text, expected_mtime_ms? }` → saves; refuses
//!   with `changed_on_disk` when the file changed since it was read.
//! - `file_stat { path, root? }`  → existence, size and mtime (to notice
//!   changes made by the agent or another editor).
//! - `file_list { root, limit? }` → workspace-relative paths for quick open,
//!   skipping VCS / build / dependency folders.
//! - `file_preview { path, root? }` → a read-only document view: a PDF's bytes
//!   (base64, rendered by pdf.js in the UI), or Word / spreadsheet / slide
//!   content converted by [`crate::preview`]. Errors are short codes
//!   (`unsupported`, `bad_file`, `too_large`, `not_found`).
//!
//! Relative paths are resolved against `root` (the conversation's folder).
//! Only regular files are read or written; writes are user-initiated (the
//! panel's Save), never automatic.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use serde_json::{json, Value};

/// Editable text up to this size.
const TEXT_LIMIT: u64 = 8 * 1024 * 1024;
/// Images shown inline up to this size.
const IMAGE_LIMIT: u64 = 25 * 1024 * 1024;
/// PDFs handed to the viewer up to this size.
const PDF_LIMIT: u64 = 100 * 1024 * 1024;
/// Quick-open walks at most this many entries.
const LIST_LIMIT: usize = 20_000;

const SKIP_DIRS: &[&str] = &[
    ".git", ".hg", ".svn", "node_modules", "target", "target-app", "target-core", "dist", "build", ".next", ".nuxt",
    "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".gradle", ".idea", ".DS_Store", "Pods", ".cache",
];

fn arg<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn expand_home(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(h) = dirs::home_dir() {
            return h.join(rest);
        }
    }
    PathBuf::from(p)
}

/// Absolute path of `path` (relative paths are taken from `root`).
pub fn resolve(path: &str, root: Option<&str>) -> Result<PathBuf, String> {
    let p = expand_home(path);
    let abs = if p.is_absolute() {
        p
    } else {
        match root {
            Some(r) => expand_home(r).join(p),
            None => return Err("a relative path needs the conversation folder".into()),
        }
    };
    Ok(abs)
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn image_mime(name: &str) -> Option<&'static str> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        _ => return None,
    })
}

/// Documents the panel shows with a dedicated viewer (see preview.rs / PDF).
fn document_kind(name: &str) -> Option<&'static str> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "pdf" => "pdf",
        "docx" => "docx",
        "xlsx" | "xlsm" | "xls" | "ods" => "sheet",
        "csv" | "tsv" => "csv",
        "pptx" => "slides",
        _ => return None,
    })
}

fn looks_binary(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(8192)];
    head.contains(&0)
}

fn rel_of(abs: &Path, root: Option<&str>) -> Option<String> {
    let root = expand_home(root?);
    let root = root.canonicalize().unwrap_or(root);
    let abs = abs.canonicalize().unwrap_or_else(|_| abs.to_path_buf());
    abs.strip_prefix(&root).ok().map(|p| p.to_string_lossy().replace('\\', "/"))
}

fn read(args: &Value) -> Result<Value, String> {
    let path = arg(args, "path").ok_or("missing path")?;
    let root = arg(args, "root");
    let abs = resolve(path, root)?;
    let meta = std::fs::metadata(&abs).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "not_found".to_string(),
        std::io::ErrorKind::PermissionDenied => "permission_denied".to_string(),
        _ => e.to_string(),
    })?;
    if meta.is_dir() {
        return Err("is_directory".into());
    }
    let name = abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let base = json!({
        "path": abs.to_string_lossy(),
        "rel": rel_of(&abs, root),
        "name": name,
        "size": meta.len(),
        "mtime_ms": mtime_ms(&meta),
    });
    let mut out = base.as_object().cloned().unwrap_or_default();
    if let Some(kind) = document_kind(&name) {
        out.insert("kind".into(), json!("document"));
        out.insert("doc".into(), json!(kind));
        if kind == "csv" && meta.len() <= TEXT_LIMIT {
            let bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
            out.insert("text".into(), json!(String::from_utf8_lossy(&bytes)));
        }
        return Ok(Value::Object(out));
    }
    if let Some(mime) = image_mime(&name) {
        if meta.len() > IMAGE_LIMIT {
            out.insert("kind".into(), json!("too_large"));
            return Ok(Value::Object(out));
        }
        let bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        out.insert("kind".into(), json!("image"));
        out.insert("data_url".into(), json!(format!("data:{mime};base64,{b64}")));
        return Ok(Value::Object(out));
    }
    if meta.len() > TEXT_LIMIT {
        out.insert("kind".into(), json!("too_large"));
        return Ok(Value::Object(out));
    }
    let bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
    if looks_binary(&bytes) {
        out.insert("kind".into(), json!("binary"));
        return Ok(Value::Object(out));
    }
    let (text, lossy) = match String::from_utf8(bytes) {
        Ok(s) => (s, false),
        Err(e) => (String::from_utf8_lossy(e.as_bytes()).into_owned(), true),
    };
    let crlf = text.contains("\r\n");
    out.insert("kind".into(), json!("text"));
    out.insert("eol".into(), json!(if crlf { "crlf" } else { "lf" }));
    // A file that is not valid UTF-8 opens read-only so saving can't corrupt it.
    out.insert("readonly".into(), json!(lossy || meta.permissions().readonly()));
    out.insert("text".into(), json!(text));
    Ok(Value::Object(out))
}

fn write(args: &Value) -> Result<Value, String> {
    let path = arg(args, "path").ok_or("missing path")?;
    let abs = resolve(path, arg(args, "root"))?;
    let text = args.get("text").and_then(Value::as_str).ok_or("missing text")?;
    if abs.is_dir() {
        return Err("is_directory".into());
    }
    if let (Some(expected), Ok(meta)) = (args.get("expected_mtime_ms").and_then(Value::as_u64), std::fs::metadata(&abs)) {
        if mtime_ms(&meta) != expected {
            return Err("changed_on_disk".into());
        }
    }
    let eol_crlf = args.get("eol").and_then(Value::as_str) == Some("crlf");
    let body = if eol_crlf { text.replace("\r\n", "\n").replace('\n', "\r\n") } else { text.to_string() };
    // Write next to the file, then rename over it, so a crash never leaves half a file.
    let dir = abs.parent().ok_or("no parent folder")?;
    let tmp = dir.join(format!(".{}.prism-save", abs.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()));
    std::fs::write(&tmp, body.as_bytes()).map_err(|e| e.to_string())?;
    if let Ok(meta) = std::fs::metadata(&abs) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, &abs).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    let meta = std::fs::metadata(&abs).map_err(|e| e.to_string())?;
    Ok(json!({ "path": abs.to_string_lossy(), "size": meta.len(), "mtime_ms": mtime_ms(&meta) }))
}

fn stat(args: &Value) -> Result<Value, String> {
    let path = arg(args, "path").ok_or("missing path")?;
    let abs = resolve(path, arg(args, "root"))?;
    Ok(match std::fs::metadata(&abs) {
        Ok(m) => json!({ "exists": true, "is_dir": m.is_dir(), "size": m.len(), "mtime_ms": mtime_ms(&m) }),
        Err(_) => json!({ "exists": false }),
    })
}

fn list(args: &Value) -> Result<Value, String> {
    let root = expand_home(arg(args, "root").ok_or("missing root")?);
    if !root.is_dir() {
        return Err("not_found".into());
    }
    let limit = args.get("limit").and_then(Value::as_u64).map(|n| n as usize).unwrap_or(5000).min(LIST_LIMIT);
    let mut out = Vec::new();
    let mut stack = vec![root.clone()];
    let mut seen = 0usize;
    let mut truncated = false;
    'walk: while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            seen += 1;
            if seen > LIST_LIMIT {
                truncated = true;
                break 'walk;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(e.path());
                }
            } else if ft.is_file() {
                if let Ok(rel) = e.path().strip_prefix(&root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                    if out.len() >= limit {
                        truncated = true;
                        break 'walk;
                    }
                }
            }
        }
    }
    out.sort();
    Ok(json!({ "root": root.to_string_lossy(), "files": out, "truncated": truncated }))
}

fn preview(args: &Value) -> Result<Value, String> {
    let path = arg(args, "path").ok_or("missing path")?;
    let abs = resolve(path, arg(args, "root"))?;
    let meta = std::fs::metadata(&abs).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "not_found".to_string(),
        std::io::ErrorKind::PermissionDenied => "permission_denied".to_string(),
        _ => e.to_string(),
    })?;
    if meta.is_dir() {
        return Err("is_directory".into());
    }
    let name = abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let limit = match document_kind(&name) {
        Some("pdf") => PDF_LIMIT,
        Some("docx" | "sheet" | "slides") => crate::preview::MAX_PREVIEW_BYTES as u64,
        _ => return Err("unsupported".into()),
    };
    if meta.len() > limit {
        return Err("too_large".into());
    }
    let bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
    if document_kind(&name) == Some("pdf") {
        if !bytes.starts_with(b"%PDF") && !bytes[..bytes.len().min(1024)].windows(4).any(|w| w == b"%PDF") {
            return Err("bad_file".into());
        }
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(json!({ "kind": "pdf", "data": data, "size": bytes.len() }));
    }
    crate::preview::preview_document(&name, &bytes).map_err(|e| e.code().to_string())
}

/// Dispatch a `file_*` command; `None` when `cmd` is not one of them.
pub fn call(cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    Some(match cmd {
        "file_read" => read(args),
        "file_write" => write(args),
        "file_stat" => stat(args),
        "file_list" => list(args),
        "file_preview" => preview(args),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_write_roundtrip_with_conflict_check() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().to_string_lossy().into_owned();
        std::fs::create_dir_all(d.path().join("src")).unwrap();
        std::fs::write(d.path().join("src/a.rs"), "fn a() {}\r\n").unwrap();
        let r = call("file_read", &json!({ "path": "src/a.rs", "root": root })).unwrap().unwrap();
        assert_eq!(r["kind"], "text");
        assert_eq!(r["eol"], "crlf");
        assert_eq!(r["rel"], "src/a.rs");
        let m = r["mtime_ms"].as_u64().unwrap();
        // Saved with the file's own line endings.
        let w = call("file_write", &json!({ "path": "src/a.rs", "root": root, "text": "fn b() {}\n", "eol": "crlf", "expected_mtime_ms": m })).unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(d.path().join("src/a.rs")).unwrap(), "fn b() {}\r\n");
        // A stale mtime is refused.
        let stale = w["mtime_ms"].as_u64().unwrap() + 1;
        let e = call("file_write", &json!({ "path": "src/a.rs", "root": root, "text": "x", "expected_mtime_ms": stale })).unwrap().unwrap_err();
        assert_eq!(e, "changed_on_disk");
        assert!(!d.path().join("src/.a.rs.prism-save").exists());
    }

    #[test]
    fn kinds_and_list() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().to_string_lossy().into_owned();
        std::fs::write(d.path().join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        std::fs::write(d.path().join("pic.png"), [0x89, b'P', b'N', b'G']).unwrap();
        std::fs::write(d.path().join("r.pdf"), b"%PDF-1.4").unwrap();
        std::fs::create_dir_all(d.path().join("node_modules/x")).unwrap();
        std::fs::write(d.path().join("node_modules/x/i.js"), "x").unwrap();
        let k = |p: &str| call("file_read", &json!({ "path": p, "root": root })).unwrap().unwrap()["kind"].clone();
        assert_eq!(k("bin.dat"), "binary");
        assert_eq!(k("pic.png"), "image");
        assert_eq!(k("r.pdf"), "document");
        assert_eq!(call("file_read", &json!({ "path": "nope.txt", "root": root })).unwrap().unwrap_err(), "not_found");
        let l = call("file_list", &json!({ "root": root })).unwrap().unwrap();
        let files: Vec<String> = serde_json::from_value(l["files"].clone()).unwrap();
        assert_eq!(files, vec!["bin.dat", "pic.png", "r.pdf"]);
        assert!(call("file_read", &json!({ "path": "rel.txt" })).unwrap().is_err());
    }
}

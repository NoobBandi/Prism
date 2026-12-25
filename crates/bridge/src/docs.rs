//! The Documents page: one folder of Markdown notes (shared by the real
//! bridge and the mock dev server). The work on the files is in `prism-notes`;
//! which folder it is stands in `$PRISM_HOME/docs.json`, and the texts that
//! saves replaced under `$PRISM_HOME/docs-versions/`.
//!
//! Commands: see "Documents" in `docs/BRIDGE.md`. Errors are short codes.

use std::path::{Path, PathBuf};

use prism_config::prism_home;
use prism_notes::store::{Docs, Save};
use serde::Serialize;
use serde_json::{json, Value};

fn arg<'a>(args: &'a Value, k: &str) -> Result<&'a str, String> {
    args.get(k).and_then(Value::as_str).ok_or_else(|| format!("missing {k}"))
}

fn or_empty<'a>(args: &'a Value, k: &str) -> &'a str {
    args.get(k).and_then(Value::as_str).unwrap_or("")
}

fn out<T: Serialize>(r: Result<T, String>) -> Result<Value, String> {
    r.and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
}

/// The folder chosen, whether it is there now or not (a disk can be unplugged).
fn folder(home: &Path) -> Option<PathBuf> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(home.join("docs.json")).ok()?).ok()?;
    v["folder"].as_str().filter(|s| !s.is_empty()).map(PathBuf::from)
}

fn docs(home: &Path) -> Result<Docs, String> {
    let root = folder(home).ok_or("no_folder")?;
    // Each folder has its own old versions: two can hold a note of the same path.
    // (FNV-1a, written out: std's hash may change, and these names must not.)
    let id = root.to_string_lossy().bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    Ok(Docs::new(&root, home.join("docs-versions").join(format!("{id:016x}"))))
}

fn state(home: &Path) -> Value {
    let folder = folder(home);
    json!({
        "folder": folder,
        "exists": folder.as_ref().is_some_and(|f| f.is_dir()),
        "suggested": dirs::document_dir().or_else(dirs::home_dir).map(|d| d.join("Prism")),
    })
}

/// Takes a folder as the documents folder; `create`: a new, empty one.
fn open(home: &Path, args: &Value) -> Result<Value, String> {
    let path = arg(args, "path")?.trim();
    let path = match path.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().ok_or("bad_path")?.join(rest),
        None => PathBuf::from(path),
    };
    if !path.is_absolute() {
        return Err("bad_path".into());
    }
    if args["create"].as_bool() == Some(true) {
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    }
    let real = path.canonicalize().map_err(|_| "not_found")?;
    if !real.is_dir() {
        return Err("not_found".into());
    }
    // Everything somebody owns is not a folder of notes, nor are Prism's own files.
    let is = |p: Option<PathBuf>| p.and_then(|p| p.canonicalize().ok()).is_some_and(|p| p == real);
    if real.parent().is_none() || is(dirs::home_dir()) || home.canonicalize().is_ok_and(|h| real.starts_with(h)) {
        return Err("not_this_folder".into());
    }
    std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let tmp = home.join("docs.json.tmp");
    std::fs::write(&tmp, json!({ "folder": path }).to_string()).and_then(|()| std::fs::rename(&tmp, home.join("docs.json"))).map_err(|e| e.to_string())?;
    Ok(state(home))
}

/// The file "open in another app" may open: a note, picture or document that
/// is really in the documents folder. Never something that would run.
pub fn file_to_open(path: &str) -> Result<PathBuf, String> {
    openable(&prism_home(), path)
}

fn openable(home: &Path, path: &str) -> Result<PathBuf, String> {
    const KINDS: &[&str] = &[
        "md", "markdown", "txt", "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "pdf", "csv", "tsv", "docx", "xlsx", "pptx", "mp3", "m4a", "wav", "mp4", "mov",
    ];
    let abs = docs(home)?.place(path)?;
    let ext = abs.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !KINDS.contains(&ext.as_str()) || !abs.is_file() {
        return Err("unsupported".into());
    }
    Ok(abs)
}

/// Dispatch a `docs_*` command; `None` when `cmd` is not one of them.
pub fn call(cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    call_in(&prism_home(), cmd, args)
}

fn call_in(home: &Path, cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    let path = || arg(args, "path");
    Some(match cmd {
        "docs_state" => Ok(state(home)),
        "docs_open" => open(home, args),
        "docs_tree" => docs(home).and_then(|d| d.tree()).map(|(entries, truncated)| json!({ "entries": entries, "truncated": truncated })),
        "docs_read" => docs(home).and_then(|d| out(d.read(path()?))),
        "docs_save" => docs(home).and_then(|d| {
            out(d.save(&Save {
                path: path()?,
                text: arg(args, "text")?,
                crlf: args["eol"] == "crlf",
                expected_mtime_ms: args["expected_mtime_ms"].as_u64(),
                keep: args["keep"].as_bool() == Some(true),
            }))
        }),
        "docs_new" => docs(home).and_then(|d| out(d.create(or_empty(args, "dir"), arg(args, "title")?, or_empty(args, "text")))),
        "docs_new_folder" => docs(home).and_then(|d| out(d.create_folder(or_empty(args, "dir"), arg(args, "name")?))),
        "docs_rename" => docs(home).and_then(|d| out(d.rename(path()?, arg(args, "name")?))),
        "docs_move" => docs(home).and_then(|d| out(d.move_to(path()?, or_empty(args, "dir")))),
        "docs_trash" => docs(home).and_then(|d| out(d.trash(path()?))),
        "docs_versions" => docs(home).and_then(|d| out(d.versions(path()?))),
        "docs_keep" => docs(home).and_then(|d| out(d.keep_text(path()?, arg(args, "text")?))),
        "docs_version_text" => docs(home).and_then(|d| out(d.version_text(path()?, args["at_ms"].as_u64().ok_or("missing at_ms")?))),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_chosen_once_and_used() {
        let d = tempfile::tempdir().unwrap();
        let (home, notes) = (d.path().join("home"), d.path().join("Notes"));
        let call = |c: &str, a: Value| call_in(&home, c, &a).unwrap();
        assert_eq!(call("docs_state", json!({})).unwrap()["folder"], Value::Null);
        assert_eq!(call("docs_tree", json!({})).unwrap_err(), "no_folder");
        assert_eq!(call("docs_open", json!({ "path": notes })).unwrap_err(), "not_found");
        assert_eq!(call("docs_open", json!({ "path": notes, "create": true })).unwrap()["exists"], true);
        let e = call("docs_new", json!({ "title": "筆記", "text": "一\n" })).unwrap();
        assert_eq!(e["path"], "筆記.md");
        let n = call("docs_read", json!({ "path": "筆記.md" })).unwrap();
        assert_eq!((n["text"].as_str(), n["readonly"].as_bool()), (Some("一\n"), Some(false)));
        let s = json!({ "path": "筆記.md", "text": "二\n", "eol": "lf", "expected_mtime_ms": n["mtime_ms"] });
        assert_eq!(call("docs_save", s).unwrap()["path"], "筆記.md");
        let v = call("docs_versions", json!({ "path": "筆記.md" })).unwrap();
        assert_eq!(call("docs_version_text", json!({ "path": "筆記.md", "at_ms": v[0]["at_ms"] })).unwrap(), "一\n");
        assert_eq!(call("docs_tree", json!({})).unwrap()["entries"].as_array().unwrap().len(), 1, "old versions are kept elsewhere");
        std::fs::rename(&notes, d.path().join("away")).unwrap();
        let st = call("docs_state", json!({})).unwrap();
        assert_eq!((st["exists"].as_bool(), st["folder"].is_string()), (Some(false), true), "the choice stays while the disk is away");
        assert!(call_in(&home, "file_read", &json!({})).is_none());
    }

    #[test]
    fn folders_that_are_no_place_for_notes() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("home");
        std::fs::create_dir_all(home.join("x")).unwrap();
        let top = home.ancestors().last().unwrap().to_path_buf();
        for p in [top, dirs::home_dir().unwrap(), home.clone(), home.join("x")] {
            assert_eq!(open(&home, &json!({ "path": p })).unwrap_err(), "not_this_folder", "{p:?}");
        }
        assert_eq!(open(&home, &json!({ "path": "notes" })).unwrap_err(), "bad_path");
        assert!(folder(&home).is_none());
    }

    #[test]
    fn only_documents_open_in_another_app() {
        let d = tempfile::tempdir().unwrap();
        let (home, notes) = (d.path().join("home"), d.path().join("Notes"));
        open(&home, &json!({ "path": notes, "create": true })).unwrap();
        for f in ["a.md", "run.command", "x.app", "b.PDF"] {
            std::fs::write(notes.join(f), "x").unwrap();
        }
        assert!(openable(&home, "a.md").is_ok() && openable(&home, "b.PDF").is_ok());
        for f in ["run.command", "x.app", "none.md", "../home/docs.json"] {
            assert!(openable(&home, f).is_err(), "{f}");
        }
    }
}

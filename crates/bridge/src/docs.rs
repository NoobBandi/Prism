//! The Documents page: one folder of Markdown notes (shared by the real
//! bridge and the mock dev server). The work on the files is in `prism-notes`;
//! which folder it is stands in `$PRISM_HOME/docs.json`, and the texts that
//! saves replaced under `$PRISM_HOME/docs-versions/`.
//!
//! Commands: see "Documents" in `docs/BRIDGE.md`. Errors are short codes.

use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use prism_config::prism_home;
use prism_notes::index::{Index, LinkKind};
use prism_notes::layout::{moved, places};
use prism_notes::shared::{docs, move_with_links, relink, undo, with_index, Settings, Undo};
use prism_notes::store::{picture_kind, Docs, Save};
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

/// Where `docs_rename` (`name`) or `docs_move` (`dir`) would put it.
fn target(d: &Docs, args: &Value) -> Result<String, String> {
    let path = arg(args, "path")?;
    match args.get("name").and_then(Value::as_str) {
        Some(name) => d.renamed(path, name),
        None => d.moved(path, or_empty(args, "dir")),
    }
}

/// Renames or moves; with `links`, the links to it in other notes go along.
fn relocate(home: &Path, d: &Docs, args: &Value) -> Result<Value, String> {
    let path = arg(args, "path")?;
    let to = target(d, args)?;
    let done = move_with_links(d, path, &to, args["links"].as_bool() == Some(true))?;
    moved(home, d.root(), path, &to);
    out(Ok(done))
}

/// What stands around a note: who links to it, who only names it, its parts.
fn about(i: &Index, path: &str) -> Result<Value, String> {
    let n = i.note(path).ok_or("not_found")?;
    Ok(json!({ "headings": n.headings, "tags": n.tags, "aliases": n.aliases, "backlinks": i.backlinks(path), "unlinked": i.unlinked(path, 50) }))
}

/// All notes and their links; with `places`, where each stands in the picture.
fn graph(home: &Path, d: &Docs, args: &Value) -> Result<Value, String> {
    let g = with_index(d, |i| i.graph());
    let list = |k: &str| -> Vec<String> { args[k].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect() };
    let at = if args["places"] == true { places(home, d.root(), &g, &list("folders"), args["again"] == true) } else { Vec::new() };
    let nodes: Vec<Value> = g.nodes.iter().enumerate().map(|(i, n)| {
        let mut v = json!({ "path": n.path, "title": n.title, "degree": n.degree });
        if n.missing {
            v["missing"] = json!(true);
        }
        if let Some(p) = at.get(i) {
            v["at"] = json!(p);
        }
        v
    }).collect();
    let links: Vec<[usize; 2]> = g.edges.iter().map(|e| [e.from, e.to]).collect();
    Ok(json!({ "nodes": nodes, "links": links }))
}

/// Pictures up to this size are taken in and shown (`files.rs` shows as much).
pub const PICTURE_LIMIT: usize = 25 * 1024 * 1024;

/// A picture for a note: `data` (base64) or the `path` of a file on this
/// computer, copied into `dir`. A file that is in the folder already stays there.
fn add_picture(d: &Docs, args: &Value) -> Result<Value, String> {
    let Some(path) = args.get("path").and_then(Value::as_str) else {
        let data = arg(args, "data")?;
        if data.len() / 4 * 3 > PICTURE_LIMIT + 3 {
            return Err("picture_too_large".into());
        }
        let bytes = B64.decode(data).map_err(|_| "not_a_picture")?;
        return out(d.add_picture(or_empty(args, "dir"), arg(args, "name")?, &bytes, None));
    };
    let path = match path.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().ok_or("bad_path")?.join(rest),
        None => PathBuf::from(path),
    };
    let meta = std::fs::metadata(&path).ok().filter(|m| path.is_absolute() && m.is_file()).ok_or("not_found")?;
    if meta.len() > PICTURE_LIMIT as u64 {
        return Err("picture_too_large".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| if e.kind() == std::io::ErrorKind::PermissionDenied { "permission_denied".to_string() } else { e.to_string() })?;
    if let Some(rel) = d.inside(&path) {
        picture_kind(&bytes).ok_or("not_a_picture")?;
        return Ok(json!({ "path": rel, "size": meta.len() }));
    }
    out(d.add_picture(or_empty(args, "dir"), &path.file_name().unwrap_or_default().to_string_lossy(), &bytes, Some(&path)))
}

/// A picture from the web, for the page to show: it may load none itself.
pub fn picture_url(bytes: &[u8]) -> Result<Value, String> {
    let (mime, _) = picture_kind(bytes).ok_or("not_a_picture")?;
    Ok(json!(format!("data:{mime};base64,{}", B64.encode(bytes))))
}

fn state(home: &Path) -> Value {
    let s = Settings::load(home);
    json!({
        "folder": s.folder,
        "exists": s.folder.as_ref().is_some_and(|f| f.is_dir()),
        "ai": s.ai,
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
    Settings { folder: Some(path), ..Settings::load(home) }.save(home)?;
    Ok(state(home))
}

/// What the engine has to know: the page is switched on (`on`), and whether
/// conversations may use the notes (`ai`).
fn set_use(home: &Path, args: &Value) -> Result<Value, String> {
    let old = Settings::load(home);
    let new = Settings { on: args["on"].as_bool().unwrap_or(old.on), ai: args["ai"].as_bool().unwrap_or(old.ai), ..old.clone() };
    if new != old {
        new.save(home)?;
    }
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
        "docs_use" => set_use(home, args),
        "docs_undo" => docs(home).and_then(|d| {
            let u: Undo = serde_json::from_value(args["undo"].clone()).map_err(|e| e.to_string())?;
            undo(&d, path()?, &u, args["force"] == true).map(|()| Value::Null)
        }),
        "docs_tree" => docs(home).and_then(|d| d.tree().map(|(entries, truncated)| json!({ "entries": entries, "truncated": truncated, "order": d.order() }))),
        "docs_arrange" => docs(home).and_then(|d| {
            let names = serde_json::from_value(args["names"].clone()).map_err(|_| "names is required")?;
            d.arrange(or_empty(args, "dir"), names).map(|()| Value::Null)
        }),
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
        "docs_rename" => arg(args, "name").and_then(|_| relocate(home, &docs(home)?, args)),
        "docs_move" => docs(home).and_then(|d| {
            let mut args = args.clone();
            args.as_object_mut().map(|a| a.remove("name"));
            relocate(home, &d, &args)
        }),
        "docs_touches" => docs(home).and_then(|d| {
            let (path, to) = (path()?, target(&d, args)?);
            let plan = with_index(&d, |i| i.rename_edits(path, &to));
            Ok(plan.iter().map(|n| json!({ "path": n.path, "links": n.edits.len() })).collect())
        }),
        "docs_headings_used" => docs(home).and_then(|d| {
            let (path, text) = (path()?, arg(args, "text")?);
            Ok(json!(with_index(&d, |i| i.headings_used(path, text))))
        }),
        "docs_relink" => docs(home).and_then(|d| {
            let (path, text) = (path()?, arg(args, "text")?);
            let parts = serde_json::from_value(args["parts"].clone()).map_err(|_| "parts is required")?;
            let only: Option<Vec<String>> = serde_json::from_value(args["only"].clone()).map_err(|e| e.to_string())?;
            let own = with_index(&d, |i| i.relink_text(path, text, &parts));
            // The page counts as JavaScript does.
            let at = |byte: usize| text[..byte].encode_utf16().count();
            let own: Vec<Value> = own.iter().map(|e| json!({ "from": at(e.start), "to": at(e.end), "insert": e.text })).collect();
            let links = relink(&d, path, &parts, only.as_deref());
            Ok(json!({ "own": own, "changed": links.changed, "left": links.left }))
        }),
        "docs_names" => docs(home).map(|d| with_index(&d, |i| i.list().into_iter().map(|n| json!({ "path": n.path, "title": n.title, "aliases": n.aliases })).collect())),
        "docs_tags" => docs(home).and_then(|d| out(Ok(with_index(&d, |i| i.tags())))),
        "docs_props" => docs(home).and_then(|d| out(Ok(with_index(&d, |i| i.props())))),
        "docs_about" => docs(home).and_then(|d| with_index(&d, |i| about(i, path()?))),
        "docs_graph" => docs(home).and_then(|d| graph(home, &d, args)),
        "docs_resolve" => docs(home).and_then(|d| {
            let to = arg(args, "target")?;
            let kind = if args["markdown"] == true { LinkKind::Markdown } else { LinkKind::Wiki };
            Ok(json!(with_index(&d, |i| i.resolve(or_empty(args, "from"), to, kind).map(str::to_string))))
        }),
        "docs_search" => docs(home).and_then(|d| out(Ok(with_index(&d, |i| i.search(or_empty(args, "query"), args["limit"].as_u64().unwrap_or(50).min(200) as usize))))),
        "docs_add_picture" => docs(home).and_then(|d| add_picture(&d, args)),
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
    fn pictures_come_in_as_bytes_or_from_a_path() {
        let d = tempfile::tempdir().unwrap();
        let (home, notes, away) = (d.path().join("home"), d.path().join("Notes"), d.path().join("店 面.png"));
        let call = |cmd: &str, args: Value| call_in(&home, cmd, &args).unwrap();
        call("docs_open", json!({ "path": notes, "create": true })).unwrap();
        let png = b"\x89PNG\r\n\x1a\n1";
        std::fs::write(&away, png).unwrap();
        let e = call("docs_add_picture", json!({ "dir": "附件", "name": "image.png", "data": B64.encode(png) })).unwrap();
        assert_eq!(e["path"], "附件/image.png");
        let from = |p: &Path| call("docs_add_picture", json!({ "dir": "附件", "path": p }));
        assert_eq!(from(&away).unwrap()["path"], "附件/店 面.png");
        assert!(away.is_file(), "it stays where it was");
        std::fs::write(&away, b"\x89PNG\r\n\x1a\n2").unwrap();
        assert_eq!(std::fs::read(notes.join("附件/店 面.png")).unwrap(), png, "what happens to it later is not the note's");
        std::fs::write(&away, png).unwrap();
        std::fs::write(notes.join("在這.png"), png).unwrap();
        assert_eq!(from(&notes.join("在這.png")).unwrap()["path"], "在這.png", "one of the folder is not copied");
        assert_eq!(from(&d.path().join("no.png")).unwrap_err(), "not_found");
        assert_eq!(from(Path::new("no.png")).unwrap_err(), "not_found");
        std::fs::write(d.path().join("key.png"), "secret").unwrap();
        assert_eq!(from(&d.path().join("key.png")).unwrap_err(), "not_a_picture");
        assert_eq!(picture_url(png).unwrap(), format!("data:image/png;base64,{}", B64.encode(png)));
        assert_eq!(picture_url(b"<html>").unwrap_err(), "not_a_picture");
    }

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
    fn links_follow_a_heading_that_was_renamed() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("home");
        let call = |cmd: &str, args: Value| call_in(&home, cmd, &args).unwrap();
        call("docs_open", json!({ "path": d.path().join("Notes"), "create": true })).unwrap();
        for (title, text) in [("A", "## 冬\n"), ("B", "[[A#冬]]\n"), ("C", "[[A#冬|x]]\n")] {
            call("docs_new", json!({ "title": title, "text": text })).unwrap();
        }
        let text = "## 夏\n😀 [[#冬]]\n";
        assert_eq!(call("docs_headings_used", json!({ "path": "A.md", "text": text })).unwrap(), json!(["冬"]));
        let to = |a: &str, b: &str, only: Value| call("docs_relink", json!({ "path": "A.md", "text": text, "parts": { a: b }, "only": only })).unwrap();
        assert_eq!(to("冬", "夏", Value::Null), json!({ "own": [{ "from": 11, "to": 12, "insert": "夏" }], "changed": ["B.md", "C.md"], "left": [] }));
        assert_eq!(to("夏", "冬", json!(["C.md"]))["changed"], json!(["C.md"]));
        let read = |p: &str| call("docs_read", json!({ "path": p })).unwrap()["text"].clone();
        assert_eq!((read("A.md"), read("B.md"), read("C.md")), (json!("## 冬\n"), json!("[[A#夏]]\n"), json!("[[A#冬|x]]\n")));
        assert_eq!(call("docs_versions", json!({ "path": "B.md" })).unwrap().as_array().unwrap().len(), 1);
    }

    #[test]
    fn what_conversations_may_use_and_taking_a_change_back() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("home");
        let call = |cmd: &str, args: Value| call_in(&home, cmd, &args).unwrap();
        call("docs_use", json!({ "on": true })).unwrap();
        call("docs_open", json!({ "path": d.path().join("Notes"), "create": true })).unwrap();
        assert!(prism_notes::shared::docs_for_ai(&home).is_some(), "choosing a folder leaves the switch alone");
        assert_eq!(call("docs_use", json!({ "ai": false })).unwrap()["ai"], false);
        assert!(prism_notes::shared::docs_for_ai(&home).is_none());
        let made = call("docs_new", json!({ "title": "A", "text": "one\n" })).unwrap();
        let e = call("docs_save", json!({ "path": "A.md", "text": "two\n", "keep": true })).unwrap();
        let version = &call("docs_versions", json!({ "path": "A.md" })).unwrap()[0]["at_ms"];
        assert_eq!(call("docs_undo", json!({ "path": "A.md", "undo": { "mtime_ms": 1, "version": version } })).unwrap_err(), "changed_since");
        call("docs_undo", json!({ "path": "A.md", "undo": { "mtime_ms": e["mtime_ms"], "version": version } })).unwrap();
        assert_eq!(call("docs_read", json!({ "path": "A.md" })).unwrap()["text"], "one\n");
        assert!(made["mtime_ms"].is_u64());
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
        assert!(Settings::load(&home).folder.is_none());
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

    #[test]
    fn links_are_found_and_follow_a_rename() {
        let d = tempfile::tempdir().unwrap();
        let (home, notes) = (d.path().join("home"), d.path().join("Notes"));
        let call = |c: &str, a: Value| call_in(&home, c, &a).unwrap();
        call("docs_open", json!({ "path": notes, "create": true })).unwrap();
        call("docs_new_folder", json!({ "name": "計畫" })).unwrap();
        call("docs_new", json!({ "title": "成本", "dir": "計畫", "text": "# 算法\n每杯 38 元\n" })).unwrap();
        call("docs_new", json!({ "title": "菜單", "text": "看 [[成本#算法|這裡]]\n" })).unwrap();
        call("docs_new", json!({ "title": "日記", "text": "今天想了成本。\n" })).unwrap();
        let a = call("docs_about", json!({ "path": "計畫/成本.md" })).unwrap();
        assert_eq!((a["backlinks"][0]["path"].as_str(), a["unlinked"][0]["path"].as_str(), a["headings"][0]["text"].as_str()), (Some("菜單.md"), Some("日記.md"), Some("算法")));
        assert_eq!(call("docs_resolve", json!({ "from": "菜單.md", "target": "成本" })).unwrap(), "計畫/成本.md");
        assert_eq!(call("docs_resolve", json!({ "from": "菜單.md", "target": "沒有" })).unwrap(), Value::Null);
        assert_eq!(call("docs_resolve", json!({ "from": "計畫/成本.md", "target": "../菜單.md", "markdown": true })).unwrap(), "菜單.md");
        assert_eq!(call("docs_search", json!({ "query": "38" })).unwrap()[0]["path"], "計畫/成本.md");
        assert_eq!(call("docs_names", json!({})).unwrap().as_array().unwrap().len(), 3);
        assert_eq!(call("docs_tags", json!({})).unwrap(), json!([]));
        call("docs_save", json!({ "path": "日記.md", "text": "---\ntags:\n  - 開店/日記\n---\n今天想了成本。\n" })).unwrap();
        assert_eq!(call("docs_tags", json!({})).unwrap(), json!([{ "tag": "開店", "count": 0, "total": 1 }, { "tag": "開店/日記", "count": 1, "total": 1 }]));
        let g = call("docs_graph", json!({})).unwrap();
        assert_eq!(g["links"], json!([[1, 2]]));
        assert_eq!((&g["nodes"][2]["path"], &g["nodes"][2]["at"], home.join("docs-graph.json").exists()), (&json!("計畫/成本.md"), &Value::Null, false));
        let g = call("docs_graph", json!({ "places": true, "folders": ["計畫"] })).unwrap();
        assert!(g["nodes"][2]["at"][0].is_f64() && home.join("docs-graph.json").exists());
        let to = json!({ "path": "計畫/成本.md", "name": "試算", "links": true });
        assert_eq!(call("docs_touches", to.clone()).unwrap(), json!([{ "path": "菜單.md", "links": 1 }]));
        let e = call("docs_rename", to).unwrap();
        assert_eq!((e["path"].as_str(), &e["links"]), (Some("計畫/試算.md"), &json!({ "changed": ["菜單.md"], "left": [] })));
        assert_eq!(std::fs::read_to_string(notes.join("菜單.md")).unwrap(), "看 [[試算#算法|這裡]]\n");
        // Without `links` nothing but the name changes.
        call("docs_rename", json!({ "path": "計畫/試算.md", "name": "成本" })).unwrap();
        assert_eq!(call("docs_resolve", json!({ "target": "試算" })).unwrap(), Value::Null);
    }
}

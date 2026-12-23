//! Settings › Skills: bringing skills in from a folder, a `.zip` / `.skill`
//! archive or a `SKILL.md`, the ones Claude and Codex have, and removing one.

use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

use prism_engine::skills::parse_frontmatter;
use serde_json::{json, Value};

const MAX_FILES: usize = 2000;
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// A folder with a readable `SKILL.md`: its name and description.
fn read(dir: &Path) -> Result<(String, String), String> {
    let text = std::fs::read_to_string(dir.join("SKILL.md")).map_err(|e| format!("SKILL.md: {e}"))?;
    let folder = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    parse_frontmatter(&text, &folder)
}

/// The skills in `dir`: itself, or its folders (one or two levels down, as
/// archives often wrap everything in a folder).
fn skills_in(dir: &Path) -> Vec<PathBuf> {
    if dir.join("SKILL.md").is_file() {
        return vec![dir.to_path_buf()];
    }
    let folders = |d: &Path| -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = std::fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        v.sort();
        v
    };
    let first = folders(dir);
    let direct: Vec<PathBuf> = first.iter().filter(|p| p.join("SKILL.md").is_file()).cloned().collect();
    if !direct.is_empty() {
        return direct;
    }
    first.iter().flat_map(|d| folders(d)).filter(|p| p.join("SKILL.md").is_file()).collect()
}

/// A folder name for skill `name` (`/`, spaces and `$` can't be in one).
fn folder_name(name: &str) -> Result<&str, String> {
    let ok = !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', ':']) && name != "..";
    ok.then_some(name).ok_or_else(|| format!("a skill can't be named {name}"))
}

struct Budget {
    files: usize,
    bytes: u64,
}

impl Budget {
    fn take(&mut self, bytes: u64) -> Result<(), String> {
        self.files += 1;
        self.bytes += bytes;
        if self.files > MAX_FILES || self.bytes > MAX_BYTES {
            return Err(format!("too large for a skill (at most {MAX_FILES} files, {} MB)", MAX_BYTES / 1024 / 1024));
        }
        Ok(())
    }
}

/// Copies a folder. Links are left out: they could lead anywhere.
fn copy_dir(from: &Path, to: &Path, budget: &mut Budget) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for e in std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?.flatten() {
        let (src, dst) = (e.path(), to.join(e.file_name()));
        let kind = e.file_type().map_err(|e| e.to_string())?;
        if kind.is_dir() {
            if e.file_name() != ".git" {
                copy_dir(&src, &dst, budget)?;
            }
        } else if kind.is_file() {
            budget.take(e.metadata().map(|m| m.len()).unwrap_or(0))?;
            std::fs::copy(&src, &dst).map_err(|e| format!("{}: {e}", src.display()))?;
        }
    }
    Ok(())
}

fn unzip(bytes: &[u8], to: &Path) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("not a readable zip file: {e}"))?;
    let mut budget = Budget { files: 0, bytes: 0 };
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
        // Absolute paths and `..` don't leave the folder.
        let Some(rel) = f.enclosed_name() else { continue };
        if f.is_dir() || f.is_symlink() || rel.starts_with("__MACOSX") {
            continue;
        }
        let dst = to.join(rel);
        if let Some(d) = dst.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        // The size an archive claims isn't trusted.
        let mut data = Vec::new();
        (&mut f).take(MAX_BYTES - budget.bytes + 1).read_to_end(&mut data).map_err(|e| e.to_string())?;
        budget.take(data.len() as u64)?;
        std::fs::write(&dst, data).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Copy the skill (or skills) at `src` into `dest` (`$PRISM_HOME/skills`).
/// Returns the names added.
pub fn import(src: &Path, dest: &Path) -> Result<Vec<String>, String> {
    std::fs::create_dir_all(dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    // Put together beside its place, so a copy that fails leaves nothing behind.
    let work = dest.join(format!(".import-{}", uuid::Uuid::new_v4().simple()));
    let out = import_with(src, dest, &work);
    let _ = std::fs::remove_dir_all(&work);
    out
}

fn import_with(src: &Path, dest: &Path, work: &Path) -> Result<Vec<String>, String> {
    let unpacked = work.join("src");
    let ext = src.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let from = if src.is_dir() {
        src.to_path_buf()
    } else {
        let bytes = std::fs::read(src).map_err(|e| format!("{}: {e}", src.display()))?;
        if ext == "zip" || ext == "skill" {
            // A flat archive's skill is named after the file.
            let dir = unpacked.join(src.file_stem().map(|s| s.to_os_string()).unwrap_or_else(|| "skill".into()));
            unzip(&bytes, &dir)?;
            dir
        } else {
            let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            // SKILL.md itself is named after its folder.
            let named = if stem.eq_ignore_ascii_case("skill") { src.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or(stem) } else { stem };
            let dir = unpacked.join(named.replace(char::is_whitespace, "-"));
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            std::fs::write(dir.join("SKILL.md"), bytes).map_err(|e| e.to_string())?;
            dir
        }
    };
    let list = skills_in(&from);
    if list.is_empty() {
        return Err("there is no SKILL.md in it".into());
    }
    let mut ready = Vec::new();
    let mut budget = Budget { files: 0, bytes: 0 };
    for dir in &list {
        let (name, _) = read(dir).map_err(|e| if list.len() > 1 { format!("{}: {e}", dir.file_name().unwrap_or_default().to_string_lossy()) } else { e })?;
        let target = dest.join(folder_name(&name)?);
        if target.exists() || ready.iter().any(|(n, _, _)| n == &name) {
            return Err(format!("a skill folder named {name} already exists"));
        }
        let staged = work.join("ready").join(&name);
        copy_dir(dir, &staged, &mut budget)?;
        ready.push((name, staged, target));
    }
    for (_, staged, target) in &ready {
        std::fs::rename(staged, target).map_err(|e| format!("{}: {e}", target.display()))?;
    }
    Ok(ready.into_iter().map(|(n, _, _)| n).collect())
}

/// Skills in Claude's and Codex's own folders, which Prism doesn't read.
pub fn found(home: &Path) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for (app, root) in [("Claude", ".claude"), ("Codex", ".codex")] {
        let root = home.join(root).join("skills");
        let mut dirs: Vec<PathBuf> = std::fs::read_dir(&root).into_iter().flatten().flatten().map(|e| e.path()).collect();
        dirs.sort();
        for d in dirs {
            // `.system` and the like are the app's own.
            if d.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')) {
                continue;
            }
            let Ok((name, description)) = read(&d) else { continue };
            if !out.iter().any(|x| x["name"] == name) {
                out.push(json!({ "app": app, "name": name, "description": description, "path": d }));
            }
        }
    }
    out
}

/// The folder of the skill whose `SKILL.md` is `file`, if it may be removed:
/// `known` are the files Prism lists.
pub fn removable<'a>(file: &'a Path, known: &[PathBuf]) -> Result<&'a Path, String> {
    if !known.iter().any(|k| k == file) || file.file_name().is_none_or(|n| n != "SKILL.md") {
        return Err("that skill isn't in the list any more".into());
    }
    file.parent().ok_or_else(|| "that skill has no folder".into())
}

/// Moves a skill's folder to the Trash; a link to one is only unlinked.
pub fn remove(dir: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if meta.file_type().is_symlink() {
        #[cfg(windows)]
        return std::fs::remove_dir(dir).map_err(|e| e.to_string());
        #[cfg(not(windows))]
        return std::fs::remove_file(dir).map_err(|e| e.to_string());
    }
    #[allow(unused_mut)]
    let mut trash = trash::TrashContext::default();
    // The default asks Finder to do it, which needs a permission.
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        trash.set_delete_method(DeleteMethod::NsFileManager);
    }
    trash.delete(dir).map_err(|e| format!("could not move it to the Trash: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const MD: &str = "---\nname: pdf\ndescription: Work with PDFs\n---\nUse pdftotext.\n";

    fn put(p: PathBuf, t: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, t).unwrap();
    }

    fn zip_of(files: &[(&str, &str)]) -> Vec<u8> {
        let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (n, t) in files {
            z.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(t.as_bytes()).unwrap();
        }
        z.finish().unwrap().into_inner()
    }

    fn entries(d: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    }

    #[test]
    fn folders_and_folders_of_folders() {
        let t = tempfile::tempdir().unwrap();
        let dest = t.path().join("home/skills");
        put(t.path().join("a/pdf/SKILL.md"), MD);
        put(t.path().join("a/pdf/scripts/run.py"), "print()");
        put(t.path().join("a/pdf/.git/HEAD"), "x");
        put(t.path().join("a/notes/SKILL.md"), "---\ndescription: Take notes\n---\n");
        assert_eq!(import(&t.path().join("a/pdf"), &dest).unwrap(), ["pdf"]);
        assert!(dest.join("pdf/scripts/run.py").is_file() && !dest.join("pdf/.git").exists());
        // All or nothing: pdf is there already, so notes isn't added either.
        assert!(import(&t.path().join("a"), &dest).unwrap_err().contains("pdf already exists"));
        assert_eq!(entries(&dest), ["pdf"]);
        std::fs::remove_dir_all(dest.join("pdf")).unwrap();
        assert_eq!(import(&t.path().join("a"), &dest).unwrap(), ["notes", "pdf"]);
        assert!(import(&dest.join("pdf/scripts"), &dest).unwrap_err().contains("no SKILL.md"));
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        let t = tempfile::tempdir().unwrap();
        put(t.path().join("secret"), "s");
        put(t.path().join("s/SKILL.md"), MD);
        std::os::unix::fs::symlink(t.path().join("secret"), t.path().join("s/link")).unwrap();
        let dest = t.path().join("d");
        import(&t.path().join("s"), &dest).unwrap();
        assert_eq!(entries(&dest.join("pdf")), ["SKILL.md"]);
        // Removing a linked skill leaves what it points to.
        std::os::unix::fs::symlink(t.path().join("s"), dest.join("linked")).unwrap();
        remove(&dest.join("linked")).unwrap();
        assert!(!dest.join("linked").exists() && t.path().join("s/SKILL.md").is_file());
    }

    #[test]
    fn archives_and_single_files() {
        let t = tempfile::tempdir().unwrap();
        let dest = t.path().join("d");
        let flat = t.path().join("my-notes.skill");
        std::fs::write(&flat, zip_of(&[("SKILL.md", "---\ndescription: Notes\n---\n"), ("../../evil", "x"), ("ref/a.md", "a")])).unwrap();
        assert_eq!(import(&flat, &dest).unwrap(), ["my-notes"]);
        assert!(dest.join("my-notes/ref/a.md").is_file());
        assert!(!t.path().join("evil").exists() && !dest.join("evil").exists());
        let wrapped = t.path().join("repo.zip");
        std::fs::write(&wrapped, zip_of(&[("repo-main/README.md", "x"), ("repo-main/pdf/SKILL.md", MD)])).unwrap();
        assert_eq!(import(&wrapped, &dest).unwrap(), ["pdf"]);
        put(t.path().join("weekly/SKILL.md"), "---\ndescription: Weekly\n---\nhi");
        assert_eq!(import(&t.path().join("weekly/SKILL.md"), &dest).unwrap(), ["weekly"]);
        put(t.path().join("plain.md"), "no frontmatter");
        assert!(import(&t.path().join("plain.md"), &dest).unwrap_err().contains("frontmatter"));
        std::fs::write(t.path().join("bad.zip"), "nope").unwrap();
        assert!(import(&t.path().join("bad.zip"), &dest).unwrap_err().contains("zip"));
        assert_eq!(entries(&dest), ["my-notes", "pdf", "weekly"], "nothing half-made is left");
    }

    #[test]
    fn found_lists_other_apps_skills() {
        let t = tempfile::tempdir().unwrap();
        put(t.path().join(".claude/skills/pdf/SKILL.md"), MD);
        put(t.path().join(".claude/skills/synced/x/SKILL.md"), MD);
        put(t.path().join(".codex/skills/pdf/SKILL.md"), MD);
        put(t.path().join(".codex/skills/.system/SKILL.md"), MD);
        put(t.path().join(".codex/skills/lint/SKILL.md"), "---\ndescription: Lint\n---\n");
        let got: Vec<String> = found(t.path()).iter().map(|f| format!("{}:{}", f["app"].as_str().unwrap(), f["name"].as_str().unwrap())).collect();
        assert_eq!(got, ["Claude:pdf", "Codex:lint"]);
    }

    #[test]
    fn only_listed_skills_can_be_removed() {
        let known = [PathBuf::from("/h/skills/pdf/SKILL.md")];
        assert_eq!(removable(&known[0], &known).unwrap(), Path::new("/h/skills/pdf"));
        assert!(removable(Path::new("/h/other/SKILL.md"), &known).is_err());
        assert!(removable(Path::new("/h/skills/pdf"), &[PathBuf::from("/h/skills/pdf")]).is_err());
    }
}

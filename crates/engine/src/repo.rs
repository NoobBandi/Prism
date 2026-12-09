//! Which git branch a folder is on, read from `.git` directly (no `git`
//! process, so it is cheap enough to ask on every focus).

use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitHead {
    /// Top folder of the work tree.
    pub root: PathBuf,
    /// Checked-out branch (`feature/x`); None when HEAD is detached.
    pub branch: Option<String>,
    /// Short commit id when HEAD is detached.
    pub commit: Option<String>,
}

/// The git HEAD of the repository containing `dir`, if any.
pub fn git_head(dir: &Path) -> Option<GitHead> {
    for root in dir.ancestors() {
        let dot = root.join(".git");
        let Ok(meta) = std::fs::metadata(&dot) else { continue };
        let git_dir = if meta.is_dir() {
            dot
        } else {
            // Worktrees and submodules: a file saying `gitdir: <path>`.
            let text = std::fs::read_to_string(&dot).ok()?;
            let rel = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
            root.join(rel)
        };
        let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
        let head = head.trim();
        let (branch, commit) = match head.strip_prefix("ref:") {
            Some(r) => {
                let r = r.trim();
                (Some(r.strip_prefix("refs/heads/").unwrap_or(r).to_string()), None)
            }
            None if head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit()) => (None, Some(head[..7].to_string())),
            None => return None,
        };
        return Some(GitHead { root: root.to_path_buf(), branch, commit });
    }
    None
}

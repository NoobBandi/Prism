//! The group's shared plan: one versioned Markdown page per group
//! conversation, `$PRISM_HOME/groups/<thread>/plan.md` (revision in
//! `plan.json`). A write must name the revision it was based on; when someone
//! changed the page in between, the write is refused with the current text so
//! the writer can merge and retry. Appending needs no revision.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Largest plan (bytes); longer writes are refused, appends cut.
pub const MAX_PLAN_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PlanMeta {
    pub revision: u64,
    #[serde(default)]
    pub updated_by: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PlanError {
    /// `base_revision` is not the current one.
    Conflict { current: u64, text: String },
    TooLarge,
    Io(String),
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PlanError::Conflict { current, text } => write!(
                f,
                "The plan changed since you read it (now revision {current}). Merge your change into the current text below and write again with base_revision {current}.\n\n{text}"
            ),
            PlanError::TooLarge => write!(f, "The plan would be larger than {} KB: keep it short (decisions, progress, hand-off notes).", MAX_PLAN_BYTES / 1024),
            PlanError::Io(e) => write!(f, "The plan could not be saved: {e}"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PlanStore {
    dir: PathBuf,
}

/// Whether `id` is safe as a folder name.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl PlanStore {
    /// The plan of conversation `thread_id` under `home` (`$PRISM_HOME`).
    pub fn new(home: &Path, thread_id: &str) -> Self {
        let id = if safe_id(thread_id) { thread_id.to_string() } else { "invalid".into() };
        Self { dir: home.join("groups").join(id) }
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join("plan.md")
    }

    fn meta_path(&self) -> PathBuf {
        self.dir.join("plan.json")
    }

    pub fn meta(&self) -> PlanMeta {
        std::fs::read_to_string(self.meta_path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    /// (revision, text). Revision 0 and empty text: no plan yet.
    pub fn read(&self) -> (u64, String) {
        let meta = self.meta();
        let text = std::fs::read_to_string(self.path()).unwrap_or_default();
        (meta.revision, text)
    }

    fn save(&self, text: &str, revision: u64, by: &str) -> Result<u64, PlanError> {
        std::fs::create_dir_all(&self.dir).map_err(|e| PlanError::Io(e.to_string()))?;
        let tmp = self.dir.join("plan.md.tmp");
        std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, self.path())).map_err(|e| PlanError::Io(e.to_string()))?;
        let meta = PlanMeta { revision, updated_by: by.into(), updated_at: chrono::Utc::now().to_rfc3339() };
        std::fs::write(self.meta_path(), serde_json::to_string(&meta).unwrap_or_default()).map_err(|e| PlanError::Io(e.to_string()))?;
        Ok(revision)
    }

    /// Replace the plan; `base` must be the current revision.
    pub fn write(&self, base: u64, text: &str, by: &str) -> Result<u64, PlanError> {
        let (current, old) = self.read();
        if base != current {
            return Err(PlanError::Conflict { current, text: old });
        }
        if text.len() > MAX_PLAN_BYTES {
            return Err(PlanError::TooLarge);
        }
        self.save(text, current + 1, by)
    }

    /// Add to the end of the plan (a new paragraph).
    pub fn append(&self, text: &str, by: &str) -> Result<u64, PlanError> {
        let (current, old) = self.read();
        let mut next = old.trim_end().to_string();
        if !next.is_empty() {
            next.push_str("\n\n");
        }
        next.push_str(text.trim());
        next.push('\n');
        if next.len() > MAX_PLAN_BYTES {
            return Err(PlanError::TooLarge);
        }
        self.save(&next, current + 1, by)
    }
}

/// The start of the plan, for an assignment envelope.
pub fn summary(text: &str, max_chars: usize) -> String {
    let t = text.trim();
    if t.chars().count() <= max_chars {
        return t.to_string();
    }
    format!("{}…\n(The plan goes on: read it with group_plan.)", t.chars().take(max_chars).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revisions_and_conflicts() {
        let home = tempfile::tempdir().unwrap();
        let p = PlanStore::new(home.path(), "t-1");
        assert_eq!(p.read(), (0, String::new()));
        assert_eq!(p.write(0, "# Plan\n- a", "lead").unwrap(), 1);
        assert_eq!(p.append("- b", "coder").unwrap(), 2);
        assert_eq!(p.read(), (2, "# Plan\n- a\n\n- b\n".to_string()));
        assert_eq!(p.meta().updated_by, "coder");
        // Based on revision 1, but it is 2 now: refused, with the current text.
        match p.write(1, "stale", "rev") {
            Err(PlanError::Conflict { current, text }) => {
                assert_eq!(current, 2);
                assert!(text.contains("- b"));
            }
            other => panic!("expected a conflict, got {other:?}"),
        }
        assert_eq!(p.read().1, "# Plan\n- a\n\n- b\n", "nothing was overwritten");
        assert_eq!(p.write(2, "merged", "rev").unwrap(), 3);
        assert_eq!(p.write(3, &"x".repeat(MAX_PLAN_BYTES + 1), "rev"), Err(PlanError::TooLarge));
        assert!(p.path().starts_with(home.path()), "under PRISM_HOME, never the real home");
        // Odd thread ids never escape the folder.
        assert!(PlanStore::new(home.path(), "../x").path().starts_with(home.path().join("groups")));
        assert!(summary(&"y".repeat(50), 10).contains("group_plan"));
    }
}

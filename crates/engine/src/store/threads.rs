//! Thread persistence: `$PRISM_HOME/threads/<id>.json` holds a [`ThreadRecord`].
//! Writes are atomic (temp file + rename).

use std::path::{Path, PathBuf};

use anyhow::{bail, Context};
use prism_protocol::{ThreadRecord, ThreadSummary};
use serde::Deserialize;

use crate::context::plain_links;

#[derive(Debug, Clone)]
pub struct ThreadStore {
    dir: PathBuf,
}

/// Cheap view of a record for listing (messages are skipped, only counted).
#[derive(Deserialize)]
struct RecordHead {
    id: String,
    title: String,
    cwd: String,
    provider: String,
    model: String,
    created_at: String,
    updated_at: String,
    #[serde(default)]
    messages: Vec<serde::de::IgnoredAny>,
    #[serde(default)]
    group: Option<GroupHead>,
    #[serde(default)]
    ssh_hosts: Vec<String>,
    /// A chat's Keep-working run.
    #[serde(default)]
    persistent: Option<RunHead>,
}

/// The group of a group conversation: its id and name, and its run's state.
#[derive(Deserialize)]
struct GroupHead {
    group: GroupName,
    #[serde(default)]
    persistent: Option<RunHead>,
}

#[derive(Deserialize)]
struct RunHead {
    status: prism_protocol::RunStatus,
}

#[derive(Deserialize)]
struct GroupName {
    #[serde(default)]
    id: String,
    name: String,
}

fn validate_id(id: &str) -> anyhow::Result<()> {
    if id.is_empty() || id.len() > 128 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        bail!("invalid thread id '{id}'");
    }
    Ok(())
}

impl ThreadStore {
    /// Store rooted at `<home>/threads`.
    pub fn new(home: &Path) -> Self {
        Self { dir: home.join("threads") }
    }

    /// Store under `$PRISM_HOME` (or `~/.prism`).
    pub fn default_location() -> Self {
        Self::new(&prism_config::prism_home())
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    pub fn save(&self, rec: &ThreadRecord) -> anyhow::Result<()> {
        validate_id(&rec.id)?;
        std::fs::create_dir_all(&self.dir).with_context(|| format!("create {}", self.dir.display()))?;
        let json = serde_json::to_vec_pretty(rec)?;
        let tmp = self.dir.join(format!(".{}.{}.tmp", rec.id, uuid::Uuid::new_v4().simple()));
        std::fs::write(&tmp, json).with_context(|| format!("write {}", tmp.display()))?;
        if let Err(e) = std::fs::rename(&tmp, self.path(&rec.id)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e).context("rename thread record");
        }
        Ok(())
    }

    pub fn load(&self, id: &str) -> anyhow::Result<ThreadRecord> {
        validate_id(id)?;
        let p = self.path(id);
        let s = std::fs::read(&p).with_context(|| format!("thread '{id}' not found"))?;
        let mut rec: ThreadRecord = serde_json::from_slice(&s).with_context(|| format!("parse {}", p.display()))?;
        // Titles from before links to notes were taken out of them.
        rec.title = plain_links(&rec.title);
        Ok(rec)
    }

    pub fn exists(&self, id: &str) -> bool {
        validate_id(id).is_ok() && self.path(id).exists()
    }

    pub fn delete(&self, id: &str) -> anyhow::Result<()> {
        validate_id(id)?;
        match std::fs::remove_file(self.path(id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// All threads, most recently updated first. Unreadable files are skipped.
    pub fn list(&self) -> anyhow::Result<Vec<ThreadSummary>> {
        let rd = match std::fs::read_dir(&self.dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let mut out = Vec::new();
        for ent in rd.flatten() {
            let p = ent.path();
            let name = ent.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') || p.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(bytes) = std::fs::read(&p) else { continue };
            let Ok(h) = serde_json::from_slice::<RecordHead>(&bytes) else {
                tracing::warn!("skipping unreadable thread record {}", p.display());
                continue;
            };
            out.push(ThreadSummary {
                id: h.id,
                title: plain_links(&h.title),
                cwd: h.cwd,
                provider: h.provider,
                model: h.model,
                created_at: h.created_at,
                updated_at: h.updated_at,
                message_count: h.messages.len(),
                group_id: h.group.as_ref().map(|g| g.group.id.clone()).filter(|id| !id.is_empty()),
                persistent: match h.group.as_ref() {
                    Some(g) => g.persistent.as_ref().map(|r| r.status),
                    None => h.persistent.as_ref().map(|r| r.status),
                },
                group: h.group.map(|g| g.group.name),
                ssh_hosts: h.ssh_hosts,
            });
        }
        // RFC3339 timestamps produced by chrono in UTC sort lexicographically;
        // parse anyway to be robust to offsets.
        out.sort_by(|a, b| {
            let pa = chrono::DateTime::parse_from_rfc3339(&a.updated_at).ok();
            let pb = chrono::DateTime::parse_from_rfc3339(&b.updated_at).ok();
            pb.cmp(&pa).then_with(|| b.updated_at.cmp(&a.updated_at))
        });
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_saved_with_the_brackets_of_a_link_is_read_without() {
        let dir = tempfile::tempdir().unwrap();
        let store = ThreadStore { dir: dir.path().to_path_buf() };
        let mut rec = crate::agent::new_record("t".into(), Path::new("/w"), "p".into(), "m".into(), Default::default(), Default::default(), Default::default());
        rec.title = "修改[[ㄅ]]的大標題".into();
        store.save(&rec).unwrap();
        assert_eq!(store.load("t").unwrap().title, "修改ㄅ的大標題");
        assert_eq!(store.list().unwrap()[0].title, "修改ㄅ的大標題");
    }
}

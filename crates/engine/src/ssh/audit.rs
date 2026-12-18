//! `$PRISM_HOME/ssh/`: the audit log of remote actions and the backups of
//! remote files Prism overwrote.
//!
//! - `audit.jsonl`: one JSON line per remote action, refused and denied
//!   ones included. Never output or file contents; for writes the path, the
//!   hashes and the size. Rotated at 10 MB (`audit.1.jsonl`), kept when
//!   conversations are deleted.
//! - `backups/<conversation>/<id>.json` + `<id>.bin`: a remote file's
//!   content before Prism wrote it, so it can be put back (`ssh_restore`).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const ROTATE_AT: u64 = 10 * 1024 * 1024;

/// One remote action.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AuditEntry {
    /// RFC 3339.
    pub ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
    /// The subagent's task, when a subagent acted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<String>,
    pub host: String,
    /// `user@host:port` as configured.
    #[serde(default)]
    pub target: String,
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// `auto` | `approved` | `approved_session` | `denied` | `refused` | `user`.
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_hash: Option<String>,
    /// Why it was refused, or what failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl AuditEntry {
    /// Fill fields from a tool's `ToolOutput::audit` (exit, bytes, hashes …).
    pub fn merge(&mut self, extra: &serde_json::Value) {
        let s = |k: &str| extra.get(k).and_then(|v| v.as_str()).map(str::to_string);
        let n = |k: &str| extra.get(k).and_then(|v| v.as_u64());
        if let Some(v) = extra.get("exit").and_then(|v| v.as_i64()) {
            self.exit = Some(v as i32);
        }
        self.bytes = n("bytes").or(self.bytes);
        self.old_hash = s("old_hash").or(self.old_hash.take());
        self.new_hash = s("new_hash").or(self.new_hash.take());
        self.error = s("error").or(self.error.take());
        if let Some(p) = s("path") {
            self.path = Some(p);
        }
    }
}

/// The audit log file.
pub struct Audit {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Audit {
    pub fn new(dir: &Path) -> Self {
        Audit { path: dir.join("audit.jsonl"), lock: Mutex::new(()) }
    }

    pub fn append(&self, e: &AuditEntry) {
        let _g = self.lock.lock().unwrap();
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if std::fs::metadata(&self.path).map(|m| m.len() > ROTATE_AT).unwrap_or(false) {
            let _ = std::fs::rename(&self.path, self.path.with_file_name("audit.1.jsonl"));
        }
        let Ok(mut line) = serde_json::to_vec(e) else { return };
        line.push(b'\n');
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = f.write_all(&line);
        }
    }

    /// The newest `limit` entries (of `host`, if given), newest first.
    pub fn list(&self, host: Option<&str>, limit: usize) -> Vec<AuditEntry> {
        let _g = self.lock.lock().unwrap();
        let mut out: Vec<AuditEntry> = Vec::new();
        for p in [self.path.clone(), self.path.with_file_name("audit.1.jsonl")] {
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            for line in text.lines().rev() {
                if out.len() >= limit {
                    return out;
                }
                if let Ok(e) = serde_json::from_str::<AuditEntry>(line) {
                    if host.is_none_or_eq(&e.host) {
                        out.push(e);
                    }
                }
            }
        }
        out
    }

    pub fn clear(&self) {
        let _g = self.lock.lock().unwrap();
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_file(self.path.with_file_name("audit.1.jsonl"));
    }
}

trait NoneOrEq {
    fn is_none_or_eq(&self, v: &str) -> bool;
}

impl NoneOrEq for Option<&str> {
    fn is_none_or_eq(&self, v: &str) -> bool {
        match self {
            None => true,
            Some(x) => *x == v,
        }
    }
}

/// What a backup holds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BackupMeta {
    pub id: String,
    pub host: String,
    /// The path on the host (as shown: `/srv/app/x` or `~/x`).
    pub path: String,
    /// The file existed before (else restoring removes it).
    pub existed: bool,
    /// Hash of what Prism wrote (to tell whether it changed since).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written_hash: Option<String>,
    pub created_at: String,
}

/// Backups of overwritten remote files.
pub struct Backups {
    dir: PathBuf,
}

fn safe(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl Backups {
    pub fn new(dir: &Path) -> Self {
        Backups { dir: dir.join("backups") }
    }

    fn files(&self, conversation: &str, id: &str) -> Option<(PathBuf, PathBuf)> {
        if !safe(conversation) || !safe(id) {
            return None;
        }
        let d = self.dir.join(conversation);
        Some((d.join(format!("{id}.json")), d.join(format!("{id}.bin"))))
    }

    /// Keep `old` (the content before; `None`: the file didn't exist).
    pub fn save(&self, conversation: &str, host: &str, path: &str, old: Option<&[u8]>) -> std::io::Result<BackupMeta> {
        let id = uuid::Uuid::new_v4().simple().to_string()[..16].to_string();
        let (meta_p, bin_p) = self.files(conversation, &id).ok_or_else(|| std::io::Error::other("bad conversation id"))?;
        std::fs::create_dir_all(meta_p.parent().unwrap())?;
        let meta = BackupMeta {
            id: id.clone(),
            host: host.into(),
            path: path.into(),
            existed: old.is_some(),
            written_hash: None,
            created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        };
        std::fs::write(&bin_p, old.unwrap_or_default())?;
        std::fs::write(&meta_p, serde_json::to_vec_pretty(&meta)?)?;
        Ok(meta)
    }

    /// Record the hash of what was written over it.
    pub fn set_written(&self, conversation: &str, id: &str, hash: &str) {
        let Some((meta_p, _)) = self.files(conversation, id) else { return };
        if let Some(mut m) = std::fs::read(&meta_p).ok().and_then(|b| serde_json::from_slice::<BackupMeta>(&b).ok()) {
            m.written_hash = Some(hash.into());
            let _ = std::fs::write(&meta_p, serde_json::to_vec_pretty(&m).unwrap_or_default());
        }
    }

    pub fn load(&self, conversation: &str, id: &str) -> Option<(BackupMeta, Option<Vec<u8>>)> {
        let (meta_p, bin_p) = self.files(conversation, id)?;
        let meta: BackupMeta = serde_json::from_slice(&std::fs::read(meta_p).ok()?).ok()?;
        let content = if meta.existed { Some(std::fs::read(bin_p).ok()?) } else { None };
        Some((meta, content))
    }

    pub fn remove(&self, conversation: &str, id: &str) {
        if let Some((m, b)) = self.files(conversation, id) {
            let _ = std::fs::remove_file(m);
            let _ = std::fs::remove_file(b);
        }
    }

    /// Drop every backup of a deleted conversation.
    pub fn forget(&self, conversation: &str) {
        if safe(conversation) {
            let _ = std::fs::remove_dir_all(self.dir.join(conversation));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_appends_lists_and_filters() {
        let dir = tempfile::tempdir().unwrap();
        let a = Audit::new(dir.path());
        for (i, h) in ["web", "db", "web"].iter().enumerate() {
            a.append(&AuditEntry { ts: format!("t{i}"), host: h.to_string(), tool: "ssh_exec".into(), decision: "auto".into(), command: Some(format!("c{i}")), ..Default::default() });
        }
        let all = a.list(None, 10);
        assert_eq!(all.iter().map(|e| e.ts.as_str()).collect::<Vec<_>>(), ["t2", "t1", "t0"]);
        assert_eq!(a.list(Some("web"), 10).len(), 2);
        assert_eq!(a.list(None, 1).len(), 1);
        let text = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
        assert_eq!(text.lines().count(), 3);
        assert!(!text.contains("null"), "{text}");
        let mut e = AuditEntry::default();
        e.merge(&serde_json::json!({"exit": 3, "bytes": 12, "new_hash": "sha256:x"}));
        assert_eq!((e.exit, e.bytes, e.new_hash.as_deref()), (Some(3), Some(12), Some("sha256:x")));
        a.clear();
        assert!(a.list(None, 10).is_empty());
    }

    #[test]
    fn backups_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let b = Backups::new(dir.path());
        let m = b.save("conv-1", "web", "/srv/app/x", Some(b"old\n")).unwrap();
        b.set_written("conv-1", &m.id, "sha256:new");
        let (meta, content) = b.load("conv-1", &m.id).unwrap();
        assert_eq!((meta.existed, meta.written_hash.as_deref()), (true, Some("sha256:new")));
        assert_eq!(content.unwrap(), b"old\n");
        let created = b.save("conv-1", "web", "/srv/app/new", None).unwrap();
        assert_eq!(b.load("conv-1", &created.id).unwrap().1, None);
        assert!(b.load("../etc", &m.id).is_none(), "ids are checked");
        b.forget("conv-1");
        assert!(b.load("conv-1", &m.id).is_none());
    }
}

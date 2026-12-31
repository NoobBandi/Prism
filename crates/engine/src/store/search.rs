//! Searching what was said in the saved conversations (⌘K). Each thread file
//! is read and reduced to its words once, then kept until the file changes
//! (its size or modification time), so a search over many conversations
//! only reads the ones written since the last search.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::SystemTime;

use prism_protocol::search::{search_docs, SearchDoc, SearchHit};
use prism_protocol::ThreadRecord;

/// Hits per conversation, at most.
pub const PER_THREAD: usize = 3;

struct Entry {
    len: u64,
    modified: Option<SystemTime>,
    doc: SearchDoc,
}

/// The words of every saved conversation, by file name.
#[derive(Default)]
pub struct SearchIndex {
    entries: Mutex<HashMap<String, Entry>>,
}

impl SearchIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// Search the conversations saved in `dir` (`<home>/threads`) for
    /// `query`. Blocking (reads the files that changed).
    pub fn search(&self, dir: &Path, query: &str, limit: usize) -> Vec<SearchHit> {
        if query.trim().is_empty() {
            return Vec::new();
        }
        self.refresh(dir);
        let entries = self.entries.lock().unwrap();
        search_docs(entries.values().map(|e| &e.doc), query, limit, PER_THREAD)
    }

    /// Bring the index up to date with `dir`: new and changed files are read,
    /// gone ones dropped. Unreadable files are skipped.
    fn refresh(&self, dir: &Path) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            self.entries.lock().unwrap().clear();
            return;
        };
        let mut seen = Vec::new();
        let mut stale = Vec::new();
        {
            let entries = self.entries.lock().unwrap();
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || !name.ends_with(".json") {
                    continue;
                }
                let Ok(meta) = ent.metadata() else { continue };
                let (len, modified) = (meta.len(), meta.modified().ok());
                if !entries.get(&name).is_some_and(|e| e.len == len && e.modified == modified) {
                    stale.push((name.clone(), len, modified));
                }
                seen.push(name);
            }
        }
        // Read outside the lock.
        let fresh: Vec<(String, Entry)> = stale
            .into_iter()
            .filter_map(|(name, len, modified)| {
                let bytes = std::fs::read(dir.join(&name)).ok()?;
                let rec: ThreadRecord = serde_json::from_slice(&bytes).ok()?;
                Some((name, Entry { len, modified, doc: SearchDoc::from_record(&rec) }))
            })
            .collect();
        let mut entries = self.entries.lock().unwrap();
        let seen: std::collections::HashSet<String> = seen.into_iter().collect();
        entries.retain(|k, _| seen.contains(k));
        entries.extend(fresh);
    }

    /// Conversations in the index (tests).
    pub fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn save(dir: &Path, id: &str, said: &str) {
        let rec = serde_json::json!({
            "id": id, "title": id, "cwd": "/", "provider": "p", "model": "m", "effort": "medium", "mode": "build", "approval_policy": "always_ask",
            "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
            "messages": [{"role": "user", "parts": [{"type": "text", "text": said}]}],
        });
        std::fs::write(dir.join(format!("{id}.json")), rec.to_string()).unwrap();
    }
    fn found(ix: &SearchIndex, dir: &Path, q: &str) -> Vec<String> {
        let mut ids: Vec<_> = ix.search(dir, q, 10).into_iter().map(|h| h.thread_id).collect();
        ids.sort();
        ids
    }

    #[test]
    fn it_follows_the_files() {
        let d = tempfile::tempdir().unwrap();
        let ix = SearchIndex::new();
        save(d.path(), "a", "the red fox");
        save(d.path(), "b", "紅色的狐狸");
        assert_eq!(found(&ix, d.path(), "FOX"), ["a"]);
        assert_eq!(found(&ix, d.path(), "狐狸"), ["b"]);
        save(d.path(), "a", "a blue whale instead");
        std::fs::remove_file(d.path().join("b.json")).unwrap();
        assert_eq!(found(&ix, d.path(), "whale"), ["a"]);
        assert!(found(&ix, d.path(), "fox").is_empty());
        assert_eq!(ix.len(), 1);
    }

    #[test]
    fn what_is_no_conversation_is_passed_over() {
        let d = tempfile::tempdir().unwrap();
        save(d.path(), "a", "fox");
        save(d.path(), ".half-written", "fox");
        std::fs::write(d.path().join("broken.json"), "{ fox").unwrap();
        std::fs::write(d.path().join("notes.txt"), "fox").unwrap();
        let ix = SearchIndex::new();
        assert_eq!(found(&ix, d.path(), "fox"), ["a"]);
        assert!(found(&ix, d.path(), "  ").is_empty());
        assert!(found(&ix, &d.path().join("gone"), "fox").is_empty() && ix.is_empty());
    }
}

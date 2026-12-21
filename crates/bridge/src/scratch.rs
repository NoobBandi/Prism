//! Conversations without a folder. Each gets its own empty folder under
//! `$PRISM_HOME/scratch/<id>`, so the agent's file and shell tools still work
//! and whatever it makes stays in one place, apart from the user's projects.
//! Deleting the conversation deletes the folder (and its checkpoints).

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

pub fn root() -> PathBuf {
    prism_config::prism_home().join("scratch")
}

/// A new, empty scratch folder.
pub fn create() -> Result<PathBuf, String> {
    let dir = root().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

/// True for a folder made by [`create`] (directly under [`root`]).
pub fn is_scratch(dir: &Path) -> bool {
    let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    match dir.parent() {
        Some(parent) => dir.file_name().is_some() && canon(parent) == canon(&root()),
        None => false,
    }
}

/// Delete a scratch folder; anything else is left alone.
pub fn remove(dir: &Path) {
    if !is_scratch(dir) {
        return;
    }
    #[cfg(feature = "engine")]
    prism_engine::store::checkpoint::CheckpointStore::forget(dir);
    let _ = std::fs::remove_dir_all(dir);
}

/// Where Prism keeps things, for "copy the transcript path" and for telling
/// scratch folders apart.
pub fn paths() -> Value {
    let home = prism_config::prism_home();
    json!({
        "home": home,
        "threads": home.join("threads"),
        "logs": crate::logging::dir(&home),
        "scratch": root(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_direct_children_of_the_root_are_scratch() {
        let r = root();
        assert!(is_scratch(&r.join("abc")));
        assert!(!is_scratch(&r));
        assert!(!is_scratch(&r.join("abc").join("deeper")));
        assert!(!is_scratch(Path::new("/tmp/abc")));
    }
}

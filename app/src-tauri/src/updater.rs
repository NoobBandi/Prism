//! Self-update (tauri-plugin-updater). Each release publishes a signed
//! `latest.json` next to the installers; the UI asks `app_update_check`, and
//! on the user's word `app_update_install`: download (progress on
//! `prism://event` as `update_progress`), verify the signature, install, and
//! restart. On Windows the installer takes over and the app quits by itself.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Append a line to `<Prism home>/logs/updater.log` (and stderr): a failed
/// check or install leaves its reason somewhere to look at later.
fn log_failure(what: &str, err: &str) {
    eprintln!("update {what} failed: {err}");
    prism_bridge::logging::app_warning("updater", &format!("update {what} failed: {err}"));
    let home = std::env::var("PRISM_HOME")
        .ok()
        .filter(|h| !h.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var("HOME").ok().map(|h| std::path::Path::new(&h).join(".prism")));
    let Some(dir) = home.map(|h| h.join("logs")) else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let line = format!("{secs} {} {what} failed: {err}\n", env!("CARGO_PKG_VERSION"));
    use std::io::Write as _;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("updater.log")) {
        let _ = f.write_all(line.as_bytes());
    }
}

/// The update found by the last check, ready to install.
#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

pub fn handles(cmd: &str) -> bool {
    matches!(cmd, "app_update_check" | "app_update_install")
}

pub async fn call(app: &AppHandle, cmd: &str) -> Result<Value, String> {
    match cmd {
        "app_update_check" => check(app).await,
        "app_update_install" => install(app).await,
        _ => Err(format!("unknown command {cmd}")),
    }
}

async fn check(app: &AppHandle) -> Result<Value, String> {
    let found = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| {
        log_failure("check", &format!("{e:?}"));
        e.to_string()
    })?;
    let out = match &found {
        Some(u) => json!({
            "version": u.version,
            "current": u.current_version,
            "notes": u.body,
            "date": u.date.map(|d| d.to_string()),
            // A build made on this computer (not a release): installing
            // replaces it, local changes included, so the UI asks first.
            "local": cfg!(debug_assertions),
        }),
        None => Value::Null,
    };
    *app.state::<Pending>().0.lock().unwrap() = found;
    Ok(out)
}

fn progress(app: &AppHandle, phase: &str, downloaded: u64, total: Option<u64>) {
    let _ = app.emit(
        "prism://event",
        json!({ "thread_id": null, "event": { "type": "update_progress", "phase": phase, "downloaded": downloaded, "total": total } }),
    );
}

async fn install(app: &AppHandle) -> Result<Value, String> {
    let update = app
        .state::<Pending>()
        .0
        .lock()
        .unwrap()
        .take()
        .ok_or("No update is ready to install; check again.")?;
    // Keep working: never install while a run (a group's or a chat's) is working; wait until every run rests.
    if let Some(keep) = app.try_state::<std::sync::Arc<crate::keep::Keep>>().map(|k| k.inner().clone()) {
        if keep.working() {
            progress(app, "waiting", 0, None);
            while keep.working() {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    }
    let (h1, h2) = (app.clone(), app.clone());
    let mut got: u64 = 0;
    let mut last = Instant::now() - Duration::from_secs(1);
    progress(app, "download", 0, None);
    let result = update
        .download_and_install(
            move |chunk, total| {
                got += chunk as u64;
                // A few updates a second are plenty for a progress line.
                if last.elapsed() >= Duration::from_millis(120) || Some(got) == total {
                    last = Instant::now();
                    progress(&h1, "download", got, total);
                }
            },
            move || progress(&h2, "install", 0, None),
        )
        .await;
    if let Err(e) = result {
        log_failure("install", &format!("{e:?}"));
        // Keep it for "Try again".
        *app.state::<Pending>().0.lock().unwrap() = Some(update);
        return Err(e.to_string());
    }
    progress(app, "restart", 0, None);
    tokio::time::sleep(Duration::from_millis(300)).await;
    app.restart();
}

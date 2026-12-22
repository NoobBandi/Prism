//! Native notifications (tauri-plugin-notification) for work that finished
//! while the window was behind other windows or hidden. The UI decides when
//! something is worth telling and words it (app/ui/js/notify.js); here it is
//! shown. A click on it brings the window forward and tells the UI which
//! conversation or image session to open (`notification_click` on
//! `prism://event`).
//!
//! - `app_notify {title, body, thread_id | image_id}`: show one.
//! - `app_notify_permission`: ask for permission if not granted yet (on
//!   desktop the plugin reports it granted; macOS asks on first delivery).

use serde_json::{json, Value};
use tauri::plugin::PermissionState;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

pub fn handles(cmd: &str) -> bool {
    matches!(cmd, "app_notify" | "app_notify_permission")
}

pub fn call(app: &AppHandle, cmd: &str, args: &Value) -> Result<Value, String> {
    match cmd {
        "app_notify_permission" => permission(app),
        "app_notify" => show(app, args),
        _ => Err(format!("unknown command {cmd}")),
    }
}

fn permission(app: &AppHandle) -> Result<Value, String> {
    let n = app.notification();
    let mut state = n.permission_state().map_err(|e| e.to_string())?;
    if !matches!(state, PermissionState::Granted) {
        state = n.request_permission().map_err(|e| e.to_string())?;
    }
    Ok(json!(matches!(state, PermissionState::Granted)))
}

fn show(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut b = app.notification().builder().title(text("title")).body(text("body"));
    for k in ["thread_id", "image_id"] {
        if let Some(id) = args.get(k).and_then(Value::as_str) {
            b = b.extra(k, id);
        }
    }
    b.show().map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

/// Show one notification (Keep working's own, from the host).
pub fn send(app: &AppHandle, title: &str, body: &str, thread_id: Option<&str>) -> Result<(), String> {
    let mut b = app.notification().builder().title(title).body(body);
    if let Some(id) = thread_id {
        b = b.extra("thread_id", id);
    }
    b.show().map_err(|e| e.to_string())
}

/// Clicks on our notifications: the window comes forward, the UI opens the conversation.
pub fn init(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |action| {
        if action.action_id() != "tap" {
            return;
        }
        if let Some(w) = handle.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
        let extra = |k: &str| action.notification().and_then(|n| n.extra().get(k)).and_then(Value::as_str);
        let (thread, image) = (extra("thread_id"), extra("image_id"));
        if thread.or(image).is_some() {
            let _ = handle.emit(
                "prism://event",
                json!({ "thread_id": null, "event": { "type": "notification_click", "thread_id": thread, "image_id": image } }),
            );
        }
    });
}

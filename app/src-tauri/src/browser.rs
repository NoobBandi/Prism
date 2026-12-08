//! Built-in browser for the workbench: native child webviews of the main
//! window, positioned over a placeholder element of the panel by the UI.
//!
//! The pages are remote content: they get no IPC (capabilities only cover the
//! app's own origin), open new windows in the same tab, and can only navigate
//! to http(s) / about:blank. Other schemes (mailto:, zoommtg:…) go to the OS.
//!
//! Events to the UI (`prism://browser`, main webview only):
//! `{ id, kind: "load", phase: "started"|"finished", url }`, `{ id, kind: "title", title }`.

use serde_json::json;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};
use tauri_plugin_opener::OpenerExt;

const EVENT: &str = "prism://browser";

fn label(id: &str) -> Result<String, String> {
    if id.is_empty() || id.len() > 40 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("bad browser id".into());
    }
    Ok(format!("browser-{id}"))
}

fn web_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "bad_url".to_string())?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        "about" if raw == "about:blank" => Ok(url),
        _ => Err("bad_url".into()),
    }
}

fn emit(app: &AppHandle, payload: serde_json::Value) {
    let _ = app.emit_to("main", EVENT, payload);
}

#[derive(serde::Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn place(wv: &tauri::Webview, b: &Bounds) -> Result<(), String> {
    wv.set_position(LogicalPosition::new(b.x, b.y)).map_err(|e| e.to_string())?;
    wv.set_size(LogicalSize::new(b.w.max(1.0), b.h.max(1.0))).map_err(|e| e.to_string())
}

/// Create the tab's webview (or navigate the existing one) at `bounds`.
#[tauri::command]
pub async fn browser_open(app: AppHandle, id: String, url: String, bounds: Bounds) -> Result<(), String> {
    let label = label(&id)?;
    let url = web_url(&url)?;
    if let Some(wv) = app.get_webview(&label) {
        wv.navigate(url).map_err(|e| e.to_string())?;
        place(&wv, &bounds)?;
        return wv.show().map_err(|e| e.to_string());
    }
    let window = app.get_window("main").ok_or("no main window")?;
    let (a1, a2, a3, a4) = (app.clone(), app.clone(), app.clone(), app.clone());
    let (i1, i2) = (id.clone(), id.clone());
    let l3 = label.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .on_page_load(move |_wv, p| {
            let phase = match p.event() {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "finished",
            };
            emit(&a1, json!({ "id": i1, "kind": "load", "phase": phase, "url": p.url().as_str() }));
        })
        .on_document_title_changed(move |_wv, title| {
            emit(&a2, json!({ "id": i2, "kind": "title", "title": title }));
        })
        // target=_blank / window.open: stay in this tab.
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                if let Some(wv) = a3.get_webview(&l3) {
                    let _ = wv.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_navigation(move |url| match url.scheme() {
            "http" | "https" | "about" | "blob" | "data" => true,
            "mailto" | "tel" => {
                let _ = a4.opener().open_url(url.as_str(), None::<&str>);
                false
            }
            _ => false,
        })
        .zoom_hotkeys_enabled(true);
    let wv = window
        .add_child(builder, LogicalPosition::new(bounds.x, bounds.y), LogicalSize::new(bounds.w.max(1.0), bounds.h.max(1.0)))
        .map_err(|e| e.to_string())?;
    crate::keys::contain(&wv);
    let _ = wv.show();
    Ok(())
}

/// Move / resize / show / hide the tab's webview (the UI calls this whenever
/// the placeholder moves, the tab is switched or something covers it).
#[tauri::command]
pub async fn browser_bounds(app: AppHandle, id: String, bounds: Bounds, visible: bool) -> Result<(), String> {
    let Some(wv) = app.get_webview(&label(&id)?) else { return Ok(()) };
    if visible {
        place(&wv, &bounds)?;
        wv.show().map_err(|e| e.to_string())
    } else {
        wv.hide().map_err(|e| e.to_string())
    }
}

/// back | forward | reload | stop | focus
#[tauri::command]
pub async fn browser_nav(app: AppHandle, id: String, action: String) -> Result<(), String> {
    let Some(wv) = app.get_webview(&label(&id)?) else { return Ok(()) };
    let r = match action.as_str() {
        "back" => wv.eval("history.back()"),
        "forward" => wv.eval("history.forward()"),
        "reload" => wv.reload(),
        "stop" => wv.eval("window.stop()"),
        "focus" => wv.set_focus(),
        _ => return Err("bad action".into()),
    };
    r.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_close(app: AppHandle, id: String) -> Result<(), String> {
    if let Some(wv) = app.get_webview(&label(&id)?) {
        wv.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

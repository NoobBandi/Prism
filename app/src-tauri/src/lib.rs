//! Prism desktop shell: a thin Tauri 2 wrapper around `prism-bridge`.
//!
//! - one command `prism_call(cmd, args)` -> `Handler::call`
//! - events emitted on `prism://event` as `{thread_id, event}`
//! - `pick_folder` native dialog (tauri-plugin-dialog); external links via tauri-plugin-opener
//! - `save_text_file` save dialog that writes an export (Markdown, CSV)
//! - `browser_*` commands: the workbench's built-in browser (see browser.rs)
//! - `app_update_*` through `prism_call`: self-update (see updater.rs)
//! - no App Nap while a turn or an image runs (see activity.rs)
//! - `app_notify*` through `prism_call`: native notifications (see notify.rs)
//! - one Prism at a time: a second one shows the first and leaves (see instance.rs)
//! - `prism-media:` plays generated videos from their files (see media.rs of
//!   the bridge); `media_open` through `prism_call` hands one to the system's player
//! - Keep working: close to the menu bar, notifications, keep-awake, login
//!   item, battery (see keep.rs); `app_autostart` through `prism_call`
//!
//! Set `PRISM_MOCK=1` to run the scripted mock bridge instead of the engine.

mod activity;
mod browser;
#[cfg(all(debug_assertions, target_os = "macos"))]
mod dev_drive;
mod instance;
mod keep;
mod keys;
mod notify;
mod updater;

use std::sync::Arc;

use prism_bridge::{mock::MockBridge, EventSink, Handler};
use serde_json::Value;
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
#[cfg(feature = "engine")]
use tauri_plugin_opener::OpenerExt;

pub(crate) struct BridgeState(pub(crate) Arc<dyn Handler>);

/// Commands that work for a long time outside a turn: they keep the app awake too.
const LONG_CALLS: &[&str] = &["image_generate"];

#[tauri::command]
async fn prism_call(
    app: tauri::AppHandle,
    state: tauri::State<'_, BridgeState>,
    work: tauri::State<'_, Arc<activity::Guard>>,
    cmd: String,
    args: Option<Value>,
) -> Result<Value, String> {
    if cmd == "__selftest_report" {
        if let Ok(out) = std::env::var("PRISM_SELFTEST_OUT") {
            let _ = std::fs::write(out, serde_json::to_vec_pretty(&args.unwrap_or(Value::Null)).unwrap_or_default());
            app.exit(0);
            return Ok(Value::Null);
        }
        return Err("self-test not enabled".into());
    }
    if updater::handles(&cmd) {
        return updater::call(&app, &cmd).await;
    }
    if notify::handles(&cmd) {
        return notify::call(&app, &cmd, args.as_ref().unwrap_or(&Value::Null));
    }
    if cmd == "app_autostart" {
        let on = args.as_ref().and_then(|a| a.get("on")).and_then(Value::as_bool).unwrap_or(false);
        return keep::autostart(on);
    }
    if cmd == prism_bridge::logging::CLIENT_ERROR_CMD {
        prism_bridge::logging::client_error(args.as_ref().unwrap_or(&Value::Null));
        return Ok(Value::Null);
    }
    #[cfg(feature = "engine")]
    if cmd == "media_open" {
        let path = args.as_ref().and_then(|a| a.get("path")).and_then(Value::as_str).unwrap_or_default();
        let path = std::path::PathBuf::from(path);
        if !prism_bridge::media::is_library_video(&path) {
            return Err("not a video from the library".into());
        }
        return app.opener().open_path(path.to_string_lossy(), None::<&str>).map(|()| Value::Null).map_err(|e| e.to_string());
    }
    // A note, picture or PDF of the documents folder, in the system's own app for it.
    if cmd == "docs_open_file" {
        let path = args.as_ref().and_then(|a| a.get("path")).and_then(Value::as_str).unwrap_or_default();
        let path = prism_bridge::docs::file_to_open(path)?;
        return app.opener().open_path(path.to_string_lossy(), None::<&str>).map(|()| Value::Null).map_err(|e| e.to_string());
    }
    let handler = state.0.clone();
    let _awake = LONG_CALLS.contains(&cmd.as_str()).then(|| work.hold());
    let out = handler.call(&cmd, args.unwrap_or(Value::Null)).await;
    if let Err(e) = &out {
        prism_bridge::logging::call_failed(&cmd, e);
    }
    out
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    // Async commands run off the main thread, so the blocking dialog is fine here.
    let picked = app.dialog().file().set_title("Prism").blocking_pick_folder();
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()))
}

/// A file to read, of the types in `ext` (`label` names them in the dialog).
#[tauri::command]
async fn pick_file(app: tauri::AppHandle, ext: Vec<String>, label: String) -> Result<Option<String>, String> {
    let ext: Vec<&str> = ext.iter().map(String::as_str).collect();
    let mut dialog = app.dialog().file().set_title("Prism");
    if !ext.is_empty() {
        dialog = dialog.add_filter(label, &ext);
    }
    let picked = dialog.blocking_pick_file();
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()))
}

/// Saves text the person exports (a conversation as Markdown, a table as CSV)
/// where they choose in the save dialog. `ext` / `label` name the file type
/// ("md" / "Markdown"). Returns the path written, or None when cancelled.
#[tauri::command]
async fn save_text_file(app: tauri::AppHandle, name: String, text: String, ext: Option<String>, label: Option<String>) -> Result<Option<String>, String> {
    let mut dialog = app.dialog().file().set_title("Prism").set_file_name(&name);
    if let Some(ext) = ext.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
        let label = label.as_deref().map(str::trim).filter(|l| !l.is_empty()).unwrap_or(ext);
        dialog = dialog.add_filter(label, &[ext]);
    }
    // Async commands run off the main thread, so the blocking dialog is fine here.
    let Some(picked) = dialog.blocking_save_file() else { return Ok(None) };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, text.as_bytes()).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Where the files on the clipboard are (copied in the Finder); empty when it
/// holds something else.
#[tauri::command]
fn clipboard_files() -> Vec<String> {
    #[cfg(target_os = "macos")]
    return files_on(&objc2_app_kit::NSPasteboard::generalPasteboard());
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

#[cfg(target_os = "macos")]
fn files_on(board: &objc2_app_kit::NSPasteboard) -> Vec<String> {
    // The Finder gives addresses by number (`file:///.file/id=…`): ask for the path.
    let path = |url: &objc2_foundation::NSString| Some(objc2_foundation::NSURL::URLWithString(url)?.filePathURL()?.path()?.to_string());
    // SAFETY: a constant of AppKit.
    let kind = unsafe { objc2_app_kit::NSPasteboardTypeFileURL };
    board.pasteboardItems().iter().flat_map(|l| l.iter()).filter_map(|i| path(&*i.stringForType(kind)?)).collect()
}

#[cfg(all(test, target_os = "macos"))]
mod clipboard_tests {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypeString};
    use objc2_foundation::{NSString, NSURL};

    /// On a clipboard of its own: the person's stays as it is.
    #[test]
    fn a_file_copied_in_the_finder_has_a_path() {
        let file = std::env::temp_dir().canonicalize().unwrap().join(format!("prism 店 {}.png", std::process::id()));
        std::fs::write(&file, "x").unwrap();
        let url = NSURL::fileURLWithPath(&NSString::from_str(file.to_str().unwrap()));
        let by_number = url.fileReferenceURL().and_then(|u| u.absoluteString()).unwrap();
        assert!(by_number.to_string().contains("/.file/id="), "{by_number}");
        let board = NSPasteboard::pasteboardWithUniqueName();
        for address in [url.absoluteString().unwrap(), by_number] {
            board.clearContents();
            // SAFETY: a constant of AppKit.
            assert!(board.setString_forType(&address, unsafe { NSPasteboardTypeFileURL }));
            assert_eq!(super::files_on(&board).iter().map(|p| std::fs::canonicalize(p).unwrap()).collect::<Vec<_>>(), [file.clone()]);
        }
        board.clearContents();
        // SAFETY: as above.
        board.setString_forType(&NSString::from_str("/words.png"), unsafe { NSPasteboardTypeString });
        assert!(super::files_on(&board).is_empty());
        std::fs::remove_file(file).unwrap();
    }
}

/// Answers `prism-media:` for Prism's own window. The built-in browser's pages
/// share the scheme table, and get nothing.
#[cfg(feature = "engine")]
fn media(ctx: tauri::UriSchemeContext<'_, tauri::Wry>, req: tauri::http::Request<Vec<u8>>, out: tauri::UriSchemeResponder) {
    let own = ctx.webview_label() == "main";
    let header = |k: &str| req.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let (path, range, origin) = (req.uri().path().to_owned(), header("range"), header("origin"));
    tauri::async_runtime::spawn_blocking(move || {
        let r = if own { prism_bridge::media::reply(&path, range.as_deref()) } else { prism_bridge::media::Reply { status: 403, ..Default::default() } };
        let mut b = tauri::http::Response::builder().status(r.status);
        for (k, v) in r.headers {
            b = b.header(k, v);
        }
        // So that a frame of it can be drawn on a canvas.
        if let Some(o) = origin.filter(|_| own) {
            b = b.header("access-control-allow-origin", o);
        }
        if let Ok(r) = b.body(r.body) {
            out.respond(r);
        }
    });
}

#[cfg(feature = "engine")]
fn real_handler(sink: EventSink) -> anyhow::Result<Arc<dyn Handler>> {
    Ok(Arc::new(prism_bridge::Bridge::from_disk(sink)?))
}

#[cfg(not(feature = "engine"))]
fn real_handler(sink: EventSink) -> anyhow::Result<Arc<dyn Handler>> {
    Ok(Arc::new(MockBridge::new(sink)))
}

/// IPC self-test: `PRISM_SELFTEST=<workspace dir> PRISM_SELFTEST_OUT=<json file>` makes the
/// app drive one real agent turn through the Tauri IPC path (invoke + `prism://event`),
/// auto-approve, write a JSON report and exit. Used to verify the desktop shell headlessly.
mod selftest {
    use tauri::Manager;

    const SCRIPT: &str = r#"(async () => {
  const T = window.__TAURI__;
  const out = { booted: document.body.children.length > 0, transport: (window.prism && window.prism.kind) || null, events: [] };
  try {
    let done; const fin = new Promise((r) => (done = r));
    await T.event.listen('prism://event', (e) => {
      const ev = e.payload.event;
      out.events.push(ev.type);
      if (ev.type === 'approval_request') {
        T.core.invoke('prism_call', { cmd: 'submit', args: { thread_id: e.payload.thread_id, op: { type: 'approval', request_id: ev.request_id, decision: 'approve' } } });
      }
      if (ev.type === 'text_delta') out.text = (out.text || '') + ev.delta;
      if (ev.type === 'turn_complete') done(ev);
    });
    out.test_provider = await T.core.invoke('prism_call', { cmd: 'test_provider', args: { provider_id: 'qwen' } });
    const t = await T.core.invoke('prism_call', { cmd: 'create_thread', args: { cwd: __CWD__, provider: 'qwen', model: 'qwen4-max', effort: 'low' } });
    out.thread_id = t.thread_id;
    await T.core.invoke('prism_call', { cmd: 'submit', args: { thread_id: t.thread_id, op: { type: 'user_message', text: '用 write_file 建立 hello.txt，內容是「你好 Prism」，完成後用一句繁體中文回報。', images: [] } } });
    out.end = await fin;
  } catch (e) { out.error = String(e); }
  await T.core.invoke('prism_call', { cmd: '__selftest_report', args: out });
})();"#;

    pub fn maybe_start(app: tauri::AppHandle) {
        let Ok(cwd) = std::env::var("PRISM_SELFTEST") else { return };
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(4)).await;
            if let Some(w) = app.get_webview_window("main") {
                let js = SCRIPT.replace("__CWD__", &serde_json::to_string(&cwd).unwrap_or_default());
                if let Err(e) = w.eval(&js) {
                    eprintln!("selftest eval failed: {e}");
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(240)).await;
            eprintln!("selftest timed out");
            app.exit(2);
        });
    }
}

/// Debug builds only: `PRISM_DEV_EVAL=<file.js>` evaluates the file in the main
/// webview a few seconds after start (UI automation for native-only features
/// such as the built-in browser, where a headless browser can't stand in).
#[cfg(debug_assertions)]
fn dev_eval(app: tauri::AppHandle) {
    let Ok(path) = std::env::var("PRISM_DEV_EVAL") else { return };
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        match (std::fs::read_to_string(&path), app.get_webview_window("main")) {
            (Ok(js), Some(w)) => {
                if let Err(e) = w.eval(&js) {
                    eprintln!("dev eval failed: {e}");
                }
            }
            (Err(e), _) => eprintln!("dev eval: {e}"),
            _ => {}
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let background = keep::started_in_background();
    // Already open: that one comes forward (not for the login item), this one leaves.
    let Some(instance) = instance::claim(&prism_bridge::prism_home(), background) else { return };
    // Warnings, errors and panics to <PRISM_HOME>/logs/prism.log (debug
    // builds also print to stderr).
    prism_bridge::logging::init(&prism_bridge::prism_home(), cfg!(debug_assertions));
    let builder = tauri::Builder::default();
    // A start at login doesn't take the keyboard away from what the person does.
    #[cfg(target_os = "macos")]
    let builder = builder.activate_ignoring_other_apps(!background);
    #[cfg(feature = "engine")]
    let builder = builder.register_asynchronous_uri_scheme_protocol(prism_bridge::media::SCHEME, media);
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .manage(updater::Pending::default())
        // Every webview, the main UI included (see keys.rs).
        .on_page_load(|webview, _| keys::contain(webview))
        .setup(move |app| {
            let handle = app.handle().clone();
            let work = Arc::new(activity::Guard::default());
            app.manage(work.clone());
            let keep = keep::Keep::new();
            app.manage(keep.clone());
            let keep_sink = keep.clone();
            let sink: EventSink = Arc::new(move |payload| {
                work.observe(&payload);
                keep::observe(&handle, &keep_sink, &payload);
                let _ = handle.emit("prism://event", payload);
            });
            let mock = std::env::var("PRISM_MOCK").map(|v| v == "1").unwrap_or(false);
            // Engine::new may spawn tasks, so build it inside the Tauri async runtime.
            let handler: Arc<dyn Handler> = tauri::async_runtime::block_on(async move {
                if mock {
                    Ok::<_, anyhow::Error>(Arc::new(MockBridge::new(sink)) as Arc<dyn Handler>)
                } else {
                    real_handler(sink)
                }
            })
            .inspect_err(|e| prism_bridge::logging::app_warning("startup", &format!("the engine could not start: {e:#}")))?;
            app.manage(BridgeState(handler));
            notify::init(app.handle());
            // Keep working: settings, the power source, and a login-item start
            // stays hidden (the window is made hidden, so it never flashes).
            if background {
                keep.hidden.store(true, std::sync::atomic::Ordering::SeqCst);
            } else if cfg!(all(debug_assertions, target_os = "macos")) && std::env::var_os("PRISM_DEV_DRIVE").is_some() {
                // (A script shows it: dev_drive.rs, `behind` or `front`.)
            } else if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
            #[cfg(target_os = "macos")]
            keep::quit::install(app.handle());
            let (h, k) = (app.handle().clone(), keep.clone());
            let listening = instance.listen(move || {
                let (a, k) = (h.clone(), k.clone());
                let _ = h.run_on_main_thread(move || keep::show_window(&a, &k));
            });
            if let Err(e) = listening {
                prism_bridge::logging::app_warning("startup", &format!("another start of Prism can't reach this one: {e}"));
            }
            app.manage(instance);
            let (h, k) = (app.handle().clone(), keep.clone());
            tauri::async_runtime::spawn(async move { keep::load_settings(&h, &k).await });
            keep::watch_power(app.handle());
            selftest::maybe_start(app.handle().clone());
            #[cfg(debug_assertions)]
            dev_eval(app.handle().clone());
            #[cfg(all(debug_assertions, target_os = "macos"))]
            dev_drive::start(app.handle().clone());
            Ok(())
        })
        // Keep working: the close button hides to the menu bar while a run is active.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    let keep = window.state::<Arc<keep::Keep>>();
                    if keep::on_close(window, &keep) {
                        api.prevent_close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            prism_call,
            pick_folder,
            pick_file,
            save_text_file,
            clipboard_files,
            browser::browser_open,
            browser::browser_bounds,
            browser::browser_nav,
            browser::browser_close
        ])
        .build(tauri::generate_context!())
        .expect("error while running Prism")
        .run(|app, event| match event {
            tauri::RunEvent::Exit => {
                if let Some(i) = app.try_state::<instance::Instance>() {
                    i.leave();
                }
                // Stop MCP servers (child processes) before the app goes.
                if let Some(state) = app.try_state::<BridgeState>() {
                    let handler = state.0.clone();
                    tauri::async_runtime::block_on(async move { handler.shutdown().await });
                }
            }
            // Quit while Keep working is at work (groups or chats): ask first (app.exit()
            // passes a code and isn't asked). macOS never sends this for ⌘Q: see keep::quit.
            tauri::RunEvent::ExitRequested { code: None, api, .. } => {
                if let Some(keep) = app.try_state::<Arc<keep::Keep>>() {
                    if keep::on_exit_requested(app, &keep) {
                        api.prevent_exit();
                    }
                }
            }
            // A Dock click (or opening Prism again) brings the hidden window back.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(keep) = app.try_state::<Arc<keep::Keep>>() {
                    keep::show_window(app, &keep);
                }
            }
            _ => {}
        });
}

//! Debug builds on macOS only: drives the app's native parts from a script,
//! for what a headless browser can't reach (the menu bar, the close button,
//! ⌘Q, the login item). Off unless `PRISM_DEV_DRIVE=<dir>` is set.
//!
//! Write one JSON command to `<dir>/cmd.json` (write a temporary file, then
//! rename it); the answer appears in `<dir>/out.json`:
//!
//! - `{"do":"call","cmd":"persistent_list","args":{}}`: a bridge command
//! - `{"do":"state"}`: the window, the menu-bar icon, what Keep working holds
//! - `{"do":"close"}`: the red button (`performClose:`)
//! - `{"do":"quit"}`: ⌘Q (`terminate:`, what the app menu's Quit sends)
//! - `{"do":"shutdown"}`: the quit event a shutdown sends (with its reason)
//! - `{"do":"fullscreen","on":true}`
//! - `{"do":"autostart","on":true}`: the login item
//! - `{"do":"tray","hold_ms":800,"pick":"全部暫停"}`: open the menu-bar menu,
//!   list it, choose an item (optional), close it
//! - `{"do":"press","title":"取消"}`: a button of a native dialog; answers whether there was one

use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_foundation::NSString;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::keep::{self, Keep};

pub fn start(app: AppHandle) {
    let Some(dir) = std::env::var_os("PRISM_DEV_DRIVE").map(PathBuf::from) else { return };
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(100));
        let file = dir.join("cmd.json");
        let Ok(text) = std::fs::read_to_string(&file) else { continue };
        let _ = std::fs::remove_file(&file);
        let out = match serde_json::from_str::<Value>(&text) {
            Ok(c) => run(&app, &c).unwrap_or_else(|e| json!({ "error": e })),
            Err(e) => json!({ "error": e.to_string() }),
        };
        let tmp = dir.join("out.tmp");
        if std::fs::write(&tmp, out.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, dir.join("out.json"));
        }
    });
}

/// Runs `f` on the main thread and waits for its answer.
fn on_main<T: Send + 'static>(app: &AppHandle, f: impl FnOnce(&AppHandle) -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    let a = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(f(&a));
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(20)).map_err(|e| e.to_string())
}

fn run(app: &AppHandle, c: &Value) -> Result<Value, String> {
    let on = c.get("on").and_then(Value::as_bool).unwrap_or(false);
    match c.get("do").and_then(Value::as_str).unwrap_or("") {
        "call" => {
            let h = app.state::<crate::BridgeState>().0.clone();
            let cmd = c.get("cmd").and_then(Value::as_str).unwrap_or("").to_owned();
            let args = c.get("args").cloned().unwrap_or(Value::Null);
            tauri::async_runtime::block_on(async move { h.call(&cmd, args).await })
        }
        "state" => on_main(app, state),
        "close" => on_main(app, |a| {
            if let Some(w) = a.get_webview_window("main").and_then(|w| w.ns_window().ok()) {
                // SAFETY: the main window's NSWindow, on the main thread.
                unsafe {
                    let _: () = msg_send![w as *mut AnyObject, performClose: std::ptr::null::<AnyObject>()];
                }
            }
            json!(true)
        }),
        "quit" => {
            // From the main queue, as a menu's action is: inside an event
            // handler of the event loop, the app could not end.
            // SAFETY: the main queue is a process-wide static; no context.
            unsafe { dispatch_async_f(&raw const _dispatch_main_q, std::ptr::null_mut(), terminate) };
            Ok(json!(true))
        }
        "shutdown" => {
            // SAFETY: as above.
            unsafe { dispatch_async_f(&raw const _dispatch_main_q, std::ptr::null_mut(), shutdown) };
            Ok(json!(true))
        }
        "fullscreen" => on_main(app, move |a| {
            if let Some(w) = a.get_webview_window("main") {
                let _ = w.set_fullscreen(on);
            }
            json!(true)
        }),
        "press" => {
            let ctx = Box::new(Press { title: c.get("title").and_then(Value::as_str).unwrap_or("").to_owned(), done: Arc::default() });
            let done = ctx.done.clone();
            // From the main queue: it runs inside a dialog's modal loop too.
            // SAFETY: the box is taken back in `press`.
            unsafe { dispatch_async_f(&raw const _dispatch_main_q, Box::into_raw(ctx) as *mut c_void, press) };
            std::thread::sleep(Duration::from_millis(400));
            Ok(json!(done.load(Ordering::SeqCst)))
        }
        "autostart" => keep::autostart(on),
        "tray" => tray(app, c.get("hold_ms").and_then(Value::as_u64).unwrap_or(800), c.get("pick").and_then(Value::as_str).map(str::to_owned)),
        other => Err(format!("unknown: {other}")),
    }
}

fn state(app: &AppHandle) -> Value {
    let window = app.get_webview_window("main").map(|w| {
        json!({
            "visible": w.is_visible().unwrap_or(false),
            "focused": w.is_focused().unwrap_or(false),
            "minimized": w.is_minimized().unwrap_or(false),
            "fullscreen": w.is_fullscreen().unwrap_or(false),
        })
    });
    let tray = app.tray_by_id("keep").map(|t| {
        t.with_inner_tray_icon(|t| {
            let visible = t.ns_status_item().map(|i| {
                // SAFETY: a live NSStatusItem, on the main thread.
                let v: bool = unsafe { msg_send![&*i, isVisible] };
                v
            });
            let rect = t.rect().map(|r| json!([r.position.x, r.position.y, r.size.width, r.size.height]));
            json!({ "visible": visible, "rect": rect })
        })
        .unwrap_or(Value::Null)
    });
    let keep = app.state::<Arc<Keep>>();
    json!({ "window": window, "tray": tray, "hidden": keep.hidden.load(Ordering::SeqCst), "working": keep.working(), "active": keep.active() })
}

extern "C" {
    static _dispatch_main_q: c_void;
    fn dispatch_async_f(queue: *const c_void, ctx: *mut c_void, f: extern "C" fn(*mut c_void));
}

extern "C" fn terminate(_: *mut c_void) {
    // SAFETY: NSApp on the main thread.
    unsafe {
        let ns: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
        let _: () = msg_send![ns, terminate: std::ptr::null::<AnyObject>()];
    }
}

/// `aevt/quit` to this process with `why? = kAEShutDown`, as loginwindow sends it.
extern "C" fn shutdown(_: *mut c_void) {
    let code = |c: &[u8; 4]| u32::from_be_bytes(*c);
    // SAFETY: Foundation on the main thread, documented selectors and types.
    unsafe {
        let class = objc2::class!(NSAppleEventDescriptor);
        let me: *mut AnyObject = msg_send![class, currentProcessDescriptor];
        let ev: *mut AnyObject = msg_send![class, appleEventWithEventClass: code(b"aevt"), eventID: code(b"quit"), targetDescriptor: me, returnID: -1i16, transactionID: 0i32];
        let why: *mut AnyObject = msg_send![class, descriptorWithEnumCode: code(b"shut")];
        let _: () = msg_send![ev, setAttributeDescriptor: why, forKeyword: code(b"why?")];
        // kAENoReply
        let _: *mut AnyObject = msg_send![ev, sendEventWithOptions: 1usize, timeout: 5.0f64, error: std::ptr::null_mut::<*mut AnyObject>()];
    }
}

struct Press {
    title: String,
    done: Arc<std::sync::atomic::AtomicBool>,
}

extern "C" fn press(ctx: *mut c_void) {
    /// The button titled `title` under `view`.
    unsafe fn find(view: *mut AnyObject, title: &str) -> Option<*mut AnyObject> {
        if view.is_null() {
            return None;
        }
        let is_button: bool = msg_send![view, isKindOfClass: objc2::class!(NSButton)];
        if is_button {
            let t: *mut NSString = msg_send![view, title];
            if t.as_ref().is_some_and(|t| t.to_string() == title) {
                return Some(view);
            }
        }
        let subs: *mut AnyObject = msg_send![view, subviews];
        let n: usize = msg_send![subs, count];
        (0..n).find_map(|i| find(msg_send![subs, objectAtIndex: i], title))
    }
    // SAFETY: `ctx` is the box made for this call; AppKit on the main thread.
    unsafe {
        let p = Box::from_raw(ctx as *mut Press);
        let ns: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
        let windows: *mut AnyObject = msg_send![ns, windows];
        let n: usize = msg_send![windows, count];
        for i in 0..n {
            let w: *mut AnyObject = msg_send![windows, objectAtIndex: i];
            // A closed dialog can stay in the list for a while.
            let visible: bool = msg_send![w, isVisible];
            if !visible {
                continue;
            }
            if let Some(b) = find(msg_send![w, contentView], &p.title) {
                p.done.store(true, Ordering::SeqCst);
                let _: () = msg_send![b, performClick: std::ptr::null::<AnyObject>()];
                return;
            }
        }
    }
}

struct Pick {
    item: usize,
    pick: Option<String>,
    out: Arc<Mutex<Value>>,
}

/// While the menu is open (the main queue runs in its tracking loop too).
extern "C" fn in_menu(ctx: *mut c_void) {
    // SAFETY: `ctx` is the box made in `tray`; the status item outlives the open menu.
    unsafe {
        let p = Box::from_raw(ctx as *mut Pick);
        let item = p.item as *mut AnyObject;
        let menu: *mut AnyObject = msg_send![item, menu];
        if menu.is_null() {
            *p.out.lock().unwrap() = json!({ "error": "the menu is not open" });
            return;
        }
        let n: isize = msg_send![menu, numberOfItems];
        let mut items = vec![];
        let mut chosen = None;
        for i in 0..n {
            let it: *mut AnyObject = msg_send![menu, itemAtIndex: i];
            let title: *mut NSString = msg_send![it, title];
            let title = title.as_ref().map(|t| t.to_string()).unwrap_or_default();
            let enabled: bool = msg_send![it, isEnabled];
            if p.pick.as_deref().is_some_and(|w| title.contains(w)) {
                chosen = Some(i);
            }
            items.push(json!({ "title": title, "enabled": enabled }));
        }
        *p.out.lock().unwrap() = json!({ "items": items, "picked": chosen });
        if let Some(i) = chosen {
            let _: () = msg_send![menu, performActionForItemAtIndex: i];
        }
        let _: () = msg_send![menu, cancelTracking];
    }
}

fn tray(app: &AppHandle, hold_ms: u64, pick: Option<String>) -> Result<Value, String> {
    let t = app.tray_by_id("keep").ok_or("no menu-bar icon")?;
    let out = Arc::new(Mutex::new(Value::Null));
    let o = out.clone();
    let item = t
        .with_inner_tray_icon(|t| t.ns_status_item().map(|i| objc2::rc::Retained::as_ptr(&i) as usize))
        .map_err(|e| e.to_string())?
        .ok_or("no status item")?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(hold_ms));
        let ctx = Box::into_raw(Box::new(Pick { item, pick, out: o })) as *mut c_void;
        // SAFETY: the main queue is a process-wide static.
        unsafe { dispatch_async_f(&raw const _dispatch_main_q, ctx, in_menu) };
    });
    // Returns when the menu closes.
    t.with_inner_tray_icon(|t| t.show_menu()).map_err(|e| e.to_string())?;
    std::thread::sleep(Duration::from_millis(100));
    let v = out.lock().unwrap().clone();
    Ok(v)
}

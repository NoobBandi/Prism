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
//! - `{"do":"front"}`: the window comes forward; answers its number (for `screencapture -l`)
//! - `{"do":"behind"}`: the window goes under all others, and works on; answers its number
//! - `{"do":"eval","js":"1 + 1"}`: in the page; answers its value as JSON text
//! - `{"do":"mouse","kind":"down","x":10,"y":20,"button":"left","clicks":1}`: `move`, `down`,
//!   `drag` or `up` at a point of the page, as the system sends it
//! - `{"do":"key","text":"\r","code":36,"cmd":false,"shift":false}`: a key goes down and up
//! - `{"do":"insert","text":"修改"}`: words from an input method; `"marked":true` while they are composed
//! - `{"do":"press","title":"取消"}`: a button of a native dialog; answers whether there was one

use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_foundation::{NSPoint, NSProcessInfo, NSRange, NSString};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::keep::{self, Keep};

pub fn start(app: AppHandle) {
    let Some(dir) = std::env::var_os("PRISM_DEV_DRIVE").map(PathBuf::from) else { return };
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(10));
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
            if let Some(w) = keep::main_window(a).and_then(|w| w.ns_window().ok()) {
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
            if let Some(w) = keep::main_window(a) {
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
        "front" | "behind" | "mouse" | "key" | "insert" => input(app, c.clone()),
        "eval" => {
            // (The window's own page: a browser tab is another one in it.)
            let w = app.get_webview("main").ok_or("no window")?;
            let (tx, rx) = mpsc::channel();
            let js = c.get("js").and_then(Value::as_str).unwrap_or("").to_owned();
            w.eval_with_callback(js, move |v| {
                let _ = tx.send(v);
            })
            .map_err(|e| e.to_string())?;
            rx.recv_timeout(Duration::from_secs(20)).map(Value::String).map_err(|e| e.to_string())
        }
        "autostart" => keep::autostart(on),
        "tray" => tray(app, c.get("hold_ms").and_then(Value::as_u64).unwrap_or(800), c.get("pick").and_then(Value::as_str).map(str::to_owned)),
        other => Err(format!("unknown: {other}")),
    }
}

fn state(app: &AppHandle) -> Value {
    let window = keep::main_window(app).map(|w| {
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

/// Sends the page's view what the system would: the page can't tell the difference.
fn input(app: &AppHandle, c: Value) -> Result<Value, String> {
    let w = app.get_webview("main").ok_or("no window")?;
    let window = w.window();
    let (tx, rx) = mpsc::channel();
    w.with_webview(move |view| {
        let text = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let on = |k: &str| c.get(k).and_then(Value::as_bool).unwrap_or(false);
        let number = |k: &str| c.get(k).and_then(Value::as_f64).unwrap_or(0.0);
        let view = view.inner() as *mut AnyObject;
        // SAFETY: the main window's NSWindow and WKWebView, on the main thread; documented selectors and types.
        unsafe {
            let ns: *mut AnyObject = msg_send![view, window];
            let id: isize = msg_send![ns, windowNumber];
            let now = NSProcessInfo::processInfo().systemUptime();
            let class = objc2::class!(NSEvent);
            let nil = std::ptr::null_mut::<AnyObject>();
            match text("do").as_str() {
                "behind" => {
                    // Under every other window, and no app of its own in the Dock: whoever works here is not disturbed.
                    // WebKit lets a page that nobody sees sleep; not this one.
                    let ns_app: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
                    let _: bool = msg_send![ns_app, setActivationPolicy: 1isize];
                    let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: false];
                    let _: () = msg_send![ns, orderBack: nil];
                    let _: bool = msg_send![ns, makeFirstResponder: view];
                }
                "front" => {
                    let _ = window.show();
                    let _ = window.set_focus();
                    let _: bool = msg_send![ns, makeFirstResponder: view];
                }
                "mouse" => {
                    let at: NSPoint = msg_send![view, convertPoint: NSPoint::new(number("x"), number("y")), toView: nil];
                    let right = text("button") == "right";
                    let kind: usize = match (text("kind").as_str(), right) {
                        ("down", false) => 1,
                        ("up", false) => 2,
                        ("down", true) => 3,
                        ("up", true) => 4,
                        ("drag", _) => 6,
                        _ => 5,
                    };
                    let flags: usize = if on("cmd") { 1 << 20 } else { 0 };
                    let pressure: f32 = if kind == 1 || kind == 6 { 1.0 } else { 0.0 };
                    let e: *mut AnyObject = msg_send![class, mouseEventWithType: kind, location: at, modifierFlags: flags, timestamp: now, windowNumber: id, context: nil, eventNumber: 0isize, clickCount: number("clicks").max(1.0) as isize, pressure: pressure];
                    match kind {
                        1 => { let _: () = msg_send![view, mouseDown: e]; }
                        2 => { let _: () = msg_send![view, mouseUp: e]; }
                        3 => { let _: () = msg_send![view, rightMouseDown: e]; }
                        4 => { let _: () = msg_send![view, rightMouseUp: e]; }
                        6 => { let _: () = msg_send![view, mouseDragged: e]; }
                        _ => { let _: () = msg_send![view, mouseMoved: e]; }
                    }
                }
                "key" => {
                    let flags = (usize::from(on("shift")) << 17) | (usize::from(on("alt")) << 19) | (usize::from(on("cmd")) << 20);
                    let said = NSString::from_str(&text("text"));
                    for kind in [10usize, 11] {
                        let e: *mut AnyObject = msg_send![class, keyEventWithType: kind, location: NSPoint::new(0.0, 0.0), modifierFlags: flags, timestamp: now, windowNumber: id, context: nil, characters: &*said, charactersIgnoringModifiers: &*said, isARepeat: false, keyCode: number("code") as u16];
                        if kind == 11 {
                            let _: () = msg_send![view, keyUp: e];
                            continue;
                        }
                        // A shortcut goes the whole way: the page and the menus are offered it.
                        if on("cmd") {
                            let app: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
                            let _: () = msg_send![app, sendEvent: e];
                        } else {
                            let _: () = msg_send![view, keyDown: e];
                        }
                    }
                }
                _ => {
                    let said = NSString::from_str(&text("text"));
                    let none = NSRange::new(isize::MAX as usize, 0);
                    if on("marked") {
                        let end = NSRange::new(said.length(), 0);
                        let _: () = msg_send![view, setMarkedText: &*said, selectedRange: end, replacementRange: none];
                    } else {
                        let _: () = msg_send![view, insertText: &*said, replacementRange: none];
                    }
                }
            }
            let _ = tx.send(json!(id));
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(20)).map_err(|e| e.to_string())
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

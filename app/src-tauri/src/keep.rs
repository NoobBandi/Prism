//! Keep working on the desktop: a group or a chat keeps working while the
//! window is closed. Groups' and chats' runs count alike everywhere here (the
//! engine's summary has them all). The engine (in this process) does the
//! work; this module keeps the process reachable and quiet:
//!
//! - **Close to the menu bar.** Closing the window while a run is active
//!   (working, resting or waiting for the person) hides it and shows a menu-bar
//!   icon: Open Prism, Pause all / Resume all, Quit Prism. With nothing active,
//!   closing behaves as before. Linux without a tray minimizes instead.
//! - **Native notifications** for a run's `persistent_notify` events while the
//!   window is hidden or behind (the UI shows a toast when it is in front).
//! - **Keep the Mac awake while working** (Settings, off by default): an IOKit
//!   `PreventUserIdleSystemSleep` assertion held only while a run is working,
//!   never while it rests.
//! - **Start at login** (Settings, off by default): a LaunchAgent (macOS), an
//!   XDG autostart entry (Linux) or a Run key (Windows) that starts Prism with
//!   `--background` (hidden, in the menu bar).
//! - **On battery**: the power source is polled once a minute and handed to the
//!   engine (runs on local models pause on battery).
//! - **Quit** (⌘Q, the Dock, the menu-bar icon) with runs working asks first, a logout or a
//!   shutdown doesn't; the next launch resumes them.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use prism_bridge::Handler;
use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager};

/// What the host knows about Keep working.
#[derive(Default)]
pub struct Keep {
    /// The engine's latest `persistent_summary` (counts, runs, stopped).
    summary: Mutex<Value>,
    /// `[persistent]` settings the host acts on.
    pub keep_running_when_closed: AtomicBool,
    pub keep_awake: AtomicBool,
    /// Quitting is settled (nothing at work, or the question was answered): let the app go.
    pub quitting: AtomicBool,
    /// The question before quitting is on screen.
    asking: AtomicBool,
    /// The window is hidden in the menu bar.
    pub hidden: AtomicBool,
    tray: Mutex<Option<TrayIcon>>,
    /// The tray could not be made (Linux without an indicator): minimize instead.
    no_tray: AtomicBool,
    awake: Mutex<Option<awake::Assertion>>,
    zh: AtomicBool,
}

impl Keep {
    pub fn new() -> Arc<Self> {
        let k = Self::default();
        k.keep_running_when_closed.store(true, Ordering::SeqCst);
        k.zh.store(true, Ordering::SeqCst);
        Arc::new(k)
    }

    fn count(&self, key: &str) -> u64 {
        self.summary.lock().unwrap_or_else(|e| e.into_inner()).get(key).and_then(Value::as_u64).unwrap_or(0)
    }

    /// A run is working right now.
    pub fn working(&self) -> bool {
        self.count("working") > 0
    }

    /// A run is going on (working, resting or waiting for the person).
    pub fn active(&self) -> bool {
        self.count("working") + self.count("resting") + self.count("needs_you") > 0
    }

    fn stopped(&self) -> bool {
        self.summary.lock().unwrap_or_else(|e| e.into_inner()).get("stopped").and_then(Value::as_bool).unwrap_or(false)
    }

    fn word(&self, zh: &'static str, en: &'static str) -> &'static str {
        if self.zh.load(Ordering::SeqCst) {
            zh
        } else {
            en
        }
    }
}

/// Every bridge event passes through here (before it reaches the UI).
pub fn observe(app: &AppHandle, keep: &Arc<Keep>, payload: &Value) {
    let kind = payload.pointer("/event/type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "persistent_summary" => {
            if let Some(s) = payload.pointer("/event/summary") {
                *keep.summary.lock().unwrap_or_else(|e| e.into_inner()) = s.clone();
            }
            sync_main(app, keep);
        }
        "persistent_notify" => notify(app, keep, payload),
        "config_changed" => {
            let (app, keep) = (app.clone(), keep.clone());
            tauri::async_runtime::spawn(async move { load_settings(&app, &keep).await });
        }
        _ => {}
    }
}

/// Read the `[persistent]` settings (at start and after Settings saves).
pub async fn load_settings(app: &AppHandle, keep: &Arc<Keep>) {
    let Some(handler) = handler(app) else { return };
    if let Ok(v) = handler.call("persistent_settings", Value::Null).await {
        let flag = |k: &str, d: bool| v.pointer(&format!("/config/{k}")).and_then(Value::as_bool).unwrap_or(d);
        keep.keep_running_when_closed.store(flag("keep_running_when_closed", true), Ordering::SeqCst);
        keep.keep_awake.store(flag("keep_awake_while_working", false), Ordering::SeqCst);
    }
    if let Ok(c) = handler.call("get_config", Value::Null).await {
        let lang = c.get("language").and_then(Value::as_str).unwrap_or("zh-TW");
        keep.zh.store(!lang.starts_with("en"), Ordering::SeqCst);
    }
    if let Ok(s) = handler.call("persistent_list", Value::Null).await {
        *keep.summary.lock().unwrap_or_else(|e| e.into_inner()) = s;
    }
    sync_main(app, keep);
}

/// [`sync`] on the main thread: the tray and its menu live there, and events
/// come from the engine's threads.
fn sync_main(app: &AppHandle, keep: &Arc<Keep>) {
    let (a, k) = (app.clone(), keep.clone());
    let _ = app.run_on_main_thread(move || sync(&a, &k));
}

fn handler(app: &AppHandle) -> Option<Arc<dyn Handler>> {
    app.try_state::<crate::BridgeState>().map(|s| s.0.clone())
}

/// The tray and the keep-awake assertion follow the runs (main thread).
pub fn sync(app: &AppHandle, keep: &Arc<Keep>) {
    // Keep awake: only while a run is actually working, and only when asked.
    {
        let want = keep.keep_awake.load(Ordering::SeqCst) && keep.working();
        let mut a = keep.awake.lock().unwrap_or_else(|e| e.into_inner());
        match (want, a.is_some()) {
            (true, false) => *a = awake::Assertion::begin("Prism: Keep working is at work"),
            (false, true) => *a = None,
            _ => {}
        }
    }
    let show = keep.active() || keep.hidden.load(Ordering::SeqCst) || keep.stopped() || keep.count("paused") > 0;
    let mut tray = keep.tray.lock().unwrap_or_else(|e| e.into_inner());
    if show && tray.is_none() && !keep.no_tray.load(Ordering::SeqCst) {
        match build_tray(app, keep) {
            Ok(t) => *tray = Some(t),
            Err(e) => {
                eprintln!("Keep working: no menu-bar icon ({e}); closing the window will minimize it");
                keep.no_tray.store(true, Ordering::SeqCst);
            }
        }
    }
    if let Some(t) = tray.as_ref() {
        let _ = t.set_visible(show);
        let _ = t.set_tooltip(Some(tooltip(keep)));
        if let Ok(menu) = menu(app, keep) {
            let _ = t.set_menu(Some(menu));
        }
    }
}

fn tooltip(keep: &Keep) -> String {
    let (w, r, n) = (keep.count("working"), keep.count("resting"), keep.count("needs_you"));
    if keep.stopped() {
        return keep.word("Prism · 持續工作已全部暫停", "Prism · Keep working is paused").into();
    }
    if keep.zh.load(Ordering::SeqCst) {
        format!("Prism · 工作中 {w} · 休息 {r} · 需要你 {n}")
    } else {
        format!("Prism · working {w} · resting {r} · needs you {n}")
    }
}

fn menu(app: &AppHandle, keep: &Keep) -> tauri::Result<Menu<tauri::Wry>> {
    let m = Menu::new(app)?;
    // One line per run (it opens the conversation): its group (a chat's title)
    // and where it stands.
    let runs = keep.summary.lock().unwrap_or_else(|e| e.into_inner()).get("runs").cloned().unwrap_or(Value::Null);
    let mut any = false;
    for r in runs.as_array().into_iter().flatten().take(8) {
        let group = run_label(r.get("group").and_then(Value::as_str).unwrap_or(""));
        let st = match r.get("status").and_then(Value::as_str).unwrap_or("") {
            "working" => keep.word("工作中", "working"),
            "resting" => keep.word("休息中", "resting"),
            "needs_you" => keep.word("需要你", "needs you"),
            "paused" => keep.word("已暫停", "paused"),
            _ => continue,
        };
        m.append(&MenuItem::with_id(app, format!("run:{}", r.get("thread_id").and_then(Value::as_str).unwrap_or("")), format!("{group} · {st}"), true, None::<&str>)?)?;
        any = true;
    }
    if any {
        m.append(&PredefinedMenuItem::separator(app)?)?;
    }
    m.append(&MenuItem::with_id(app, "keep:open", keep.word("打開 Prism", "Open Prism"), true, None::<&str>)?)?;
    let all = if keep.stopped() { keep.word("全部繼續", "Resume all") } else { keep.word("全部暫停", "Pause all") };
    m.append(&MenuItem::with_id(app, "keep:all", all, keep.active() || keep.stopped(), None::<&str>)?)?;
    m.append(&PredefinedMenuItem::separator(app)?)?;
    m.append(&MenuItem::with_id(app, "keep:quit", keep.word("結束 Prism", "Quit Prism"), true, None::<&str>)?)?;
    Ok(m)
}

/// What a run goes by in the menu: its group's name or its chat's title, kept short.
fn run_label(name: &str) -> String {
    let name = name.lines().next().unwrap_or("").trim();
    if name.is_empty() {
        return "Prism".into();
    }
    if name.chars().count() > 40 {
        format!("{}…", name.chars().take(40).collect::<String>())
    } else {
        name.to_string()
    }
}

fn build_tray(app: &AppHandle, keep: &Arc<Keep>) -> tauri::Result<TrayIcon> {
    let mut b = TrayIconBuilder::with_id("keep").tooltip(tooltip(keep)).menu(&menu(app, keep)?).show_menu_on_left_click(true);
    if let Some(icon) = app.default_window_icon().cloned() {
        b = b.icon(icon);
    }
    let k = keep.clone();
    b.on_menu_event(move |app, ev| {
        let id = ev.id().as_ref().to_string();
        match id.as_str() {
            "keep:open" => show_window(app, &k),
            "keep:quit" => {
                if !on_exit_requested(app, &k) {
                    k.quitting.store(true, Ordering::SeqCst);
                    app.exit(0);
                }
            }
            "keep:all" => {
                let pause = !k.stopped();
                if let Some(h) = handler(app) {
                    tauri::async_runtime::spawn(async move {
                        let _ = h.call(if pause { "persistent_pause_all" } else { "persistent_resume_all" }, Value::Null).await;
                    });
                }
            }
            other if other.starts_with("run:") => {
                show_window(app, &k);
                // The UI opens the conversation (like a notification click).
                use tauri::Emitter;
                let _ = app.emit("prism://event", json!({ "thread_id": null, "event": { "type": "notification_click", "thread_id": &other[4..] } }));
            }
            _ => {}
        }
    })
    .build(app)
}

/// The app's window. (Not `get_webview_window`: it knows none that has a
/// second page in it, which a browser tab of the workbench is.)
pub fn main_window(app: &AppHandle) -> Option<tauri::Window> {
    app.get_window("main")
}

/// Bring the window back (the tray, a Dock click, a notification).
pub fn show_window(app: &AppHandle, keep: &Arc<Keep>) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    keep.hidden.store(false, Ordering::SeqCst);
    sync(app, keep);
}

/// The window's close button: hide to the menu bar while a run is active.
/// Returns true when the close was turned into a hide.
pub fn on_close(window: &tauri::Window, keep: &Arc<Keep>) -> bool {
    if keep.quitting.load(Ordering::SeqCst) || !keep.keep_running_when_closed.load(Ordering::SeqCst) || !keep.active() {
        return false;
    }
    keep.hidden.store(true, Ordering::SeqCst);
    let app = window.app_handle().clone();
    sync(&app, keep);
    if keep.no_tray.load(Ordering::SeqCst) {
        let _ = window.minimize();
    } else if window.is_fullscreen().unwrap_or(false) {
        // Hidden in full screen, it would leave its space behind, all black:
        // out of full screen first, then hide (unless it was asked back).
        let (w, k) = (window.clone(), keep.clone());
        after_fullscreen(window, move || {
            if k.hidden.load(Ordering::SeqCst) {
                let _ = w.hide();
            }
        });
        let _ = window.set_fullscreen(false);
    } else {
        let _ = window.hide();
    }
    true
}

/// Runs `then` once the window has left full screen, its animation over
/// (`is_fullscreen` and the style mask change as it begins; a window hidden
/// before the end comes back). Main thread.
#[cfg(target_os = "macos")]
fn after_fullscreen(window: &tauri::Window, then: impl Fn() + 'static) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send, rc::Retained};
    use objc2_foundation::NSString;
    use std::cell::RefCell;
    use std::rc::Rc;
    let Ok(ns) = window.ns_window() else { return then() };
    let observer: Rc<RefCell<Option<Retained<AnyObject>>>> = Rc::default();
    let own = observer.clone();
    let block = block2::RcBlock::new(move |_: *mut AnyObject| {
        // Once.
        if let Some(o) = own.borrow_mut().take() {
            // SAFETY: the token this observer was registered with.
            unsafe {
                let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
                let _: () = msg_send![center, removeObserver: &*o];
            }
            then();
        }
    });
    // SAFETY: the main window's NSWindow, on the main thread; the center copies
    // the block and posts this notification on the main thread.
    unsafe {
        let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
        let name = NSString::from_str("NSWindowDidExitFullScreenNotification");
        let token: Retained<AnyObject> = msg_send![center, addObserverForName: &*name, object: ns as *mut AnyObject, queue: std::ptr::null_mut::<AnyObject>(), usingBlock: &*block];
        *observer.borrow_mut() = Some(token);
    }
}

#[cfg(not(target_os = "macos"))]
fn after_fullscreen(_: &tauri::Window, then: impl Fn() + 'static) {
    then();
}

/// ⌘Q (or the app menu's, the Dock's or the menu-bar icon's Quit) while runs are working: ask first. Returns
/// true when the exit should wait for the answer.
pub fn on_exit_requested(app: &AppHandle, keep: &Arc<Keep>) -> bool {
    // The last window already closed (keep-running off): nothing to come back to, let it go.
    if keep.quitting.load(Ordering::SeqCst) || !keep.working() || main_window(app).is_none() {
        return false;
    }
    if keep.asking.swap(true, Ordering::SeqCst) {
        return true; // asked already
    }
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let n = keep.count("working");
    let msg = if keep.zh.load(Ordering::SeqCst) {
        format!("有 {n} 個持續工作正在進行（群組或對話）。要結束 Prism 嗎？它們會暫停，下次打開 Prism 時接著做。")
    } else {
        format!("{n} Keep-working run(s) are at work (groups or chats). Quit Prism? They pause and pick up when Prism opens again.")
    };
    let (app2, k) = (app.clone(), keep.clone());
    let mut ask = app.dialog().message(msg).title("Prism").buttons(MessageDialogButtons::OkCancelCustom(keep.word("結束", "Quit").into(), keep.word("取消", "Cancel").into()));
    // On the window, brought back for it from the menu bar or the Dock (a
    // dialog on its own is the system's: it would outlive Prism).
    let was_hidden = keep.hidden.load(Ordering::SeqCst);
    show_window(app, keep);
    if let Some(w) = main_window(app) {
        ask = ask.parent(&w);
    }
    ask.show(move |yes| {
        k.asking.store(false, Ordering::SeqCst);
        if yes {
            k.quitting.store(true, Ordering::SeqCst);
            app2.exit(0);
        } else if was_hidden {
            // Back to the menu bar, where it was.
            let (a, k) = (app2.clone(), k.clone());
            let _ = app2.run_on_main_thread(move || {
                k.hidden.store(true, Ordering::SeqCst);
                if let Some(w) = main_window(&a) {
                    let _ = w.hide();
                }
                sync(&a, &k);
            });
        }
    });
    true
}

/// A run's notification, shown natively while the window is away.
fn notify(app: &AppHandle, keep: &Arc<Keep>, payload: &Value) {
    let window_here = main_window(app).is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if window_here {
        return; // the UI shows a toast
    }
    let ev = payload.get("event").cloned().unwrap_or(Value::Null);
    // The group's name, or the chat's title.
    let group = run_label(ev.get("group").and_then(Value::as_str).unwrap_or(""));
    let text = ev.get("text").and_then(Value::as_str).unwrap_or("");
    let body = match ev.get("kind").and_then(Value::as_str).unwrap_or("") {
        "needs_you" => keep.word("需要你決定一件事", "needs you to decide something"),
        "paused" => keep.word("暫停了", "paused"),
        "done" => keep.word("完成了", "is done"),
        _ => keep.word("有新進度", "has news"),
    };
    let body = if text.is_empty() || ev.get("kind").and_then(Value::as_str) == Some("needs_you") { body.to_string() } else { text.chars().take(180).collect() };
    let thread = payload.get("thread_id").and_then(Value::as_str);
    if let Err(e) = crate::notify::send(app, &group, &body, thread) {
        eprintln!("Keep working: notification failed: {e}");
    }
}

/// Started by the login item: stay hidden in the menu bar.
pub fn started_in_background() -> bool {
    std::env::args().any(|a| a == "--background")
}

/// Poll the power source once a minute (runs on local models pause on battery).
pub fn watch_power(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last: Option<bool> = None;
        loop {
            let now = power::on_battery();
            if now.is_some() && now != last {
                if let Some(h) = handler(&app) {
                    let _ = h.call("set_on_battery", json!({ "on": now.unwrap_or(false) })).await;
                }
                last = now;
            }
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    });
}

// ── quitting on macOS ────────────────────────────────────────────────────────

/// ⌘Q, the Dock's Quit and AppleScript's `quit` end in `terminate:`, which asks
/// the application delegate (`applicationShouldTerminate:`). Tauri's delegate
/// doesn't answer it, and no `ExitRequested` comes, so the answer is added here.
#[cfg(target_os = "macos")]
pub mod quit {
    use std::ffi::c_void;
    use std::sync::{Arc, OnceLock};

    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use tauri::{AppHandle, Manager};

    static APP: OnceLock<AppHandle> = OnceLock::new();

    // NSApplicationTerminateReply
    const CANCEL: usize = 0;
    const NOW: usize = 1;

    /// Logging out, restarting or shutting down: the quit event says why. Prism
    /// doesn't hold that up; its runs go on at the next launch.
    fn system_going_down() -> bool {
        // kAEQuitReason
        const WHY: u32 = u32::from_be_bytes(*b"why?");
        // SAFETY: plain getters on the main thread; the results may be nil.
        unsafe {
            let m: *mut AnyObject = msg_send![objc2::class!(NSAppleEventManager), sharedAppleEventManager];
            let ev: *mut AnyObject = msg_send![m, currentAppleEvent];
            if ev.is_null() {
                return false;
            }
            let why: *mut AnyObject = msg_send![ev, attributeDescriptorForKeyword: WHY];
            !why.is_null()
        }
    }

    extern "C-unwind" fn should_terminate(_: *mut AnyObject, _: Sel, _: *mut c_void) -> usize {
        let Some(app) = APP.get() else { return NOW };
        let Some(keep) = app.try_state::<Arc<super::Keep>>() else { return NOW };
        if !system_going_down() && super::on_exit_requested(app, &keep) {
            CANCEL
        } else {
            NOW
        }
    }

    /// Main thread, once the application delegate is set.
    pub fn install(app: &AppHandle) {
        if APP.set(app.clone()).is_err() {
            return;
        }
        // SAFETY: the signature is `applicationShouldTerminate:`'s
        // (NSUInteger, self, _cmd, NSApplication *), and the class lives as
        // long as the process. A class that answers it already is left alone.
        unsafe {
            let ns: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
            let delegate: *mut AnyObject = msg_send![ns, delegate];
            let Some(delegate) = delegate.as_ref() else { return };
            let class = delegate.class() as *const AnyClass as *mut AnyClass;
            let f: extern "C-unwind" fn(*mut AnyObject, Sel, *mut c_void) -> usize = should_terminate;
            let imp: Imp = std::mem::transmute(f);
            let added = objc2::ffi::class_addMethod(class, sel!(applicationShouldTerminate:), imp, c"Q@:@".as_ptr());
            if !added.as_bool() {
                prism_bridge::logging::app_warning("quit", "the delegate already answers applicationShouldTerminate:");
            }
        }
    }
}

// ── start at login ──────────────────────────────────────────────────────────

/// `app_autostart {on}`: install or remove the login item.
pub fn autostart(on: bool) -> Result<Value, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    login::set(on, &exe).map_err(|e| e.to_string())?;
    Ok(json!(on))
}

pub mod login {
    use std::path::Path;

    pub const LABEL: &str = "dev.prism.app.keepworking";

    /// The LaunchAgent that starts Prism hidden at login (macOS).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn plist(exe: &Path) -> String {
        let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>{}</string>\n    <string>--background</string>\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n</plist>\n",
            esc(&exe.to_string_lossy())
        )
    }

    /// The XDG autostart entry (Linux).
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn desktop_entry(exe: &Path) -> String {
        format!("[Desktop Entry]\nType=Application\nName=Prism\nExec=\"{}\" --background\nX-GNOME-Autostart-enabled=true\nNoDisplay=false\n", exe.to_string_lossy())
    }

    pub fn set(on: bool, exe: &Path) -> std::io::Result<()> {
        #[cfg(target_os = "macos")]
        {
            let dir = dirs_home().join("Library/LaunchAgents");
            let file = dir.join(format!("{LABEL}.plist"));
            if on {
                std::fs::create_dir_all(&dir)?;
                std::fs::write(&file, plist(exe))?;
            } else if file.exists() {
                std::fs::remove_file(&file)?;
            }
        }
        #[cfg(target_os = "linux")]
        {
            let base = std::env::var_os("XDG_CONFIG_HOME").map(std::path::PathBuf::from).unwrap_or_else(|| dirs_home().join(".config"));
            let file = base.join("autostart/prism.desktop");
            if on {
                std::fs::create_dir_all(file.parent().unwrap_or(&base))?;
                std::fs::write(&file, desktop_entry(exe))?;
            } else if file.exists() {
                std::fs::remove_file(&file)?;
            }
        }
        #[cfg(target_os = "windows")]
        {
            let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
            let status = if on {
                std::process::Command::new("reg").args(["add", key, "/v", "Prism", "/t", "REG_SZ", "/d", &format!("\"{}\" --background", exe.display()), "/f"]).status()?
            } else {
                std::process::Command::new("reg").args(["delete", key, "/v", "Prism", "/f"]).status()?
            };
            if on && !status.success() {
                return Err(std::io::Error::other("reg add failed"));
            }
        }
        let _ = (on, exe);
        Ok(())
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn dirs_home() -> std::path::PathBuf {
        std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(|| std::path::PathBuf::from("/"))
    }
}

// ── keep awake (macOS IOKit) ────────────────────────────────────────────────

mod awake {
    /// A power assertion that keeps the Mac from idle-sleeping, released when dropped.
    pub struct Assertion(#[allow(dead_code)] u32);

    #[cfg(target_os = "macos")]
    mod sys {
        use std::ffi::c_void;
        pub type CFStringRef = *const c_void;
        #[link(name = "IOKit", kind = "framework")]
        extern "C" {
            pub fn IOPMAssertionCreateWithName(kind: CFStringRef, level: u32, name: CFStringRef, id: *mut u32) -> i32;
            pub fn IOPMAssertionRelease(id: u32) -> i32;
        }
        pub const LEVEL_ON: u32 = 255;
    }

    impl Assertion {
        #[cfg(target_os = "macos")]
        pub fn begin(reason: &str) -> Option<Self> {
            use objc2_foundation::NSString;
            // NSString is toll-free bridged to CFString.
            let kind = NSString::from_str("PreventUserIdleSystemSleep");
            let name = NSString::from_str(reason);
            let mut id: u32 = 0;
            // SAFETY: both strings outlive the call; the id is written by IOKit.
            let rc = unsafe {
                sys::IOPMAssertionCreateWithName(&*kind as *const NSString as sys::CFStringRef, sys::LEVEL_ON, &*name as *const NSString as sys::CFStringRef, &mut id)
            };
            (rc == 0).then_some(Self(id))
        }

        #[cfg(not(target_os = "macos"))]
        pub fn begin(_reason: &str) -> Option<Self> {
            None
        }
    }

    #[cfg(target_os = "macos")]
    impl Drop for Assertion {
        fn drop(&mut self) {
            // SAFETY: the id came from IOPMAssertionCreateWithName.
            unsafe { sys::IOPMAssertionRelease(self.0) };
        }
    }

    // SAFETY: the assertion id is a plain integer handle.
    unsafe impl Send for Assertion {}
}

// ── the power source (macOS IOKit) ──────────────────────────────────────────

mod power {
    /// Whether the Mac runs on battery (None: unknown, or not a Mac).
    #[cfg(target_os = "macos")]
    pub fn on_battery() -> Option<bool> {
        use std::ffi::c_void;
        #[link(name = "IOKit", kind = "framework")]
        extern "C" {
            fn IOPSCopyPowerSourcesInfo() -> *const c_void;
            fn IOPSGetProvidingPowerSourceType(snapshot: *const c_void) -> *const c_void;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFRelease(cf: *const c_void);
        }
        // SAFETY: the snapshot is released once; the type string follows the
        // Get rule (not ours) and is read while the snapshot lives.
        unsafe {
            let snap = IOPSCopyPowerSourcesInfo();
            if snap.is_null() {
                return None;
            }
            let kind = IOPSGetProvidingPowerSourceType(snap);
            let out = if kind.is_null() {
                None
            } else {
                let s = &*(kind as *const objc2_foundation::NSString);
                Some(s.to_string() == "Battery Power")
            };
            CFRelease(snap);
            out
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn on_battery() -> Option<bool> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_from_the_summary() {
        let k = Keep::new();
        assert!(!k.active() && !k.working());
        *k.summary.lock().unwrap() = json!({ "working": 0, "resting": 1, "needs_you": 0, "paused": 0, "stopped": false });
        assert!(k.active() && !k.working());
        *k.summary.lock().unwrap() = json!({ "working": 2, "resting": 0, "needs_you": 0 });
        assert!(k.working());
        assert!(tooltip(&k).contains('2'));
    }

    #[test]
    fn run_labels_are_short() {
        assert_eq!(run_label(""), "Prism");
        assert_eq!(run_label("Night shift"), "Night shift");
        let long = "盯著 PR #12 的 CI，壞了就修，全綠時告訴我，然後再看一次所有的相依套件有沒有更新";
        assert!(run_label(long).ends_with('…') && run_label(long).chars().count() == 41);
        assert_eq!(run_label("first line\nsecond"), "first line");
    }

    #[test]
    fn login_item_files() {
        let exe = std::path::Path::new("/Applications/Prism & Co.app/Contents/MacOS/prism-app");
        let p = login::plist(exe);
        assert!(p.contains("<string>/Applications/Prism &amp; Co.app/Contents/MacOS/prism-app</string>"));
        assert!(p.contains("<string>--background</string>") && p.contains("<key>RunAtLoad</key>"));
        assert!(p.contains(login::LABEL));
        let d = login::desktop_entry(std::path::Path::new("/usr/bin/prism"));
        assert!(d.contains("Exec=\"/usr/bin/prism\" --background"));
    }
}

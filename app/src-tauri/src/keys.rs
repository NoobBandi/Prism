//! Keep keys a webview leaves unhandled from being typed into it (macOS).
//!
//! The built-in browser needs Tauri's `unstable` multi-webview feature, and
//! with it every webview in the window, the main UI included, is a child
//! webview that wry adds straight into tao's view of the window. tao's
//! `keyDown:` runs `interpretKeyEvents:` on any key that reaches it, so a key
//! the page leaves unhandled (→ at the end of a text field, for instance) is
//! typed back into the focused field as its function-key character ``,
//! drawn as a box. A window's only webview is spared because wry wraps it in
//! a parent view whose `keyDown:` just offers the key to the menu.
//!
//! [`contain`] puts a responder between the webview and tao's view that ends
//! such keys. Menu shortcuts are unaffected: AppKit offers key equivalents to
//! the menu before any view's `keyDown:`.

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::Retained;
    use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSEvent, NSResponder, NSView};

    define_class!(
        // SAFETY: NSResponder has no subclassing requirements and this class
        // has no Drop.
        #[unsafe(super(NSResponder))]
        #[thread_kind = MainThreadOnly]
        #[name = "PrismKeyStop"]
        struct KeyStop;

        impl KeyStop {
            /// A key the webview left unhandled goes no further.
            #[unsafe(method(keyDown:))]
            fn key_down(&self, _event: &NSEvent) {}
        }
    );

    impl KeyStop {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(());
            // SAFETY: NSResponder's designated initializer.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// Its address names the webview's [`KeyStop`] among its associated objects.
    static KEY_STOP: u8 = 0;

    pub fn contain(webview: &tauri::Webview) {
        let label = webview.label().to_string();
        let hooked = webview.with_webview(|w| {
            let Some(mtm) = MainThreadMarker::new() else { return };
            // SAFETY: on macOS the platform webview is wry's WKWebView, an
            // NSView alive for this call.
            let view: &NSView = unsafe { &*w.inner().cast::<NSView>() };
            let already = unsafe {
                !objc2::ffi::objc_getAssociatedObject((view as *const NSView).cast(), std::ptr::addr_of!(KEY_STOP).cast())
                    .is_null()
            };
            if already {
                return;
            }
            let stop = KeyStop::new(mtm);
            // SAFETY: the view's next responder is its superview (tao's view),
            // which outlives it; the view retains the stop as an associated
            // object, so the stop lives as long as the view.
            unsafe {
                stop.setNextResponder(view.nextResponder().as_deref());
                view.setNextResponder(Some(&stop));
                objc2::ffi::objc_setAssociatedObject(
                    (view as *const NSView).cast_mut().cast(),
                    std::ptr::addr_of!(KEY_STOP).cast(),
                    Retained::as_ptr(&stop).cast_mut().cast(),
                    objc2::ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
                );
            }
        });
        if let Err(e) = hooked {
            eprintln!("prism: cannot contain {label}'s unhandled keys: {e}");
        }
    }
}

/// See the module docs. No-op outside macOS (WebView2 and WebKitGTK keep a
/// focused webview's keys to themselves).
pub fn contain(webview: &tauri::Webview) {
    #[cfg(target_os = "macos")]
    imp::contain(webview);
    #[cfg(not(target_os = "macos"))]
    let _ = webview;
}

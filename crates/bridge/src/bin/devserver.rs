//! `prism-devserver`: serves `app/ui` at http://127.0.0.1:7878/ and the bridge
//! over WebSocket at ws://127.0.0.1:7878/ws so the UI can be developed and
//! tested in a normal browser.
//!
//! Usage: `prism-devserver [--mock] [--port 7878] [--ui <dir>]`
//! or `prism-devserver --check-theme <folder|zip|theme.json> [--strict] [--json]
//! [--lang en|zh-TW]`, which exits 1 when the theme has errors (with
//! `--strict`, warnings too).
//!
//! Protocol (see docs/BRIDGE.md):
//!   client -> `{"id":1,"cmd":"...","args":{...}}`
//!   server -> `{"id":1,"ok":<result>}` | `{"id":1,"err":"msg"}` | `{"event":<payload>}`

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use futures::{FutureExt, SinkExt, StreamExt};
use prism_bridge::{mock::MockBridge, EventSink, Handler};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;

#[derive(Clone)]
struct AppState {
    handler: Arc<dyn Handler>,
    events: broadcast::Sender<Value>,
    port: u16,
}

struct Args {
    mock: bool,
    port: u16,
    ui: PathBuf,
}

fn parse_args() -> Args {
    let mut mock = false;
    let mut port = 7878u16;
    let mut ui: Option<PathBuf> = None;
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--mock" => mock = true,
            "--port" => port = it.next().and_then(|p| p.parse().ok()).unwrap_or(port),
            "--ui" => ui = it.next().map(PathBuf::from),
            "-h" | "--help" => {
                println!("prism-devserver [--mock] [--port 7878] [--ui <dir>]\nprism-devserver --check-theme <folder|zip|theme.json> [--strict] [--json] [--lang en|zh-TW]");
                std::process::exit(0);
            }
            other => eprintln!("ignoring unknown argument {other}"),
        }
    }
    let ui = ui.unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../app/ui"));
    Args { mock, port, ui }
}

/// `--check-theme`: the report, then the exit code.
fn check_theme(path: &std::path::Path, strict: bool, as_json: bool, lang: &str) -> i32 {
    use prism_bridge::user_themes::check;
    let report = check::check(path, false, &Default::default());
    if as_json {
        let mut out = json!(report);
        for (i, f) in report.findings.iter().enumerate() {
            let [what, see, fix] = check::words(f, lang);
            out["findings"][i]["message"] = json!(what);
            out["findings"][i]["see"] = json!(see);
            out["findings"][i]["fix"] = json!(fix);
        }
        println!("{out:#}");
    } else {
        print!("{}", check::render(&report, lang));
    }
    i32::from(report.errors > 0 || strict && report.warnings > 0)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Started by ssh as its SSH_ASKPASS: answer through the running server.
    if let Some(code) = prism_bridge::askpass_helper() {
        std::process::exit(code);
    }
    let mut it = std::env::args().skip_while(|a| a != "--check-theme");
    if it.next().is_some() {
        let Some(path) = it.next() else {
            eprintln!("--check-theme needs a theme's folder, a .zip or a theme.json");
            std::process::exit(2);
        };
        let all: Vec<String> = std::env::args().collect();
        let has = |flag: &str| all.iter().any(|a| a == flag);
        let lang = all.iter().position(|a| a == "--lang").and_then(|i| all.get(i + 1)).map_or("en", String::as_str);
        std::process::exit(check_theme(std::path::Path::new(&path), has("--strict"), has("--json"), lang));
    }
    // Warnings and errors to <PRISM_HOME>/logs/prism.log, everything at
    // `RUST_LOG` (default info) to stderr.
    prism_bridge::logging::init(&prism_config::prism_home(), true);
    let args = parse_args();
    let (events, _) = broadcast::channel::<Value>(4096);
    let tx = events.clone();
    let sink: EventSink = Arc::new(move |payload| {
        let _ = tx.send(payload);
    });
    let handler: Arc<dyn Handler> = if args.mock {
        Arc::new(MockBridge::new(sink))
    } else {
        real_handler(sink)?
    };

    let state = AppState { handler, events, port: args.port };
    let ui = std::fs::canonicalize(&args.ui).unwrap_or(args.ui.clone());
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/media/{path}", get(media))
        .fallback_service(ServeDir::new(&ui).append_index_html_on_directories(true))
        .layer(SetResponseHeaderLayer::overriding(header::CACHE_CONTROL, HeaderValue::from_static("no-store")))
        .with_state(state);

    // Bind loopback only.
    let addr = SocketAddr::from(([127, 0, 0, 1], args.port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!(
        "prism-devserver{} — UI http://{addr}/  ws://{addr}/ws  (serving {})",
        if args.mock { " [mock]" } else { "" },
        ui.display()
    );
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(feature = "engine")]
fn real_handler(sink: EventSink) -> anyhow::Result<Arc<dyn Handler>> {
    Ok(Arc::new(prism_bridge::Bridge::from_disk(sink)?))
}

#[cfg(not(feature = "engine"))]
fn real_handler(_sink: EventSink) -> anyhow::Result<Arc<dyn Handler>> {
    anyhow::bail!("built without the `engine` feature; run with --mock")
}

/// A generated video, as the desktop app's `prism-media:` gives it.
#[cfg(feature = "engine")]
async fn media(uri: axum::http::Uri, headers: HeaderMap) -> Response {
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
    let path = uri.path().trim_start_matches("/media/").to_string();
    let Ok(r) = tokio::task::spawn_blocking(move || prism_bridge::media::reply(&path, range.as_deref())).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut out = (StatusCode::from_u16(r.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), r.body).into_response();
    for (k, v) in r.headers {
        if let Ok(v) = HeaderValue::from_str(&v) {
            out.headers_mut().insert(k, v);
        }
    }
    out
}

#[cfg(not(feature = "engine"))]
async fn media() -> StatusCode {
    StatusCode::NOT_FOUND
}

/// Reject cross-site WebSocket connections: only pages served by this server
/// (or no Origin, e.g. scripts) may connect.
fn origin_allowed(headers: &HeaderMap, port: u16) -> bool {
    match headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        None => true,
        Some(o) => o == format!("http://127.0.0.1:{port}") || o == format!("http://localhost:{port}"),
    }
}

async fn ws_handler(ws: WebSocketUpgrade, headers: HeaderMap, State(state): State<AppState>) -> Response {
    if !origin_allowed(&headers, state.port) {
        return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
    }
    ws.on_upgrade(move |socket| client(socket, state))
}

async fn client(socket: WebSocket, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

    // Writer: replies + broadcast events.
    let mut events = state.events.subscribe();
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                msg = out_rx.recv() => match msg {
                    Some(m) => if sender.send(Message::Text(m.into())).await.is_err() { break },
                    None => break,
                },
                ev = events.recv() => match ev {
                    Ok(payload) => {
                        let m = json!({ "event": payload }).to_string();
                        if sender.send(Message::Text(m.into())).await.is_err() { break }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => tracing::warn!("ws client lagged {n} events"),
                    Err(_) => break,
                },
            }
        }
    });

    while let Some(Ok(msg)) = receiver.next().await {
        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Close(_) => break,
            _ => continue,
        };
        let req: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                let _ = out_tx.send(json!({ "id": null, "err": format!("bad json: {e}") }).to_string());
                continue;
            }
        };
        let handler = state.handler.clone();
        let out = out_tx.clone();
        tokio::spawn(async move {
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("").to_string();
            let args = req.get("args").cloned().unwrap_or(Value::Null);
            if cmd == prism_bridge::logging::CLIENT_ERROR_CMD {
                prism_bridge::logging::client_error(&args);
                let _ = out.send(json!({ "id": id, "ok": null }).to_string());
                return;
            }
            let fut = std::panic::AssertUnwindSafe(handler.call(&cmd, args));
            let reply = match fut.catch_unwind().await {
                Ok(Ok(v)) => json!({ "id": id, "ok": v }),
                Ok(Err(e)) => {
                    prism_bridge::logging::call_failed(&cmd, &e);
                    json!({ "id": id, "err": e })
                }
                Err(_) => json!({ "id": id, "err": format!("internal error (panic) in '{cmd}'") }),
            };
            let _ = out.send(reply.to_string());
        });
    }
    writer.abort();
}

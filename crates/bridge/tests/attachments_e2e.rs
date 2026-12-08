//! Attachments end to end through the real bridge + engine: a PDF extracted by
//! `extract_document` and an image sent as `images` on `Op::UserMessage` must
//! both arrive in the request body of an OpenAI-compatible server (a fake one
//! on 127.0.0.1, random port). The Anthropic / Gemini / Responses request
//! shapes for images are covered in `crates/engine/tests/provider_request.rs`.
#![cfg(feature = "engine")]

#[path = "../../engine/tests/fake_http/mod.rs"]
mod fake_http;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use fake_http::{serve, sse_text, Resp};
use prism_bridge::{EventSink, Handler};
use prism_config::{Config, ProviderConfig, ProviderKind};
use serde_json::{json, Value};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn image_and_pdf_text_reach_an_openai_compatible_server() {
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("PRISM_HOME", home.path());
    std::env::set_var("PRISM_OFFLINE_CATALOG", "1");
    std::env::set_var("PRISM_NO_KEYRING", "1");

    let srv = serve(|r| {
        if r.path.ends_with("/chat/completions") {
            Resp::Sse(sse_text("Got the report and the picture."))
        } else if r.path.ends_with("/models") {
            Resp::json(json!({"data": [{"id": "vision-test"}]}))
        } else {
            Resp::not_found()
        }
    })
    .await;

    let mut cfg = Config::default();
    cfg.providers.insert(
        "fake".into(),
        ProviderConfig {
            kind: ProviderKind::OpenaiCompat,
            base_url: format!("{}/v1", srv.base),
            api_key: Some("test-key".into()),
            enabled_models: vec!["vision-test".into()],
            ..Default::default()
        },
    );
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let ev2 = events.clone();
    let sink: EventSink = Arc::new(move |v: Value| ev2.lock().unwrap().push(v));
    let engine = prism_engine::Engine::with_home(cfg, home.path().to_path_buf());
    let bridge = prism_bridge::Bridge::new(engine, sink);

    // The UI's two steps: extract the PDF in Rust, then send text + image.
    let pdf = bridge
        .call(
            "extract_document",
            json!({ "path": fixture("report.pdf").to_string_lossy() }),
        )
        .await
        .expect("extract_document");
    assert_eq!(pdf["kind"], "pdf");
    let text = format!(
        "<attachment name=\"report.pdf\" type=\"pdf\" pages=\"{}\">\n{}\n</attachment>\n\nSummarise the report.",
        pdf["pages"],
        pdf["text"].as_str().unwrap()
    );
    let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nfake-image-bytes");

    let workdir = tempfile::tempdir().unwrap();
    let t = bridge
        .call(
            "create_thread",
            json!({ "cwd": workdir.path(), "provider": "fake", "model": "vision-test" }),
        )
        .await
        .expect("create_thread");
    let tid = t["thread_id"].as_str().unwrap().to_string();
    bridge
        .call(
            "submit",
            json!({ "thread_id": tid, "op": { "type": "user_message", "text": text, "images": [{ "mime": "image/png", "data": png }] } }),
        )
        .await
        .expect("submit");

    let done = async {
        loop {
            let finished = events.lock().unwrap().iter().any(|e| {
                e["event"]["type"] == "turn_complete" || e["type"] == "turn_complete"
            });
            if finished {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), done)
        .await
        .unwrap_or_else(|_| panic!("no turn_complete; events: {:?}", events.lock().unwrap()));

    let req = srv
        .requests()
        .into_iter()
        .find(|r| r.path.ends_with("/chat/completions"))
        .expect("the model was called");
    assert_eq!(req.header("authorization"), Some("Bearer test-key"));
    let body = req.json();
    let user = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|m| m["role"] == "user")
        .expect("a user message")
        .clone();
    let parts = user["content"].as_array().expect("multi-part content");
    let image = parts
        .iter()
        .find(|p| p["type"] == "image_url")
        .expect("an image_url part");
    assert_eq!(
        image["image_url"]["url"],
        format!("data:image/png;base64,{png}")
    );
    let sent: String = parts
        .iter()
        .filter(|p| p["type"] == "text")
        .map(|p| p["text"].as_str().unwrap_or(""))
        .collect();
    assert!(sent.contains("<attachment name=\"report.pdf\" type=\"pdf\" pages=\"2\">"));
    assert!(sent.contains("Quarterly report"), "PDF text missing: {sent}");
    assert!(sent.contains("季度報告"), "CJK PDF text missing");
    assert!(sent.contains("Summarise the report."));

    // The saved thread keeps the image as an image part (for the bubble on reload).
    let rec = bridge
        .call("get_thread", json!({ "thread_id": tid }))
        .await
        .expect("get_thread");
    let msgs = rec["messages"].as_array().or_else(|| rec["record"]["messages"].as_array()).expect("messages");
    let first_user = msgs.iter().find(|m| m["role"] == "user").unwrap();
    assert!(first_user["parts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["type"] == "image" && p["mime"] == "image/png"));
}

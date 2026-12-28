//! Conversation titles through the real bridge and engine: named by the model
//! after the first answer, by the person, or not at all.
#![cfg(feature = "engine")]

#[path = "../../engine/tests/fake_http/mod.rs"]
mod fake_http;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use fake_http::{serve, sse_text, Resp, Server};
use prism_bridge::{Bridge, EventSink, Handler};
use prism_config::{Config, ProviderConfig, ProviderKind};
use serde_json::{json, Value};

struct App {
    bridge: Bridge,
    events: Arc<Mutex<Vec<Value>>>,
    srv: Server,
    _home: tempfile::TempDir,
    work: tempfile::TempDir,
}

/// `title`: what the model answers when it is asked for one, by the request's text.
async fn app(auto: bool, title: fn(&str) -> &'static str) -> App {
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("PRISM_OFFLINE_CATALOG", "1");
    std::env::set_var("PRISM_NO_KEYRING", "1");
    let srv = serve(move |r| {
        if r.path.ends_with("/chat/completions") {
            if is_title(&r.body) { Resp::Sse(sse_text(title(&r.body))) } else { Resp::Sse(sse_text("Done: the discount no longer touches shipping.")) }
        } else if r.path.ends_with("/models") {
            Resp::json(json!({"data": [{"id": "m"}]}))
        } else {
            Resp::not_found()
        }
    })
    .await;
    let mut cfg = Config { auto_title: auto, ..Default::default() };
    cfg.providers.insert(
        "fake".into(),
        ProviderConfig { kind: ProviderKind::OpenaiCompat, base_url: format!("{}/v1", srv.base), enabled_models: vec!["m".into()], ..Default::default() },
    );
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let ev = events.clone();
    let sink: EventSink = Arc::new(move |v: Value| ev.lock().unwrap().push(v));
    let bridge = Bridge::new(prism_engine::Engine::with_home(cfg, home.path().to_path_buf()), sink);
    App { bridge, events, srv, _home: home, work: tempfile::tempdir().unwrap() }
}

fn is_title(body: &str) -> bool {
    body.contains("You name conversations")
}

impl App {
    async fn start(&self) -> String {
        let t = self.bridge.call("create_thread", json!({ "cwd": self.work.path(), "provider": "fake", "model": "m" })).await.unwrap();
        t["thread_id"].as_str().unwrap().to_string()
    }
    async fn say(&self, id: &str, text: &str) {
        let before = self.count("turn_complete");
        self.bridge.call("submit", json!({ "thread_id": id, "op": { "type": "user_message", "text": text } })).await.unwrap();
        self.until(|| self.count("turn_complete") > before).await;
    }
    fn count(&self, kind: &str) -> usize {
        self.events.lock().unwrap().iter().filter(|e| e["event"]["type"] == kind).count()
    }
    fn titles(&self) -> Vec<String> {
        self.events.lock().unwrap().iter().filter(|e| e["event"]["type"] == "title_changed").map(|e| e["event"]["title"].as_str().unwrap().to_string()).collect()
    }
    fn title_requests(&self) -> usize {
        self.srv.requests().iter().filter(|r| is_title(&r.body)).count()
    }
    async fn until(&self, f: impl Fn() -> bool) {
        let ok = tokio::time::timeout(Duration::from_secs(20), async {
            while !f() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        ok.await.unwrap_or_else(|_| panic!("too long; events: {:?}", self.events.lock().unwrap()));
    }
    async fn record(&self, id: &str) -> Value {
        self.bridge.call("get_thread", json!({ "thread_id": id })).await.unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_model_names_a_conversation_once() {
    let a = app(true, |_| "「修正折扣計算」").await;
    let id = a.start().await;
    a.say(&id, "SAVE20 會連運費一起打折，幫我修正").await;
    a.until(|| a.titles().len() == 2).await;
    assert_eq!(a.titles(), ["SAVE20 會連運費一起打折，幫我修正", "修正折扣計算"]);
    a.until(|| a.srv.requests().len() >= 2).await;
    let asked = a.srv.requests().into_iter().find(|r| is_title(&r.body)).unwrap();
    assert!(asked.body.contains("SAVE20") && asked.body.contains("no longer touches shipping"), "{}", asked.body);
    assert!(asked.json().get("tools").is_none_or(|t| t.as_array().is_some_and(Vec::is_empty)), "no tools");
    a.say(&id, "謝謝").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(a.title_requests(), 1, "named once");
    let rec = a.record(&id).await;
    assert_eq!((rec["title"].as_str(), rec["title_by"].as_str()), (Some("修正折扣計算"), Some("model")));
    // Two answers and the title: 3 in and 1 out each.
    assert_eq!(rec["total_usage"]["input_tokens"], 9, "{}", rec["total_usage"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_greeting_waits_for_a_topic() {
    let a = app(true, |body| if body.contains("discount bug") { "Fix the discount bug" } else { "NONE" }).await;
    let id = a.start().await;
    a.say(&id, "hello").await;
    a.until(|| a.title_requests() == 1).await;
    a.say(&id, "there is a discount bug").await;
    a.until(|| a.titles().len() == 2).await;
    assert_eq!(a.titles(), ["hello", "Fix the discount bug"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_given_by_the_person_stays() {
    let a = app(true, |_| "The model's title").await;
    let id = a.start().await;
    a.say(&id, "one").await;
    a.until(|| a.titles().len() == 2).await;
    a.bridge.call("rename_thread", json!({ "thread_id": id, "title": "  My \n name " })).await.unwrap();
    a.until(|| a.titles().len() == 3).await;
    a.say(&id, "two").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(a.titles().last().unwrap(), "My name");
    assert_eq!(a.title_requests(), 1);
    assert!(a.bridge.call("rename_thread", json!({ "thread_id": id, "title": "  " })).await.is_err());
    // A conversation that isn't running: on disk, its last activity as it was.
    let before = a.record(&id).await;
    assert_eq!(before["title_by"], "user");
    a.bridge.call("submit", json!({ "thread_id": id, "op": { "type": "shutdown" } })).await.unwrap();
    a.until(|| a.count("shutdown_complete") == 1).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let before = a.record(&id).await;
    a.bridge.call("rename_thread", json!({ "thread_id": id, "title": "Later" })).await.unwrap();
    let after = a.record(&id).await;
    assert_eq!((after["title"].as_str(), &after["updated_at"]), (Some("Later"), &before["updated_at"]));
    assert_eq!(a.titles().last().unwrap(), "Later");

    // A link to a note is its name in a title.
    a.bridge.call("rename_thread", json!({ "thread_id": id, "title": "About [[Shop/Menu]]" })).await.unwrap();
    assert_eq!(a.titles().last().unwrap(), "About Menu");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn off_means_no_request() {
    let a = app(false, |_| "Never").await;
    let id = a.start().await;
    a.say(&id, "one").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!((a.title_requests(), a.titles()), (0, vec!["one".to_string()]));
}

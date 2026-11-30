//! Mock bridge: simulates an engine with scripted events so the UI can be
//! developed and screenshotted without a model or API key
//! (`prism-devserver --mock`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use prism_config::{Config, ProviderConfig, ProviderKind};
use prism_protocol::{
    AgentMode, ApprovalDecision, ApprovalKind, ApprovalPolicy, CheckpointInfo, Event, Message, ModelInfo,
    Op, Part, PlanItem, PlanStatus, Role, ThreadRecord, ThreadSummary, TurnEndReason, Usage,
};
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::{config_for_ui, event_payload, merge_config_from_ui, EventSink, Handler};

const CONTEXT_WINDOW: u64 = 262_144;

struct MockThread {
    record: ThreadRecord,
    running: bool,
    cancel: Option<watch::Sender<bool>>,
    approvals: HashMap<String, oneshot::Sender<ApprovalDecision>>,
    turn: u32,
    interjections: Vec<String>,
}

#[derive(Clone)]
pub struct MockBridge {
    inner: Arc<Inner>,
}

struct Inner {
    config: Mutex<Config>,
    threads: Mutex<HashMap<String, MockThread>>,
    sink: EventSink,
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn sample_config() -> Config {
    let mut c = Config::default();
    c.default_provider = Some("qwen".into());
    c.default_model = Some("qwen4-max".into());
    c.language = Some("zh-TW".into());
    c.providers.insert(
        "qwen".into(),
        ProviderConfig {
            kind: ProviderKind::OpenaiCompat,
            name: Some("Qwen (DashScope)".into()),
            base_url: "https://dashscope.example/compatible-mode/v1".into(),
            api_key: Some("mock-key".into()),
            models: vec!["qwen4-max".into(), "qwen3.8-max".into(), "qwen3.8-flash".into()],
            ..Default::default()
        },
    );
    c.providers.insert(
        "anthropic".into(),
        ProviderConfig {
            kind: ProviderKind::Anthropic,
            name: Some("Anthropic".into()),
            base_url: "https://api.anthropic.com".into(),
            ..Default::default()
        },
    );
    c.providers.insert(
        "ollama".into(),
        ProviderConfig {
            kind: ProviderKind::OpenaiCompat,
            name: Some("Ollama (local)".into()),
            base_url: "http://127.0.0.1:11434/v1".into(),
            ..Default::default()
        },
    );
    c
}

/// Mock reasoning controls (the mock bridge doesn't link the engine).
fn mock_reasoning(id: &str, reasoning: bool) -> Option<prism_protocol::ReasoningCaps> {
    use prism_protocol::Effort::*;
    if !reasoning {
        return Some(prism_protocol::ReasoningCaps::default());
    }
    let levels = if id.contains("claude") { vec![Low, Medium, High, XHigh, Max] } else { vec![Off, Low, Medium, High] };
    Some(prism_protocol::ReasoningCaps { levels, ..Default::default() })
}

fn catalog(provider_id: &str) -> Vec<ModelInfo> {
    let m = |id: &str, name: &str, ctx: u64, reasoning: bool, inp: f64, out: f64| ModelInfo {
        id: id.into(),
        name: Some(name.into()),
        provider_id: Some(provider_id.into()),
        context_window: Some(ctx),
        max_output_tokens: Some(32_768),
        supports_tools: Some(true),
        supports_reasoning: Some(reasoning),
        supports_images: Some(false),
        reasoning: mock_reasoning(id, reasoning),
        outputs_image: None,
        input_price_per_mtok: Some(inp),
        output_price_per_mtok: Some(out),
    };
    match provider_id {
        "anthropic" => vec![
            m("claude-opus-5", "Claude Opus 5", 1_000_000, true, 5.0, 25.0),
            m("claude-sonnet-5", "Claude Sonnet 5", 1_000_000, true, 3.0, 15.0),
            m("claude-haiku-5", "Claude Haiku 5", 200_000, false, 1.0, 5.0),
        ],
        "ollama" => vec![
            m("llama4:scout", "Llama 4 Scout", 131_072, false, 0.0, 0.0),
            m("qwen3:32b", "Qwen3 32B", 131_072, true, 0.0, 0.0),
            m("gpt-oss:20b", "gpt-oss 20B", 131_072, true, 0.0, 0.0),
        ],
        _ => vec![
            m("qwen4-max", "Qwen4 Max", CONTEXT_WINDOW, true, 1.2, 6.0),
            m("qwen3.8-max", "Qwen3.8 Max", CONTEXT_WINDOW, true, 1.0, 5.0),
            m("qwen3.8-flash", "Qwen3.8 Flash", 1_000_000, true, 0.05, 0.4),
            m("qwen3-coder-plus", "Qwen3 Coder Plus", 1_000_000, false, 1.0, 5.0),
            m("qwen-vl-max", "Qwen VL Max", 131_072, false, 0.8, 3.2),
            m("deepseek-v4", "DeepSeek V4", 131_072, true, 0.3, 1.2),
        ],
    }
}

const REASONING_CHAT: &str = "使用者想了解 Prism 的架構。我應該說明三層：介面、橋接、引擎，並強調引擎與介面分離、模型中立。簡短列出重點，再附上一個小例子。";

const ANSWER_CHAT: &str = "Prism 分成三層：\n\n1. **介面**（Tauri + Prism 外觀）只負責送出 `Op`、接收 `Event`。\n2. **橋接**（`crates/bridge`）把 Tauri IPC 或 WebSocket 轉成同一個 `call()`。\n3. **引擎**（`prism-engine`）負責多模型轉接、agent 迴圈、工具與權限。\n\n| 層 | 語言 | 職責 |\n| --- | --- | --- |\n| UI | JS / CSS | 主題、動畫、對話畫面 |\n| Bridge | Rust | 指令分派、事件轉送 |\n| Engine | Rust | Provider、Agent、Tools |\n\n```rust\nlet handle = engine.spawn_thread(opts).await?;\nhandle.ops.send(Submission { id, op: Op::UserMessage { text, images: vec![] } })?;\n```\n\n> 介面永遠不直接碰 API 或檔案。\n";

const REASONING_AGENT: &str = "任務：在專案中加入一個 `greet` 函式並寫測試。先讀 `src/lib.rs` 了解現有結構，再列出資料夾確認測試位置。修改檔案需要使用者確認，所以會送出 write_file 的確認請求。";

const DIFF: &str = "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,5 +1,13 @@\n //! Demo crate.\n \n-pub fn add(a: i32, b: i32) -> i32 {\n-    a + b\n+/// Adds two numbers.\n+pub fn add(a: i32, b: i32) -> i32 {\n+    a + b\n+}\n+\n+/// Greets someone by name.\n+pub fn greet(name: &str) -> String {\n+    format!(\"Hello, {name}!\")\n }\n";

impl MockBridge {
    pub fn new(sink: EventSink) -> Self {
        let config = match Config::load() {
            Ok(c) if !c.providers.is_empty() => c,
            _ => sample_config(),
        };
        Self { inner: Arc::new(Inner { config: Mutex::new(config), threads: Mutex::new(HashMap::new()), sink }) }
    }

    fn emit(&self, tid: &str, ev: Event) {
        (self.inner.sink)(event_payload(tid, &ev));
    }

    fn session_configured(&self, rec: &ThreadRecord) {
        self.emit(
            &rec.id,
            Event::SessionConfigured {
                thread_id: rec.id.clone(),
                provider: rec.provider.clone(),
                model: rec.model.clone(),
                cwd: rec.cwd.clone(),
                effort: rec.effort,
                mode: rec.mode,
                approval_policy: rec.approval_policy,
                context_window: Some(CONTEXT_WINDOW),
            },
        );
    }

    fn with_thread<R>(&self, tid: &str, f: impl FnOnce(&mut MockThread) -> R) -> Option<R> {
        self.inner.threads.lock().unwrap().get_mut(tid).map(f)
    }

    /// Sleep `ms`, returning false if the turn was cancelled.
    async fn pause(cancel: &mut watch::Receiver<bool>, ms: u64) -> bool {
        if *cancel.borrow() {
            return false;
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => !*cancel.borrow(),
            _ = cancel.changed() => false,
        }
    }

    async fn stream_text(&self, tid: &str, text: &str, reasoning: bool, cancel: &mut watch::Receiver<bool>) -> bool {
        let chars: Vec<char> = text.chars().collect();
        for chunk in chars.chunks(if reasoning { 6 } else { 4 }) {
            let delta: String = chunk.iter().collect();
            let ev = if reasoning { Event::ReasoningDelta { delta } } else { Event::TextDelta { delta } };
            self.emit(tid, ev);
            if !Self::pause(cancel, if reasoning { 28 } else { 22 }).await {
                return false;
            }
        }
        true
    }

    fn usage(&self, tid: &str, input: u64, output: u64) {
        let ev = self.with_thread(tid, |t| {
            let last = Usage { input_tokens: input, output_tokens: output, cached_input_tokens: input / 3, reasoning_tokens: output / 4 };
            t.record.total_usage.add(&last);
            t.record.context_tokens = input + output;
            let total = t.record.total_usage;
            let cost = (total.input_tokens as f64 * 1.2 + total.output_tokens as f64 * 6.0) / 1_000_000.0;
            Event::TokenUsage {
                last,
                total,
                context_tokens: t.record.context_tokens,
                context_window: Some(CONTEXT_WINDOW),
                cost_usd: Some(cost),
            }
        });
        if let Some(ev) = ev {
            self.emit(tid, ev);
        }
    }

    async fn approval(&self, tid: &str, call_id: &str, tool: &str, kind: ApprovalKind) -> Option<ApprovalDecision> {
        let policy = self.with_thread(tid, |t| t.record.approval_policy)?;
        if policy == ApprovalPolicy::FullAuto {
            return Some(ApprovalDecision::Approve);
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.with_thread(tid, |t| t.approvals.insert(request_id.clone(), tx));
        self.emit(tid, Event::ApprovalRequest { request_id, call_id: call_id.into(), tool: tool.into(), approval: kind });
        rx.await.ok()
    }

    async fn run_turn(self, tid: String, text: String, mut cancel: watch::Receiver<bool>) {
        let turn_id = uuid::Uuid::new_v4().to_string();
        let turn = self.with_thread(&tid, |t| {
            t.turn += 1;
            t.turn
        });
        self.emit(&tid, Event::TurnStarted { turn_id: turn_id.clone() });
        let lower = text.to_lowercase();
        let agent = ["agent", "file", "檔", "寫", "write", "test", "測試", "greet"].iter().any(|k| lower.contains(k));
        let reason = if agent {
            self.agent_script(&tid, turn.unwrap_or(1), &mut cancel).await
        } else {
            self.chat_script(&tid, &mut cancel).await
        };
        let reason = reason.unwrap_or(TurnEndReason::Interrupted);
        self.with_thread(&tid, |t| {
            t.running = false;
            t.cancel = None;
            t.approvals.clear();
            t.record.updated_at = now();
            if t.record.title == "新對話" {
                t.record.title = text.chars().take(24).collect();
            }
        });
        if let Some(title) = self.with_thread(&tid, |t| t.record.title.clone()) {
            self.emit(&tid, Event::TitleChanged { title });
        }
        self.emit(&tid, Event::TurnComplete { turn_id, reason });
    }

    async fn chat_script(&self, tid: &str, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 350).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_CHAT, true, cancel).await {
            return None;
        }
        if !self.stream_text(tid, ANSWER_CHAT, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: ANSWER_CHAT.into() });
        self.record_assistant(tid, vec![
            Part::Reasoning { text: REASONING_CHAT.into(), signature: None },
            Part::Text { text: ANSWER_CHAT.into() },
        ]);
        self.usage(tid, 18_420, 640);
        Some(TurnEndReason::Completed)
    }

    async fn agent_script(&self, tid: &str, turn: u32, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        let plan = |s: [PlanStatus; 3]| {
            vec![
                PlanItem { step: "讀取 src/lib.rs 了解結構".into(), status: s[0] },
                PlanItem { step: "新增 greet 函式".into(), status: s[1] },
                PlanItem { step: "執行 cargo test 驗證".into(), status: s[2] },
            ]
        };
        use PlanStatus::*;
        if !Self::pause(cancel, 300).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_AGENT, true, cancel).await {
            return None;
        }
        self.emit(tid, Event::PlanUpdate { items: plan([InProgress, Pending, Pending]) });
        self.stream_text(tid, "我先看一下目前的程式碼。", false, cancel).await;
        self.emit(tid, Event::AssistantMessageComplete { text: "我先看一下目前的程式碼。".into() });

        // read_file
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_read".into(),
            name: "read_file".into(),
            arguments: json!({ "path": "src/lib.rs" }),
            read_only: true,
        });
        if !Self::pause(cancel, 500).await {
            return None;
        }
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_read".into(),
            output: "1\t//! Demo crate.\n2\t\n3\tpub fn add(a: i32, b: i32) -> i32 {\n4\t    a + b\n5\t}\n".into(),
            is_error: false,
            truncated: false,
            duration_ms: 4,
        });
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_ls".into(),
            name: "list_dir".into(),
            arguments: json!({ "path": "." }),
            read_only: true,
        });
        if !Self::pause(cancel, 300).await {
            return None;
        }
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_ls".into(),
            output: "Cargo.toml\nsrc/\n  lib.rs\ntests/\n  smoke.rs\n".into(),
            is_error: false,
            truncated: false,
            duration_ms: 2,
        });
        self.usage(tid, 21_300, 410);
        self.emit(tid, Event::PlanUpdate { items: plan([Completed, InProgress, Pending]) });

        // write_file with approval
        let args = json!({ "path": "src/lib.rs", "content": "…" });
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_write".into(),
            name: "write_file".into(),
            arguments: args,
            read_only: false,
        });
        let decision = self
            .approval(tid, "call_write", "write_file", ApprovalKind::FileChange { path: "src/lib.rs".into(), diff: DIFF.into() })
            .await;
        if *cancel.borrow() {
            return None;
        }
        match decision {
            Some(ApprovalDecision::Deny) | None => {
                self.emit(tid, Event::ToolCallEnd {
                    call_id: "call_write".into(),
                    output: "User denied this action.".into(),
                    is_error: true,
                    truncated: false,
                    duration_ms: 0,
                });
                self.stream_text(tid, "好的，我不會修改檔案。需要我改用其他做法嗎？", false, cancel).await;
                self.usage(tid, 22_100, 120);
                return Some(TurnEndReason::Completed);
            }
            Some(_) => {}
        }
        let cp = CheckpointInfo { id: format!("cp-{turn}-1"), label: "before write_file src/lib.rs".into(), created_at: now(), turn };
        self.with_thread(tid, |t| t.record.checkpoints.push(cp.clone()));
        self.emit(tid, Event::CheckpointCreated { checkpoint: cp });
        if !Self::pause(cancel, 250).await {
            return None;
        }
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_write".into(),
            output: "Wrote 214 bytes to src/lib.rs".into(),
            is_error: false,
            truncated: false,
            duration_ms: 3,
        });
        self.emit(tid, Event::PlanUpdate { items: plan([Completed, Completed, InProgress]) });

        // shell with approval
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_sh".into(),
            name: "shell".into(),
            arguments: json!({ "command": "cargo test --quiet" }),
            read_only: false,
        });
        let decision = self
            .approval(tid, "call_sh", "shell", ApprovalKind::Command { command: "cargo test --quiet".into(), cwd: "~/demo".into() })
            .await;
        if *cancel.borrow() {
            return None;
        }
        let denied = matches!(decision, Some(ApprovalDecision::Deny) | None);
        if !Self::pause(cancel, 900).await {
            return None;
        }
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_sh".into(),
            output: if denied {
                "User denied this action.".into()
            } else {
                "running 2 tests\ntest tests::adds ... ok\ntest tests::greets ... ok\n\ntest result: ok. 2 passed; 0 failed".into()
            },
            is_error: denied,
            truncated: false,
            duration_ms: 1840,
        });
        self.emit(tid, Event::PlanUpdate { items: plan([Completed, Completed, Completed]) });
        let fin = "完成了！已在 `src/lib.rs` 加入 `greet` 函式，測試全部通過：\n\n- `add` 補上文件註解\n- 新增 `greet(name)` 回傳 `Hello, {name}!`\n\n如需復原，可以在右側**檢查點**時間軸一鍵還原。";
        if !self.stream_text(tid, fin, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: fin.into() });
        self.record_assistant(tid, vec![Part::Text { text: fin.into() }]);
        self.usage(tid, 24_800, 380);
        Some(TurnEndReason::Completed)
    }

    fn record_assistant(&self, tid: &str, parts: Vec<Part>) {
        self.with_thread(tid, |t| t.record.messages.push(Message { role: Role::Assistant, parts }));
    }

    fn submit(&self, tid: &str, op: Op) -> Result<(), String> {
        let mut threads = self.inner.threads.lock().unwrap();
        let t = threads.get_mut(tid).ok_or_else(|| "unknown thread".to_string())?;
        match op {
            Op::UserMessage { text, .. } => {
                t.record.messages.push(Message::user_text(text.clone()));
                if t.running {
                    t.interjections.push(text);
                    return Ok(());
                }
                let (tx, rx) = watch::channel(false);
                t.running = true;
                t.cancel = Some(tx);
                drop(threads);
                tokio::spawn(self.clone().run_turn(tid.to_string(), text, rx));
            }
            Op::EditUserMessage { from_end, text, .. } => {
                if t.running {
                    return Err("cannot edit a message while a turn is running".into());
                }
                let prompts: Vec<usize> =
                    t.record.messages.iter().enumerate().filter(|(_, m)| m.role == Role::User).map(|(i, _)| i).collect();
                let idx = prompts.len().checked_sub(from_end + 1).map(|k| prompts[k]).ok_or("message not found")?;
                t.record.messages.truncate(idx);
                t.record.messages.push(Message::user_text(text.clone()));
                let (tx, rx) = watch::channel(false);
                t.running = true;
                t.cancel = Some(tx);
                drop(threads);
                tokio::spawn(self.clone().run_turn(tid.to_string(), text, rx));
            }
            Op::Interrupt => {
                if let Some(c) = t.cancel.take() {
                    let _ = c.send(true);
                }
                t.approvals.clear();
            }
            Op::Approval { request_id, decision } => {
                if let Some(tx) = t.approvals.remove(&request_id) {
                    let _ = tx.send(decision);
                }
            }
            Op::SetModel { provider, model } => {
                t.record.provider = provider;
                t.record.model = model;
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::SetEffort { effort } => {
                t.record.effort = effort;
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::SetMode { mode } => {
                t.record.mode = mode;
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::SetApprovalPolicy { policy } => {
                t.record.approval_policy = policy;
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::Compact => {
                let before = t.record.context_tokens;
                t.record.context_tokens = before / 4;
                let after = t.record.context_tokens;
                drop(threads);
                self.emit(tid, Event::Compacted { tokens_before: before, tokens_after: after });
            }
            Op::RestoreCheckpoint { checkpoint_id } => {
                drop(threads);
                self.emit(tid, Event::CheckpointRestored { checkpoint_id });
            }
            Op::Shutdown => {
                drop(threads);
                self.emit(tid, Event::ShutdownComplete);
            }
        }
        Ok(())
    }
}

fn summary(r: &ThreadRecord) -> ThreadSummary {
    ThreadSummary {
        id: r.id.clone(),
        title: r.title.clone(),
        cwd: r.cwd.clone(),
        provider: r.provider.clone(),
        model: r.model.clone(),
        created_at: r.created_at.clone(),
        updated_at: r.updated_at.clone(),
        message_count: r.messages.len(),
    }
}

#[async_trait]
impl Handler for MockBridge {
    async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("missing '{k}'"));
        match cmd {
            "ping" => Ok(json!({ "mock": true })),
            "get_config" => Ok(config_for_ui(&self.inner.config.lock().unwrap())),
            "save_config" => {
                let mut cfg = self.inner.config.lock().unwrap();
                *cfg = merge_config_from_ui(&cfg, &args)?;
                Ok(Value::Null)
            }
            "set_api_key" => {
                let id = s("provider_id")?;
                let key = s("api_key")?;
                let mut cfg = self.inner.config.lock().unwrap();
                let p = cfg.providers.get_mut(&id).ok_or("unknown provider")?;
                p.api_key = (!key.is_empty()).then_some(key);
                Ok(Value::Null)
            }
            "list_models" => Ok(serde_json::to_value(catalog(&s("provider_id")?)).unwrap()),
            "model_info" => {
                let pid = s("provider_id")?;
                let model = s("model")?;
                Ok(serde_json::to_value(catalog(&pid).into_iter().find(|m| m.id == model)).unwrap())
            }
            "test_provider" => {
                tokio::time::sleep(Duration::from_millis(400)).await;
                let pid = s("provider_id")?;
                let n = catalog(&pid).len();
                Ok(json!({ "ok": pid != "anthropic", "latency_ms": 212, "model_count": n,
                    "error": if pid == "anthropic" { Some("401 Unauthorized: missing API key") } else { None } }))
            }
            "create_thread" => {
                let cfg = self.inner.config.lock().unwrap().clone();
                let id = uuid::Uuid::new_v4().to_string();
                let get = |k: &str| args.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
                let parse = |k: &str| args.get(k).cloned().filter(|v| !v.is_null());
                let rec = ThreadRecord {
                    id: id.clone(),
                    title: "新對話".into(),
                    cwd: get("cwd").unwrap_or_else(crate::default_cwd),
                    provider: get("provider").or(cfg.default_provider.clone()).unwrap_or_else(|| "qwen".into()),
                    model: get("model").or(cfg.default_model.clone()).unwrap_or_else(|| "qwen4-max".into()),
                    effort: parse("effort").and_then(|v| serde_json::from_value(v).ok()).unwrap_or(cfg.effort),
                    mode: parse("mode").and_then(|v| serde_json::from_value(v).ok()).unwrap_or(AgentMode::Build),
                    approval_policy: parse("approval_policy").and_then(|v| serde_json::from_value(v).ok()).unwrap_or(cfg.approval_policy),
                    created_at: now(),
                    updated_at: now(),
                    messages: vec![],
                    plan: vec![],
                    checkpoints: vec![],
                    total_usage: Usage::default(),
                    context_tokens: 0,
                };
                crate::store_last_cwd(&rec.cwd);
                self.inner.threads.lock().unwrap().insert(
                    id.clone(),
                    MockThread { record: rec.clone(), running: false, cancel: None, approvals: HashMap::new(), turn: 0, interjections: vec![] },
                );
                self.session_configured(&rec);
                Ok(json!({ "thread_id": id }))
            }
            "resume_thread" => {
                let id = s("thread_id")?;
                let rec = self.with_thread(&id, |t| t.record.clone()).ok_or("unknown thread")?;
                self.session_configured(&rec);
                Ok(json!({ "thread_id": id }))
            }
            "submit" => {
                let id = s("thread_id")?;
                let op: Op = serde_json::from_value(args.get("op").cloned().unwrap_or(Value::Null)).map_err(|e| format!("invalid op: {e}"))?;
                self.submit(&id, op)?;
                Ok(Value::Null)
            }
            "list_threads" => {
                let threads = self.inner.threads.lock().unwrap();
                let mut list: Vec<ThreadSummary> = threads.values().map(|t| summary(&t.record)).collect();
                list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                Ok(serde_json::to_value(list).unwrap())
            }
            "get_thread" => {
                let id = s("thread_id")?;
                let rec = self.with_thread(&id, |t| t.record.clone()).ok_or("unknown thread")?;
                Ok(serde_json::to_value(rec).unwrap())
            }
            "delete_thread" => {
                let id = s("thread_id")?;
                self.inner.threads.lock().unwrap().remove(&id);
                Ok(Value::Null)
            }
            "translate" => {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let text = s("text")?;
                Ok(Value::String(format!("（譯文）{text}")))
            }
            "default_cwd" => Ok(Value::String(crate::default_cwd())),
            other => crate::projects_call(other, &args).unwrap_or_else(|| Err(format!("unknown command '{other}'"))),
        }
    }
}

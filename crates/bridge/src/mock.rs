//! Mock bridge: simulates an engine with scripted events so the UI can be
//! developed and screenshotted without a model or API key
//! (`prism-devserver --mock`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use prism_config::{
    edit, endpoint, presets, Config, Location, ModelRef, ProviderConfig, ProviderKind,
};
use prism_protocol::{
    FileChange, FileChangeKind,
    AgentMode, ApprovalDecision, ApprovalKind, ApprovalPolicy, CheckpointInfo, ContextItem, ContextPart, ErrorCode, Event,
    Message, ModelInfo, ModelRequest, Op, Part, PlanItem, PlanStatus, ProviderErrorInfo, ReplyStats, Role,
    SubagentRecord, SubagentRef, ThreadRecord, ThreadSummary, TurnEndReason, Usage,
};
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::{
    config_event, config_for_ui, event_payload, info_err, merge_config_from_ui, resolve_url_call,
    EventSink, Handler,
};

#[path = "mock_group.rs"]
mod group;
#[path = "mock_persist.rs"]
mod persist;

const CONTEXT_WINDOW: u64 = 262_144;

/// What the engine tells the model when the user denies a call.
const DENIED_TEXT: &str = "The user denied this tool call. Do not retry it unchanged; adjust your approach or ask the user.";

#[path = "mock_ssh.rs"]
mod ssh_turn;

struct MockThread {
    record: ThreadRecord,
    /// Background processes started in this conversation (`background` script).
    jobs: Vec<prism_protocol::BackgroundJob>,
    running: bool,
    cancel: Option<watch::Sender<bool>>,
    approvals: HashMap<String, oneshot::Sender<ApprovalDecision>>,
    /// Open `ask` questions of a group run.
    questions: HashMap<String, oneshot::Sender<prism_protocol::AskReply>>,
    turn: u32,
    interjections: Vec<String>,
    /// Keep working: the scheduled wake (cancel it by sending), and where the script is.
    ptimer: Option<watch::Sender<bool>>,
    pstage: u32,
    /// The turn about to run answers the prompt again (`Op::Regenerate`), with this adjustment.
    regen: Option<Option<prism_protocol::Adjust>>,
    /// The reply being streamed: when it started and its first deltas (its stats).
    step: StepClock,
}

/// A mock reply's clock, like the engine's: from the "request" to the first
/// delta, the first text and the usage that ends it.
#[derive(Clone, Copy)]
struct StepClock {
    start: std::time::Instant,
    first_token: Option<u64>,
    first_text: Option<u64>,
}

impl StepClock {
    fn new() -> Self {
        Self { start: std::time::Instant::now(), first_token: None, first_text: None }
    }

    /// The reply's numbers now: `output` tokens decoded since the first token.
    fn stats(&self, input: u64, output: u64, tool_calls: u32, continuations: u32) -> ReplyStats {
        let total_ms = self.start.elapsed().as_millis() as u64;
        ReplyStats {
            first_token_ms: self.first_token,
            first_text_ms: self.first_text,
            total_ms,
            input_tokens: input,
            output_tokens: output,
            tokens_per_sec: ReplyStats::decode_rate(output, self.first_token, total_ms),
            tool_calls,
            continuations,
        }
    }
}

/// Numbers for a reply the mock doesn't time (group members): a plausible
/// first token and speed for `output` tokens.
fn fake_stats(input: u64, output: u64, tool_calls: u32) -> ReplyStats {
    let first = 600 + (input / 100).min(1_400);
    let total = first + output * 1000 / 85;
    ReplyStats {
        first_token_ms: Some(first),
        first_text_ms: Some(first + 120),
        total_ms: total,
        input_tokens: input,
        output_tokens: output,
        tokens_per_sec: ReplyStats::decode_rate(output, Some(first), total),
        tool_calls,
        continuations: 0,
    }
}

/// A reply the output limit cut off twice (mock: 「續寫」 / "cutoff"), in
/// the three parts the engine would merge.
const CUTOFF_PARTS: [&str; 3] = [
    "## 長篇說明：Prism 的代理迴圈\n\n每一輪對話，Prism 先把系統提示詞、工具清單和歷史訊息整理成一個中立的請求，交給對應的 provider 轉接器。轉接器把它翻成各家 API 的格式——OpenAI 相容、Anthropic、Gemini 或 Responses——再以串流方式送出。\n\n串流回來的內容分成幾種：可見文字、推理文字、工具呼叫的片段，以及用量。引擎一邊組裝訊息，一邊把文字即時送到介面；",
    "當模型因為輸出上限而停下，引擎會把已寫好的部分送回去，請它從中斷處接著寫，最後合併成同一則訊息。\n\n工具呼叫則不同：參數若被截斷就絕不執行，而是告訴模型把工作拆小，必要時給下一次請求更大的輸出預算。每一次續寫都算進成本、群組預算與「持續工作」的上限。\n\n",
    "最後，每則回覆都會記下首字時間、總時間、輸出 tokens 與解碼速度，存在訊息上，重新開啟對話時還看得到。\n",
];

#[derive(Clone)]
pub struct MockBridge {
    inner: Arc<Inner>,
}

struct Inner {
    config: Mutex<Config>,
    dictation: crate::dictation::Dictation,
    note_ai: crate::note_ai::NoteAi,
    /// Mock "Sign in with ChatGPT": (signed in, welcomed).
    chatgpt: Mutex<(bool, bool)>,
    generation: std::sync::atomic::AtomicU64,
    threads: Mutex<HashMap<String, MockThread>>,
    /// Space the fake checkpoint stores use: (bytes, stores, orphan bytes, orphan stores).
    checkpoints: Mutex<(u64, u64, u64, u64)>,
    /// Fake SSH hosts (Settings › SSH Hosts, chips, remote turns).
    hosts: crate::mock_hosts::MockHosts,
    sink: EventSink,
    /// Keep working: Pause all (the engine's STOP file).
    stopped: Mutex<bool>,
    /// Pinned conversations, newest pin first (in memory: the mock never writes `pins.json`).
    pins: Mutex<Vec<String>>,
}

/// Starting checkpoint usage: 343 MB in 6 stores, 4 of them (205 MB) orphans.
const MOCK_CHECKPOINTS: (u64, u64, u64, u64) = (359_661_568, 6, 214_958_080, 4);

fn checkpoint_usage_json(u: (u64, u64, u64, u64)) -> Value {
    json!({ "bytes": u.0, "stores": u.1, "orphan_bytes": u.2, "orphan_stores": u.3 })
}

fn fc(path: &str, kind: FileChangeKind, added: u32, removed: u32) -> FileChange {
    // A made-up diff with the right counts, for the diff view.
    let (a, b) = match kind {
        FileChangeKind::Created => ("/dev/null".to_string(), format!("b/{path}")),
        FileChangeKind::Deleted => (format!("a/{path}"), "/dev/null".to_string()),
        FileChangeKind::Modified => (format!("a/{path}"), format!("b/{path}")),
    };
    let ctx = if kind == FileChangeKind::Modified { 3 } else { 0 };
    let mut diff = format!("--- {a}\n+++ {b}\n@@ -1,{} +1,{} @@\n", removed + ctx, added + ctx);
    for i in 0..ctx.min(2) {
        diff.push_str(&format!(" // unchanged line {}\n", i + 1));
    }
    for i in 0..removed {
        diff.push_str(&format!("-old line {}\n", i + 1));
    }
    for i in 0..added {
        diff.push_str(&format!("+new line {}\n", i + 1));
    }
    if ctx > 0 {
        diff.push_str(" // unchanged line 3\n");
    }
    FileChange { path: path.into(), kind, added, removed, diff, host: None, backup: None, note: None }
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn sample_config() -> Config {
    let mut c = Config {
        default: Some(ModelRef {
            provider: "qwen".into(),
            model: "qwen4-max".into(),
        }),
        language: Some("zh-TW".into()),
        ..Default::default()
    };
    c.providers.insert(
        "qwen".into(),
        ProviderConfig {
            preset: Some("qwen".into()),
            variant: Some("intl".into()),
            kind: ProviderKind::OpenaiCompat,
            name: Some("Qwen".into()),
            base_url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1".into(),
            api_key: Some("mock-key".into()),
            enabled_models: vec![
                "qwen4-max".into(),
                "qwen3.8-max".into(),
                "qwen3.8-flash".into(),
            ],
            ..Default::default()
        },
    );
    c.providers.insert(
        "anthropic".into(),
        ProviderConfig {
            preset: Some("anthropic".into()),
            kind: ProviderKind::Anthropic,
            name: Some("Anthropic".into()),
            base_url: "https://api.anthropic.com".into(),
            ..Default::default()
        },
    );
    // Ollama on another computer in the LAN.
    c.providers.insert(
        "ollama".into(),
        ProviderConfig {
            preset: Some("ollama".into()),
            server: Some("ollama".into()),
            location: Some(Location::Lan),
            kind: ProviderKind::OpenaiCompat,
            name: Some("Ollama · 192.168.1.20".into()),
            base_url: "http://192.168.1.20:11434".into(),
            enabled_models: vec!["qwen3:32b".into(), "gpt-oss:20b".into()],
            ..Default::default()
        },
    );
    // Ollama Cloud (key from https://ollama.com/settings/keys).
    c.providers.insert(
        "ollama-2".into(),
        ProviderConfig {
            preset: Some("ollama".into()),
            server: Some("ollama".into()),
            location: Some(Location::Cloud),
            auth: Some(prism_config::AuthType::Bearer),
            kind: ProviderKind::OpenaiCompat,
            name: Some("Ollama Cloud".into()),
            base_url: "https://ollama.com".into(),
            api_key: Some("mock-key".into()),
            enabled_models: vec!["gpt-oss:120b".into()],
            ..Default::default()
        },
    );
    // LM Studio on this computer, not running.
    c.providers.insert(
        "lmstudio".into(),
        ProviderConfig {
            preset: Some("lmstudio".into()),
            server: Some("lmstudio".into()),
            location: Some(Location::Local),
            kind: ProviderKind::OpenaiCompat,
            name: Some("LM Studio · 127.0.0.1".into()),
            base_url: "http://127.0.0.1:1234".into(),
            ..Default::default()
        },
    );
    c.ssh_hosts = crate::mock_hosts::sample_hosts();
    c
}

/// Mock reasoning controls (the mock bridge doesn't link the engine).
fn mock_reasoning(id: &str, reasoning: bool) -> Option<prism_protocol::ReasoningCaps> {
    use prism_protocol::Effort::*;
    if !reasoning {
        return Some(prism_protocol::ReasoningCaps::default());
    }
    let levels = if id.contains("claude") {
        vec![Low, Medium, High, XHigh, Max]
    } else if id.starts_with("gpt-oss") {
        vec![Low, Medium, High]
    } else {
        vec![Off, Low, Medium, High]
    };
    Some(prism_protocol::ReasoningCaps {
        levels,
        ..Default::default()
    })
}

/// Which fake model list a provider gets.
fn flavour(cfg: &Config, provider_id: &str) -> &'static str {
    let Some(p) = cfg.providers.get(provider_id) else {
        return "unknown";
    };
    if p.auth == Some(prism_config::AuthType::Chatgpt) {
        return "chatgpt";
    }
    match (p.server.as_deref(), p.location) {
        (Some("ollama"), Some(Location::Cloud)) => "ollama-cloud",
        (Some("ollama"), _) => "ollama",
        (Some("lmstudio"), _) => "unreachable",
        (Some(_), _) => "self-hosted",
        _ if p.kind == ProviderKind::Anthropic => "anthropic",
        _ if p.base_url.contains("openrouter.ai") => "openrouter",
        _ => "cloud",
    }
}

fn catalog(flavour: &str, provider_id: &str) -> Vec<ModelInfo> {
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
        input_price_per_mtok: Some(inp),
        output_price_per_mtok: Some(out),
        context_source: Some("catalog".into()),
        ..Default::default()
    };
    // Self-hosted: context from the server, not the catalog.
    let local =
        |id: &str, name: &str, ctx: u64, max: u64, source: &str, loaded: bool, reasoning: bool| {
            ModelInfo {
                context_max: Some(max),
                context_source: Some(source.into()),
                loaded: Some(loaded),
                verified: Some(true),
                max_output_tokens: None,
                ..m(id, name, ctx, reasoning, 0.0, 0.0)
            }
        };
    // Included in the ChatGPT plan: no API prices.
    let plan = |id: &str, name: &str, ctx: u64| ModelInfo {
        input_price_per_mtok: None,
        output_price_per_mtok: None,
        supports_images: Some(true),
        ..m(id, name, ctx, true, 0.0, 0.0)
    };
    match flavour {
        "chatgpt" => vec![
            plan("gpt-6.2-sol", "GPT-6.2 Sol", 400_000),
            plan("gpt-6.2-sol-mini", "GPT-6.2 Sol mini", 400_000),
            plan("gpt-6.1-codex", "GPT-6.1 Codex", 272_000),
        ],
        "anthropic" => vec![
            ModelInfo {
                supports_images: Some(true),
                ..m("claude-opus-5", "Claude Opus 5", 1_000_000, true, 5.0, 25.0)
            },
            ModelInfo {
                supports_images: Some(true),
                ..m(
                    "claude-sonnet-5",
                    "Claude Sonnet 5",
                    1_000_000,
                    true,
                    3.0,
                    15.0,
                )
            },
            m("claude-haiku-5", "Claude Haiku 5", 200_000, false, 1.0, 5.0),
        ],
        "ollama" => vec![
            local(
                "qwen3:32b",
                "qwen3:32b",
                32_768,
                40_960,
                "loaded",
                true,
                true,
            ),
            local(
                "gpt-oss:20b",
                "gpt-oss:20b",
                4_096,
                131_072,
                "server_default",
                false,
                true,
            ),
            local(
                "llama4:scout",
                "llama4:scout",
                8_192,
                10_485_760,
                "configured",
                false,
                false,
            ),
            ModelInfo {
                supports_tools: Some(false),
                ..local(
                    "nomic-embed-text",
                    "nomic-embed-text",
                    2_048,
                    2_048,
                    "configured",
                    false,
                    false,
                )
            },
        ],
        "ollama-cloud" => vec![
            ModelInfo {
                input_price_per_mtok: None,
                output_price_per_mtok: None,
                context_source: Some("server".into()),
                ..m("gpt-oss:120b", "gpt-oss:120b", 131_072, true, 0.0, 0.0)
            },
            ModelInfo {
                input_price_per_mtok: None,
                output_price_per_mtok: None,
                context_source: Some("server".into()),
                ..m(
                    "deepseek-v3.1:671b",
                    "deepseek-v3.1:671b",
                    163_840,
                    true,
                    0.0,
                    0.0,
                )
            },
            ModelInfo {
                input_price_per_mtok: None,
                output_price_per_mtok: None,
                context_source: Some("server".into()),
                ..m(
                    "qwen3-coder:480b",
                    "qwen3-coder:480b",
                    262_144,
                    false,
                    0.0,
                    0.0,
                )
            },
        ],
        // An aggregator: `vendor/model` ids with long names (the settings
        // table groups them by vendor).
        "openrouter" => [
            ("deepseek/deepseek-v4.1-flash", "DeepSeek: DeepSeek V4.1 Flash"),
            ("deepseek/deepseek-v4.1-pro", "DeepSeek: DeepSeek V4.1 Pro"),
            ("z-ai/glm-5.3-flash", "Z.ai: GLM 5.3 Flash"),
            ("z-ai/glm-5.3", "Z.ai: GLM 5.3"),
            ("amazon/ergo-1.0-ultra", "Amazon: Ergo 1.0 Ultra"),
            ("qwen/qwen4-max-thinking-2026-11", "Qwen: Qwen4 Max Thinking (2026-11)"),
        ]
        .into_iter()
        .map(|(id, name)| m(id, name, 262_144, true, 0.3, 1.2))
        .collect(),
        "self-hosted" => vec![local(
            "local-model",
            "local-model",
            8_192,
            32_768,
            "server",
            true,
            false,
        )],
        _ => vec![
            m("qwen4-max", "Qwen4 Max", CONTEXT_WINDOW, true, 1.2, 6.0),
            m("qwen3.8-max", "Qwen3.8 Max", CONTEXT_WINDOW, true, 1.0, 5.0),
            m("qwen3.8-flash", "Qwen3.8 Flash", 1_000_000, true, 0.05, 0.4),
            m(
                "qwen3-coder-plus",
                "Qwen3 Coder Plus",
                1_000_000,
                false,
                1.0,
                5.0,
            ),
            // Vision: VL Max sees images, DeepSeek's support is unknown (no catalog flag).
            ModelInfo {
                supports_images: Some(true),
                ..m("qwen-vl-max", "Qwen VL Max", 131_072, false, 0.8, 3.2)
            },
            ModelInfo {
                supports_images: None,
                ..m("deepseek-v4", "DeepSeek V4", 131_072, true, 0.3, 1.2)
            },
        ],
    }
}

fn refused(cfg: &Config, provider_id: &str) -> ProviderErrorInfo {
    let p = cfg.providers.get(provider_id);
    let mut e = ProviderErrorInfo::new(ErrorCode::ConnectionRefused)
        .with_detail("network error: error sending request for url (http://127.0.0.1:1234/v1/models): connection refused (os error 61)")
        .with_provider(provider_id);
    e.server = p.and_then(|p| p.server.clone());
    e.location = p.and_then(|p| p.location).map(|l| l.as_str().to_string());
    e
}

/// Fake `check_endpoint`: LM Studio is never running; `10.0.0.9` answers like
/// LM Studio whatever was chosen (server mismatch); Ollama Cloud without a key
/// answers 401; everything else is an Ollama-like server.
fn mock_check(args: &Value) -> Result<Value, String> {
    let server = args
        .get("server")
        .and_then(Value::as_str)
        .unwrap_or("ollama");
    let location: Location = args
        .get("location")
        .and_then(|l| serde_json::from_value(l.clone()).ok())
        .unwrap_or(Location::Local);
    let host = args.get("host").and_then(Value::as_str).unwrap_or("");
    let has_key = args
        .get("api_key")
        .and_then(Value::as_str)
        .is_some_and(|k| !k.is_empty())
        || args.get("provider_id").and_then(Value::as_str).is_some();
    let base_url = endpoint::self_hosted_base(server, location, host).map_err(crate::info_err)?;
    let es = endpoint::EndpointSpec {
        kind: ProviderKind::OpenaiCompat,
        server: Some(server),
        location: Some(location),
        api_path: None,
    };
    let resolved = endpoint::resolve(&base_url, es).map_err(crate::info_err)?;
    let mut out = json!({
        "base_url": resolved.base_url, "url": resolved.chat_url, "models_url": resolved.models_url,
        "reachable": false, "server_guess": null, "server_mismatch": false, "needs_key": false,
        "model_count": null, "models": [], "latency_ms": null, "warnings": resolved.warnings, "error": null,
    });
    if server == "lmstudio" {
        out["error"] = serde_json::to_value(
            ProviderErrorInfo::new(ErrorCode::ConnectionRefused)
                .with_detail("connection refused (os error 61)"),
        )
        .unwrap();
        return Ok(out);
    }
    out["reachable"] = json!(true);
    out["latency_ms"] = json!(if location == Location::Cloud { 180 } else { 9 });
    if location == Location::Cloud && !has_key {
        out["needs_key"] = json!(true);
        out["error"] =
            serde_json::to_value(ProviderErrorInfo::new(ErrorCode::NeedsKey).with_status(401))
                .unwrap();
        return Ok(out);
    }
    let (guess, models): (&str, Vec<String>) = if host.contains("10.0.0.9") {
        (
            "lmstudio",
            vec!["qwen/qwen3-30b-a3b".into(), "openai/gpt-oss-20b".into()],
        )
    } else if location == Location::Cloud {
        (
            "ollama",
            catalog("ollama-cloud", "x")
                .into_iter()
                .map(|m| m.id)
                .collect(),
        )
    } else {
        (
            "ollama",
            catalog("ollama", "x").into_iter().map(|m| m.id).collect(),
        )
    };
    out["server_guess"] = json!(guess);
    out["model_count"] = json!(models.len());
    out["models"] = json!(models);
    if guess != server {
        out["server_mismatch"] = json!(true);
        out["warnings"].as_array_mut().unwrap().push(json!({
            "code": "server_mismatch",
            "message": format!("This looks like {guess}, not {server}."),
            "field": "host",
        }));
    }
    Ok(out)
}

const REASONING_CHAT: &str = "使用者想了解 Prism 的架構。我應該說明三層：介面、橋接、引擎，並強調引擎與介面分離、模型中立。簡短列出重點，再附上一個小例子。";

/// Math for the KaTeX rendering (v0.2.8): inline, display, \( \) and \[ \],
/// a currency line that must stay text, and TeX inside code that must too.
const ANSWER_MATH: &str = r#"二次方程式 $ax^2 + bx + c = 0$ 的解是

$$
x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}
$$

判別式 \(\Delta = b^2 - 4ac\) 決定根的個數；高斯積分則是 \[ \int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi} \]

| 名稱 | 公式 |
| --- | --- |
| 歐拉恆等式 | $e^{i\pi} + 1 = 0$ |
| 和 | $\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$ |

價格從 $5 漲到 $10 不是公式；寫錯的 $\frac{1}{$ 會原樣顯示。程式碼裡的 `$x$` 也不會變：

```python
price = "$5"  # $x$ stays code
```
"#;

/// Tables (prompt "表格" / "table"): a benchmark with numeric columns and bold
/// cells, then one whose cells hold a pipe, a comma, quotes, a line break,
/// code and a link (the table copy formats must escape each of them).
const ANSWER_TABLE: &str = r#"兩個推論引擎在同一張卡上的速度（tokens/s，越高越好）：

| 提示 token | vLLM 解碼 | CrocInfer 解碼 | vLLM prefill | CrocInfer prefill |
| --- | --- | --- | --- | --- |
| 128 | 41.2 | **47.9** | 1,820 | **2,310** |
| 512 | 40.8 | **47.1** | 3,540 | **4,120** |
| 1,024 | 39.6 | **46.0** | 4,980 | **5,760** |
| 4,096 | 35.1 | **42.3** | 6,210 | **7,050** |
| 16,384 | 27.4 | **33.8** | 6,640 | **7,480** |

特殊字元：

| 項目 | 說明 | 數量 |
| --- | --- | ---: |
| 管線 | a \| b | 3 |
| 逗號, 引號 | 他說 "好" | 12.5% |
| 換行 | 第一行<br>第二行 | — |
| `code` | **粗體** 與 [連結](https://example.com) | 1,024 |

CrocInfer 在每個長度都比較快。
"#;

const ANSWER_CHAT: &str = "Prism 分成三層：\n\n1. **介面**（Tauri + Prism 外觀）只負責送出 `Op`、接收 `Event`。\n2. **橋接**（`crates/bridge`）把 Tauri IPC 或 WebSocket 轉成同一個 `call()`。\n3. **引擎**（`prism-engine`）負責多模型轉接、agent 迴圈、工具與權限。\n\n| 層 | 語言 | 職責 |\n| --- | --- | --- |\n| UI | JS / CSS | 主題、動畫、對話畫面 |\n| Bridge | Rust | 指令分派、事件轉送 |\n| Engine | Rust | Provider、Agent、Tools |\n\n```rust\nlet handle = engine.spawn_thread(opts).await?;\nhandle.ops.send(Submission { id, op: Op::UserMessage { text, images: vec![] } })?;\n```\n\n> 介面永遠不直接碰 API 或檔案。\n";

const REASONING_SERVER: &str = "使用者要改前端。開發伺服器要一直跑著才能看結果，所以用背景執行開起來（shell background: true），拿到 id 之後用 shell_output 讀日誌，確認 API 有沒有錯。";
const REASONING_SUB: &str = "使用者要我同時處理三件事：找設定檔的讀取流程、檢查測試涵蓋範圍、新增 greet 函式。三件事彼此獨立，可以各派一個子任務並行：前兩個只需要讀，用 explorer；第三個要改檔，用 general，並限定只改 src/lib.rs。";
/// A reply in Simplified Chinese (prompt contains 简体 / 簡體 / simplified): prose to show in
/// Taiwan Traditional, and code, an inline path, a bare path, a URL and a command line that must stay as written.
const ANSWER_SIMPLIFIED: &str = "这个问题的关键在于数据库的连接配置。请按下面的步骤检查：\n\n1. 打开 `config/数据库.toml`，确认 `host` 的设置是否正确。\n2. 查看日志文件 /var/log/应用程序/错误.log 里的信息。\n3. 运行下面的命令检查网络：\n\n```bash\n# 检查网络连接\ncurl -I https://example.com/接口/状态\n```\n\n参考文档：https://docs.example.com/中文/配置说明\n\n$ cargo run --bin 服务器\n\n如果还有问题，请把错误信息发给我，我帮你看看软件的默认设置。\n";
const REASONING_SIMPLIFIED: &str = "用户问的是数据库连接的问题。我应该先列出检查步骤，再给出命令示例，最后提醒查看日志文件。";
/// A reply in Japanese (prompt contains 日本語 / japanese): kana and kanji, never converted.
const ANSWER_JAPANESE: &str = "このソフトウェアの設定を確認してください。データベースの接続情報は `config.toml` にあります。問題が続く場合は、ログを送ってください。";

/// What an answer made again says (`Op::Regenerate`), by adjustment.
fn regen_text(adjust: Option<prism_protocol::Adjust>, simplified: bool) -> &'static str {
    use prism_protocol::Adjust::*;
    match adjust {
        Some(Concise) => "Prism 三層：介面、橋接、引擎。介面只送 `Op`、收 `Event`，不碰 API。",
        Some(Detailed) => "Prism 分成三層，每一層只負責一件事：\n\n1. **介面**（Tauri + Prism 外觀）：畫出對話、送出 `Op`、接收 `Event`，不直接呼叫任何 API，也不讀寫檔案。\n2. **橋接**（`crates/bridge`）：把 Tauri IPC 或開發用的 WebSocket 轉成同一個 `call()`，再把引擎的事件轉送回介面。\n3. **引擎**（`prism-engine`）：多模型轉接、agent 迴圈、工具與權限、檢查點與對話紀錄。\n\n這樣分開的好處是：換介面不必動引擎，換模型也不必動介面；測試時可以用模擬的橋接（`--mock`）跑整個介面。",
        Some(Formal) => "謹此說明：Prism 之架構分為三層，即使用者介面、橋接層與引擎。介面僅負責傳送操作與接收事件，不直接存取外部服務。",
        Some(Casual) => "簡單講啦，Prism 就三層：介面、橋接、引擎。介面只管畫畫面跟丟指令，真正做事的是引擎。",
        Some(Rephrase) => "換個方式說：引擎在最底層做所有事（模型、工具、權限），橋接在中間傳話，介面在最上層只負責給你看和讓你下指令。",
        Some(English) => "Prism has three layers: the **UI** (Tauri) only sends `Op`s and receives `Event`s; the **bridge** turns Tauri IPC or the dev WebSocket into one `call()`; the **engine** runs the models, the agent loop, tools and permissions.",
        Some(TraditionalChinese) => "Prism 分成三層：介面、橋接、引擎。介面只負責送出 `Op` 與接收 `Event`，所有模型與工具都在引擎裡。",
        _ if simplified => "换个角度说：数据库连接失败，多半是配置文件里的地址写错了，或者网络被防火墙挡住了。",
        _ => "（另一個版本）Prism 的介面和引擎是分開的：介面送出 `Op`、接收 `Event`，橋接把它們轉送給引擎，引擎負責模型、工具與權限。",
    }
}

const REASONING_AGENT: &str = "任務：在專案中加入一個 `greet` 函式並寫測試。先讀 `src/lib.rs` 了解現有結構，再列出資料夾確認測試位置。修改檔案需要使用者確認，所以會送出 write_file 的確認請求。";

const DIFF: &str = "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,5 +1,13 @@\n //! Demo crate.\n \n-pub fn add(a: i32, b: i32) -> i32 {\n-    a + b\n+/// Adds two numbers.\n+pub fn add(a: i32, b: i32) -> i32 {\n+    a + b\n+}\n+\n+/// Greets someone by name.\n+pub fn greet(name: &str) -> String {\n+    format!(\"Hello, {name}!\")\n }\n";

const LONG_THINKING: &[&str] = &[
    "使用者要我整理這個專案的附件流程，並確認標題產生的方式。先想清楚要看哪些檔案。",
    "標題是在 `turn.rs` 第一次收到使用者訊息時產生的，呼叫 `context::title_from_message`。如果訊息一開頭就是附件，標題會變成附件的內容，這不太好。",
    "所以要確認 `title_from_message` 會跳過 `<attachment>` 區塊；只有附件的時候，用第一個檔名當標題比較合理。",
    "另外要看 UI 端怎麼把檔案包進訊息：文字檔直接帶入內容並標明檔名，PDF 和 Word 由 Rust 抽出文字，圖片走 `images` 欄位。",
    "圖片要確認四個 provider adapter 都有序列化：OpenAI 相容的 `image_url`、Anthropic 的 base64 `image` block、Gemini 的 `inlineData`、Responses API 的 `input_image`。",
    "還有一個細節：只有圖片、沒有文字的訊息，OpenAI 相容的 adapter 會送出空字串的 text part，有些伺服器會拒絕。要過濾掉。",
    "接著想想測試：每個 adapter 一個只有圖片的訊息，確認沒有空的 text part。標題的部分加一個單元測試。",
    "最後跑一次 engine 的測試確認沒有回歸。先讀 `turn.rs`，再搜尋 `title_from_message` 的定義。",
    "順便確認一下 UI 的資料夾裡有沒有留下待辦標記，免得漏掉。",
    "好，開始動手。",
];

const LONG_ANSWER: &str = "## 結論\n\n附件流程整體沒問題，有兩個地方需要補：\n\n1. **標題**：只有附件的訊息，標題會變成檔案內容的第一行。已改成跳過 `<attachment>` 區塊，沒有文字時用第一個檔名。\n2. **只有圖片的訊息**：OpenAI 相容的 adapter 會送出空的 text part，部分伺服器（例如舊版 vLLM）會回 400。已過濾掉。\n\n### 四個 adapter 的圖片格式\n\n| Adapter | 欄位 | 格式 |\n| --- | --- | --- |\n| OpenAI 相容 | `image_url.url` | `data:` URL |\n| Anthropic | `source` | base64 + `media_type` |\n| Gemini | `inlineData` | base64 + `mimeType` |\n| Responses | `image_url` | `data:` URL |\n\n### 測試\n\n- `cargo test -p prism-engine`：214 個全部通過。\n- 新增 `image_only_user_message_all_adapters`，四個 adapter 各驗一次。\n- 新增 `title_skips_attachments`。\n\n### 可以接著做的事\n\n- 圖片太大時在送出前先縮小（長邊 2048 px），可以省很多 token。\n- 掃描版 PDF 目前會明確告知抽不出文字；之後可以考慮接 OCR。\n- 拖放資料夾時，可以改成列出裡面的檔案讓使用者挑選。\n\n```rust\nlet title = context::title_from_message(&msg.text());\n```\n\n需要我把這些改動整理成 commit 訊息嗎？";

/// The typed prompt of a composer message (attachment blocks removed).
fn strip_attachments(text: &str) -> String {
    let mut out = Vec::new();
    let mut inside = false;
    for l in text.lines() {
        let t = l.trim();
        if inside {
            inside = t != "</attachment>";
            continue;
        }
        if t.starts_with("<attachment ") {
            inside = !t.ends_with("/>");
            continue;
        }
        out.push(l);
    }
    out.join("\n").trim().to_string()
}

/// `name` attributes of the attachment blocks in a composer message.
fn attachment_names(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|l| l.trim().strip_prefix("<attachment "))
        .filter(|r| !r.contains("type=\"image\""))
        .filter_map(|r| {
            r.split_once("name=\"")
                .and_then(|(_, r)| r.split_once('"'))
                .map(|(n, _)| n.replace("&quot;", "\"").replace("&amp;", "&"))
        })
        .collect()
}

/// The mock dev server's log: (line, "url" when it is the address).
const DEV_LOG: &[(&str, &str)] = &[
    ("  VITE v7.1.2  ready in 412 ms", ""),
    ("  ➜  Local:   http://localhost:5173/", "url"),
    ("  ➜  Network: use --host to expose", ""),
    ("10:24:01 [vite] hmr update /src/App.tsx", ""),
    ("10:24:07 [vite] hmr update /src/components/Header.tsx", ""),
    ("10:24:12 GET /api/todos 200 4ms", ""),
    ("10:24:19 GET /api/todos 500 9ms", ""),
    ("10:24:19 [vite] hmr update /src/api/todos.ts", ""),
];

impl MockBridge {
    pub fn new(sink: EventSink) -> Self {
        // PRISM_MOCK_EMPTY=1 starts with no providers at all, so the UI's
        // first-run card can be exercised in the devserver.
        let empty = std::env::var("PRISM_MOCK_EMPTY").is_ok();
        let mut config = match Config::load() {
            Ok(c) if !c.providers.is_empty() => c,
            _ => sample_config(),
        };
        if empty {
            config.providers.clear();
            config.default_model = None;
        }
        Self {
            inner: Arc::new(Inner {
                config: Mutex::new(config),
                chatgpt: Mutex::new((false, false)),
                generation: std::sync::atomic::AtomicU64::new(1),
                threads: Mutex::new(HashMap::new()),
                checkpoints: Mutex::new(MOCK_CHECKPOINTS),
                stopped: Mutex::new(false),
                pins: Mutex::new(Vec::new()),
                hosts: crate::mock_hosts::MockHosts::new(sink.clone()),
                dictation: Default::default(),
                note_ai: Default::default(),
                sink,
            }),
        }
    }

    fn next_gen(&self) -> u64 {
        self.inner
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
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
                ssh_hosts: rec.ssh_hosts.clone(),
                extra_prompt: rec.extra_prompt.clone(),
            },
        );
    }

    fn file_changes(&self, tid: &str, call_id: &str, changes: Vec<FileChange>) {
        self.with_thread(tid, |t| t.record.file_changes.insert(call_id.to_string(), changes.clone()));
        self.emit(tid, Event::FileChanges { call_id: call_id.into(), changes });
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

    async fn stream_text(
        &self,
        tid: &str,
        text: &str,
        reasoning: bool,
        cancel: &mut watch::Receiver<bool>,
    ) -> bool {
        self.with_thread(tid, |t| {
            let ms = t.step.start.elapsed().as_millis() as u64;
            t.step.first_token.get_or_insert(ms);
            if !reasoning {
                t.step.first_text.get_or_insert(ms);
            }
        });
        let chars: Vec<char> = text.chars().collect();
        for chunk in chars.chunks(if reasoning { 6 } else { 4 }) {
            let delta: String = chunk.iter().collect();
            let ev = if reasoning {
                Event::ReasoningDelta { delta }
            } else {
                Event::TextDelta { delta }
            };
            self.emit(tid, ev);
            if !Self::pause(cancel, if reasoning { 28 } else { 22 }).await {
                return false;
            }
        }
        true
    }

    fn usage(&self, tid: &str, input: u64, output: u64) {
        self.usage_reply(tid, input, output, Some(0));
    }

    /// A request's usage. `continuations: Some(n)` ends a reply: its numbers
    /// go with the event and onto the last assistant message (like the
    /// engine); `None` is a request of a reply that goes on.
    fn usage_reply(&self, tid: &str, input: u64, output: u64, continuations: Option<u32>) {
        let ev = self.with_thread(tid, |t| {
            let reply = continuations.map(|n| {
                let calls = t.record.messages.iter().rev().find(|m| m.role == Role::Assistant).map(|m| m.tool_calls().count() as u32).unwrap_or(0);
                let mut st = t.step.stats(input, output, calls, n);
                if let Some(prev) = t.record.messages.iter().rev().find(|m| m.role == Role::Assistant).and_then(|m| m.stats.as_ref()).filter(|_| n > 0) {
                    // A continued reply: the earlier parts' tokens too.
                    st.output_tokens += prev.output_tokens;
                }
                if let Some(m) = t.record.messages.iter_mut().rev().find(|m| m.role == Role::Assistant) {
                    if m.stats.is_none() || n > 0 {
                        m.stats = Some(st.clone());
                    }
                }
                t.step = StepClock::new();
                st
            });
            let last = Usage {
                input_tokens: input,
                output_tokens: output,
                cached_input_tokens: input / 3,
                reasoning_tokens: output / 4,
                cache_write_tokens: 0,
            };
            t.record.total_usage.add(&last);
            t.record.context_tokens = input + output;
            t.record.context_breakdown = Some(mock_breakdown(input + output));
            let total = t.record.total_usage;
            let cost =
                (total.input_tokens as f64 * 1.2 + total.output_tokens as f64 * 6.0) / 1_000_000.0;
            Event::TokenUsage {
                last,
                total,
                context_tokens: t.record.context_tokens,
                context_window: Some(CONTEXT_WINDOW),
                cost_usd: Some(cost),
                reply,
                breakdown: t.record.context_breakdown.clone(),
            }
        });
        if let Some(ev) = ev {
            self.emit(tid, ev);
        }
    }

    async fn approval(
        &self,
        tid: &str,
        call_id: &str,
        tool: &str,
        kind: ApprovalKind,
    ) -> Option<ApprovalDecision> {
        match self.ask(tid, call_id, tool, kind, None)? {
            Ok(d) => Some(d),
            Err(rx) => rx.await.ok(),
        }
    }

    /// Send an approval request; `Ok` when the policy answers it right away,
    /// otherwise the receiver of the user's answer. `subagent`: (the spawn
    /// call, the subagent's own call, its task title), like the engine.
    fn ask(
        &self,
        tid: &str,
        call_id: &str,
        tool: &str,
        kind: ApprovalKind,
        subagent: Option<(&str, &str)>,
    ) -> Option<Result<ApprovalDecision, oneshot::Receiver<ApprovalDecision>>> {
        let policy = self.with_thread(tid, |t| t.record.approval_policy)?;
        if policy == ApprovalPolicy::FullAuto {
            return Some(Ok(ApprovalDecision::Approve));
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.with_thread(tid, |t| t.approvals.insert(request_id.clone(), tx));
        if let Some((sub_call, _)) = subagent {
            self.sub(tid, call_id, Event::ApprovalRequest {
                request_id: request_id.clone(),
                call_id: sub_call.into(),
                tool: tool.into(),
                approval: kind.clone(),
                subagent: None,
            });
        }
        self.emit(
            tid,
            Event::ApprovalRequest {
                request_id,
                call_id: call_id.into(),
                tool: tool.into(),
                approval: kind,
                subagent: subagent.map(|(c, label)| SubagentRef { call_id: c.into(), label: label.into() }),
            },
        );
        Some(Err(rx))
    }

    /// One event of the subagent started by `spawn_agent` call `call_id`.
    fn sub(&self, tid: &str, call_id: &str, ev: Event) {
        self.emit(tid, Event::Subagent { call_id: call_id.into(), event: Box::new(ev) });
    }

    /// Stream text (or thinking) of a subagent, a little faster than the main agent.
    async fn sub_text(&self, tid: &str, call_id: &str, text: &str, reasoning: bool, cancel: &mut watch::Receiver<bool>) -> bool {
        let chars: Vec<char> = text.chars().collect();
        for chunk in chars.chunks(6) {
            let delta: String = chunk.iter().collect();
            self.sub(tid, call_id, if reasoning { Event::ReasoningDelta { delta } } else { Event::TextDelta { delta } });
            if !Self::pause(cancel, 16).await {
                return false;
            }
        }
        true
    }

    async fn run_turn(
        self,
        tid: String,
        text: String,
        images: usize,
        mut cancel: watch::Receiver<bool>,
    ) {
        let turn_id = uuid::Uuid::new_v4().to_string();
        let turn = self.with_thread(&tid, |t| {
            t.turn += 1;
            t.record.turn_checkpoint = None;
            t.step = StepClock::new();
            t.turn
        });
        let regen = self.with_thread(&tid, |t| t.regen.take()).flatten();
        self.emit(
            &tid,
            Event::TurnStarted {
                turn_id: turn_id.clone(),
            },
        );
        // Route on the typed prompt only (attached file contents could contain anything).
        let prompt = strip_attachments(&text);
        let lower = prompt.to_lowercase();
        let files = attachment_names(&text);
        let long = ["long", "長", "很多工具"].iter().any(|k| lower.contains(k));
        let agent = [
            "agent", "file", "檔", "寫", "write", "test", "測試", "greet",
        ]
        .iter()
        .any(|k| lower.contains(k));
        let web = ["上網", "網頁", "web"].iter().any(|k| lower.contains(k));
        let math = ["math", "公式", "數學"].iter().any(|k| lower.contains(k));
        let table = ["table", "表格"].iter().any(|k| lower.contains(k));
        let rejected = ["400", "bad request"].iter().any(|k| lower.contains(k));
        let cutoff = ["續寫", "截斷", "cutoff", "cut off"].iter().any(|k| lower.contains(k));
        let subagents = ["subagent", "子任務", "子代理", "平行", "parallel"].iter().any(|k| lower.contains(k));
        let server = ["server", "dev server", "devserver", "伺服器", "serve"].iter().any(|k| lower.contains(k));
        let sandboxed = ["sandbox", "沙盒"].iter().any(|k| lower.contains(k));
        let grouped = self.with_thread(&tid, |t| t.record.group.is_some()).unwrap_or(false);
        let remote = ["ssh", "遠端", "主機", "staging", "remote", "nginx"].iter().any(|k| lower.contains(k));
        let simplified = ["简体", "簡體", "simplified"].iter().any(|k| lower.contains(k));
        let japanese = ["日本語", "japanese"].iter().any(|k| lower.contains(k));
        let reason = if let Some(adjust) = regen.filter(|_| !grouped && !agent && !long && !subagents) {
            // Answered again: a different answer, shaped by the adjustment.
            self.regen_script(&tid, adjust, simplified, &mut cancel).await
        } else if grouped {
            self.group_script(&tid, &prompt, &files, images, &mut cancel).await
        } else if !files.is_empty() || images > 0 {
            self.attachment_script(&tid, &files, images, &mut cancel)
                .await
        } else if web {
            self.web_script(&tid, &mut cancel).await
        } else if simplified {
            self.simplified_script(&tid, &mut cancel).await
        } else if japanese {
            self.answer_script(&tid, ANSWER_JAPANESE, &mut cancel).await
        } else if math {
            self.answer_script(&tid, ANSWER_MATH, &mut cancel).await
        } else if table {
            self.answer_script(&tid, ANSWER_TABLE, &mut cancel).await
        } else if rejected {
            self.rejected_script(&tid, &mut cancel).await
        } else if cutoff {
            self.cutoff_script(&tid, &mut cancel).await
        } else if remote {
            self.ssh_script(&tid, &mut cancel).await
        } else if sandboxed {
            self.sandbox_script(&tid, &mut cancel).await
        } else if server {
            self.server_script(&tid, &mut cancel).await
        } else if subagents {
            self.subagent_script(&tid, turn.unwrap_or(1), &mut cancel).await
        } else if long {
            self.long_script(&tid, &mut cancel).await
        } else if agent {
            self.agent_script(&tid, turn.unwrap_or(1), &mut cancel)
                .await
        } else {
            self.chat_script(&tid, &mut cancel).await
        };
        let reason = reason.unwrap_or(TurnEndReason::Interrupted);
        self.with_thread(&tid, |t| {
            t.running = false;
            t.cancel = None;
            t.approvals.clear();
            t.questions.clear();
            t.record.updated_at = now();
            if t.record.title == "新對話" {
                let p = prompt.trim();
                t.record.title = if p.is_empty() {
                    files.first().cloned().unwrap_or_else(|| "圖片".into())
                } else {
                    p.chars().take(24).collect()
                };
            }
        });
        if let Some(title) = self.with_thread(&tid, |t| t.record.title.clone()) {
            self.emit(&tid, Event::TitleChanged { title });
        }
        self.emit(&tid, Event::TurnComplete { turn_id, reason });
    }

    async fn chat_script(
        &self,
        tid: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 350).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_CHAT, true, cancel).await {
            return None;
        }
        if !self.stream_text(tid, ANSWER_CHAT, false, cancel).await {
            return None;
        }
        self.emit(
            tid,
            Event::AssistantMessageComplete {
                text: ANSWER_CHAT.into(),
            },
        );
        self.record_assistant(
            tid,
            vec![
                Part::Reasoning {
                    text: REASONING_CHAT.into(),
                    signature: None,
                },
                Part::Text {
                    text: ANSWER_CHAT.into(),
                },
            ],
        );
        self.usage(tid, 18_420, 640);
        Some(TurnEndReason::Completed)
    }

    /// A long answer the output limit cut off twice: the parts stream as one
    /// text (a pause where each continuation request goes out), one message
    /// in the end with `continuations: 2`, every request's usage counted.
    async fn cutoff_script(&self, tid: &str, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 420).await {
            return None;
        }
        for (i, part) in CUTOFF_PARTS.iter().enumerate() {
            if i > 0 && !Self::pause(cancel, 380).await {
                return None;
            }
            if !self.stream_text(tid, part, false, cancel).await {
                return None;
            }
            if i + 1 < CUTOFF_PARTS.len() {
                self.usage_reply(tid, 6_200 + i as u64 * 900, 512, None);
            }
        }
        let text: String = CUTOFF_PARTS.concat();
        self.emit(tid, Event::AssistantMessageComplete { text: text.clone() });
        self.record_assistant(tid, vec![Part::Text { text }]);
        // The reply's numbers: all three requests' output, two continuations.
        self.with_thread(tid, |t| {
            if let Some(m) = t.record.messages.last_mut() {
                m.stats = Some(ReplyStats { output_tokens: 1_024, ..Default::default() });
            }
        });
        self.usage_reply(tid, 8_000, 300, Some(2));
        Some(TurnEndReason::Completed)
    }

    /// The provider refuses the request (HTTP 400 with a JSON body), as when a
    /// model gets a parameter it does not take: the error notice's details.
    async fn rejected_script(&self, tid: &str, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 300).await {
            return None;
        }
        let body = r#"{"type":"error","error":{"type":"invalid_request_error","message":"temperature: may only be set to 1 when thinking is enabled. Please consult our documentation at https://docs.claude.com/en/docs/build-with-claude/extended-thinking#feature-compatibility"},"request_id":"req_011CVmock400"}"#;
        let info = ProviderErrorInfo::new(ErrorCode::BadRequest)
            .with_status(400)
            .with_detail(format!("http 400: {body}"))
            .with_provider("anthropic");
        // Kept in the record at this point, like the engine does.
        let ev = Event::provider_error(info.clone());
        self.with_thread(tid, |t| {
            let at = t.record.messages.len();
            t.record.notices.push(prism_protocol::ThreadNotice::error(at, &info.to_string(), Some(&info), now()));
        });
        self.emit(tid, ev);
        Some(TurnEndReason::Error)
    }

    /// A plain answer (no reasoning, no tools), streamed.
    async fn answer_script(
        &self,
        tid: &str,
        text: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 250).await || !self.stream_text(tid, text, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: text.into() });
        self.record_assistant(tid, vec![Part::Text { text: text.into() }]);
        self.usage(tid, 9_210, 420);
        Some(TurnEndReason::Completed)
    }

    /// An answer made again (`Op::Regenerate`): thinking, then a different text.
    async fn regen_script(&self, tid: &str, adjust: Option<prism_protocol::Adjust>, simplified: bool, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 250).await {
            return None;
        }
        let think = "使用者想要另一個版本的回答。我照著要求調整語氣和長度，再回答一次。";
        if !self.stream_text(tid, think, true, cancel).await {
            return None;
        }
        let text = regen_text(adjust, simplified);
        if !self.stream_text(tid, text, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: text.into() });
        self.record_assistant(tid, vec![Part::Reasoning { text: think.into(), signature: None }, Part::Text { text: text.into() }]);
        self.usage(tid, 9_480, 210);
        Some(TurnEndReason::Completed)
    }

    /// A reply in Simplified Chinese, with thinking in Simplified Chinese too.
    async fn simplified_script(&self, tid: &str, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 250).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_SIMPLIFIED, true, cancel).await || !self.stream_text(tid, ANSWER_SIMPLIFIED, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: ANSWER_SIMPLIFIED.into() });
        self.record_assistant(tid, vec![Part::Reasoning { text: REASONING_SIMPLIFIED.into(), signature: None }, Part::Text { text: ANSWER_SIMPLIFIED.into() }]);
        self.usage(tid, 8_920, 260);
        Some(TurnEndReason::Completed)
    }

    /// A hosted web search followed by a page read, like an OpenAI / Anthropic model.
    async fn web_script(
        &self,
        tid: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 250).await {
            return None;
        }
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "ws_mock".into(),
                name: "web_search".into(),
                arguments: json!({ "query": "Rust 2024 edition 新功能", "hosted": true }),
                read_only: true,
            },
        );
        if !Self::pause(cancel, 700).await {
            return None;
        }
        self.emit(tid, Event::ToolCallEnd {
            call_id: "ws_mock".into(),
            output: "Searched the web for \"Rust 2024 edition 新功能\": 3 results\n\
                - [Announcing Rust 1.85.0 and Rust 2024 | Rust Blog](https://blog.rust-lang.org/2025/02/20/Rust-1.85.0/)\n\
                - [Rust 2024 - The Rust Edition Guide](https://doc.rust-lang.org/edition-guide/rust-2024/index.html)\n\
                - [example.com](https://example.com/)\n"
                .into(),
            is_error: false,
            truncated: false,
            duration_ms: 1840,
        });
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "wf_mock".into(),
                name: "web_fetch".into(),
                arguments: json!({ "url": "https://example.com/" }),
                read_only: false,
            },
        );
        let decision = self
            .approval(
                tid,
                "wf_mock",
                "web_fetch",
                ApprovalKind::Other {
                    description: "fetch https://example.com/".into(),
                },
            )
            .await;
        if *cancel.borrow() {
            return None;
        }
        if matches!(decision, Some(ApprovalDecision::Deny) | None) {
            self.emit(tid, Event::ToolCallEnd {
                call_id: "wf_mock".into(),
                output: "User denied this action.".into(),
                is_error: true,
                truncated: false,
                duration_ms: 0,
            });
            self.usage(tid, 9_800, 40);
            return Some(TurnEndReason::Completed);
        }
        if !Self::pause(cancel, 400).await {
            return None;
        }
        self.emit(tid, Event::ToolCallEnd {
            call_id: "wf_mock".into(),
            output: "URL: https://example.com/\nTitle: Example Domain\n\n# Example Domain\n\nThis domain is for use in illustrative examples in documents.\n".into(),
            is_error: false,
            truncated: false,
            duration_ms: 620,
        });
        let answer = "Rust 2024 edition 隨 Rust 1.85 推出，重點包括 `async` 閉包、`gen` 保留字與更嚴格的 `unsafe extern`。詳見 [Rust Blog](https://blog.rust-lang.org/2025/02/20/Rust-1.85.0/)。";
        if !self.stream_text(tid, answer, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: answer.into() });
        self.record_assistant(tid, vec![Part::Text { text: answer.into() }]);
        self.usage(tid, 9_800, 220);
        Some(TurnEndReason::Completed)
    }

    async fn chatgpt_call(&self, cmd: &str) -> Result<Value, String> {
        let status = |signed: bool, welcomed: bool, pid: Option<&str>| {
            json!({
                "signed_in": signed, "plan_enabled": signed,
                "email": if signed { json!("demo@example.com") } else { Value::Null },
                "name": Value::Null, "show_welcome": signed && !welcomed,
                "needs_sign_in": false, "accounts": if signed { json!(["demo@example.com"]) } else { json!([]) },
                "usage_url": "https://chatgpt.com/settings/usage", "provider_id": pid,
            })
        };
        let pid = || {
            self.inner
                .config
                .lock()
                .unwrap()
                .providers
                .iter()
                .find(|(_, p)| p.auth == Some(prism_config::AuthType::Chatgpt))
                .map(|(k, _)| k.clone())
        };
        match cmd {
            "chatgpt_status" => {
                let (s, w) = *self.inner.chatgpt.lock().unwrap();
                Ok(status(s, w, pid().as_deref()))
            }
            // No browser in the mock: the UI skips opening a null URL.
            "chatgpt_sign_in_start" => Ok(json!({ "url": Value::Null })),
            "chatgpt_sign_in_wait" => {
                tokio::time::sleep(Duration::from_millis(700)).await;
                self.inner.chatgpt.lock().unwrap().0 = true;
                let created = {
                    let mut cfg = self.inner.config.lock().unwrap();
                    let has = cfg.providers.values().any(|p| p.auth == Some(prism_config::AuthType::Chatgpt));
                    if !has {
                        cfg.providers.insert(
                            "chatgpt".into(),
                            ProviderConfig {
                                kind: ProviderKind::OpenaiResponses,
                                name: Some("ChatGPT".into()),
                                base_url: "https://api.openai.com/v1".into(),
                                auth: Some(prism_config::AuthType::Chatgpt),
                                ..Default::default()
                            },
                        );
                    }
                    !has
                };
                if created {
                    (self.inner.sink)(config_event("upserted", Some("chatgpt"), Some(self.next_gen())));
                }
                let w = self.inner.chatgpt.lock().unwrap().1;
                Ok(status(true, w, pid().as_deref()))
            }
            "chatgpt_sign_in_cancel" => Ok(Value::Null),
            "chatgpt_sign_out" => {
                self.inner.chatgpt.lock().unwrap().0 = false;
                if let Some(id) = pid() {
                    self.inner.config.lock().unwrap().providers.remove(&id);
                    (self.inner.sink)(config_event("deleted", Some(&id), None));
                }
                Ok(json!({ "revoked": true }))
            }
            _ => {
                self.inner.chatgpt.lock().unwrap().1 = true;
                Ok(Value::Null)
            }
        }
    }

    async fn agent_script(
        &self,
        tid: &str,
        turn: u32,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        let plan = |s: [PlanStatus; 3]| {
            vec![
                PlanItem {
                    step: "讀取 src/lib.rs 了解結構".into(),
                    status: s[0],
                },
                PlanItem {
                    step: "新增 greet 函式".into(),
                    status: s[1],
                },
                PlanItem {
                    step: "執行 cargo test 驗證".into(),
                    status: s[2],
                },
            ]
        };
        use PlanStatus::*;
        if !Self::pause(cancel, 300).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_AGENT, true, cancel).await {
            return None;
        }
        self.emit(
            tid,
            Event::PlanUpdate {
                items: plan([InProgress, Pending, Pending]),
            },
        );
        self.stream_text(tid, "我先看一下目前的程式碼。", false, cancel)
            .await;
        self.emit(
            tid,
            Event::AssistantMessageComplete {
                text: "我先看一下目前的程式碼。".into(),
            },
        );

        // read_file
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "call_read".into(),
                name: "read_file".into(),
                arguments: json!({ "path": "src/lib.rs" }),
                read_only: true,
            },
        );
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
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "call_ls".into(),
                name: "list_dir".into(),
                arguments: json!({ "path": "." }),
                read_only: true,
            },
        );
        if !Self::pause(cancel, 300).await {
            return None;
        }
        self.emit(
            tid,
            Event::ToolCallEnd {
                call_id: "call_ls".into(),
                output: "Cargo.toml\nsrc/\n  lib.rs\ntests/\n  smoke.rs\n".into(),
                is_error: false,
                truncated: false,
                duration_ms: 2,
            },
        );
        self.usage(tid, 21_300, 410);
        self.emit(
            tid,
            Event::PlanUpdate {
                items: plan([Completed, InProgress, Pending]),
            },
        );

        // write_file with approval
        let args = json!({ "path": "src/lib.rs", "content": "…" });
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "call_write".into(),
                name: "write_file".into(),
                arguments: args,
                read_only: false,
            },
        );
        let decision = self
            .approval(
                tid,
                "call_write",
                "write_file",
                ApprovalKind::FileChange {
                    path: "src/lib.rs".into(),
                    diff: DIFF.into(),
                },
            )
            .await;
        if *cancel.borrow() {
            return None;
        }
        match decision {
            Some(ApprovalDecision::Deny) | None => {
                self.emit(
                    tid,
                    Event::ToolCallEnd {
                        call_id: "call_write".into(),
                        output: "User denied this action.".into(),
                        is_error: true,
                        truncated: false,
                        duration_ms: 0,
                    },
                );
                self.stream_text(
                    tid,
                    "好的，我不會修改檔案。需要我改用其他做法嗎？",
                    false,
                    cancel,
                )
                .await;
                self.usage(tid, 22_100, 120);
                return Some(TurnEndReason::Completed);
            }
            Some(_) => {}
        }
        let cp = CheckpointInfo {
            id: format!("cp-{turn}-1"),
            label: "before write_file src/lib.rs".into(),
            created_at: now(),
            turn,
        };
        self.checkpoint(tid, cp);
        if !Self::pause(cancel, 250).await {
            return None;
        }
        self.file_changes(tid, "call_write", vec![fc("src/lib.rs", FileChangeKind::Modified, 9, 1)]);
        self.emit(
            tid,
            Event::ToolCallEnd {
                call_id: "call_write".into(),
                output: "Wrote 214 bytes to src/lib.rs".into(),
                is_error: false,
                truncated: false,
                duration_ms: 3,
            },
        );
        // A patch touching several files (no approval: same kind as the write above).
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "call_patch".into(),
                name: "apply_patch".into(),
                arguments: json!({ "patch": "*** Begin Patch\n*** Add File: tests/greet.rs\n*** Update File: README.md\n*** Update File: src/main.rs\n*** End Patch" }),
                read_only: false,
            },
        );
        if !Self::pause(cancel, 200).await {
            return None;
        }
        self.file_changes(
            tid,
            "call_patch",
            vec![
                fc("tests/greet.rs", FileChangeKind::Created, 14, 0),
                fc("README.md", FileChangeKind::Modified, 3, 1),
                fc("src/main.rs", FileChangeKind::Modified, 2, 2),
            ],
        );
        self.emit(
            tid,
            Event::ToolCallEnd {
                call_id: "call_patch".into(),
                output: "Patch applied successfully:\nA tests/greet.rs\nM README.md\nM src/main.rs\n".into(),
                is_error: false,
                truncated: false,
                duration_ms: 4,
            },
        );
        self.record_tools(
            tid,
            &[
                ("call_write", "write_file", json!({ "path": "src/lib.rs", "content": "…" }), "Wrote 214 bytes to src/lib.rs"),
                ("call_patch", "apply_patch", json!({ "patch": "*** Begin Patch\n*** Add File: tests/greet.rs\n*** Update File: README.md\n*** Update File: src/main.rs\n*** End Patch" }), "Patch applied successfully"),
            ],
        );
        self.emit(
            tid,
            Event::PlanUpdate {
                items: plan([Completed, Completed, InProgress]),
            },
        );

        // shell with approval
        self.emit(
            tid,
            Event::ToolCallBegin {
                call_id: "call_sh".into(),
                name: "shell".into(),
                arguments: json!({ "command": "cargo test --quiet" }),
                read_only: false,
            },
        );
        let decision = self
            .approval(
                tid,
                "call_sh",
                "shell",
                ApprovalKind::Command {
                    command: "cargo test --quiet".into(),
                    cwd: "~/demo".into(),
                    sandbox_denied: None, always: vec![],
                    ssh: false,
                },
            )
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
        self.emit(
            tid,
            Event::PlanUpdate {
                items: plan([Completed, Completed, Completed]),
            },
        );
        let fin = "完成了！已在 `src/lib.rs` 加入 `greet` 函式，測試全部通過：\n\n- `add` 補上文件註解\n- 新增 `greet(name)` 回傳 `Hello, {name}!`\n\n如需復原，可以在右側**檢查點**時間軸一鍵還原。";
        if !self.stream_text(tid, fin, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: fin.into() });
        self.record_assistant(tid, vec![Part::Text { text: fin.into() }]);
        self.usage(tid, 24_800, 380);
        Some(TurnEndReason::Completed)
    }

    /// Answers a message with attachments by naming what arrived (so UI tests
    /// can see that files and images reached the "model").
    async fn attachment_script(
        &self,
        tid: &str,
        files: &[String],
        images: usize,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 300).await {
            return None;
        }
        if !self
            .stream_text(
                tid,
                "使用者附上了檔案，我先確認收到了哪些內容，再簡短回覆。",
                true,
                cancel,
            )
            .await
        {
            return None;
        }
        let mut answer = String::from("收到了：\n\n");
        for f in files {
            answer.push_str(&format!("- 檔案 `{f}`\n"));
        }
        if images > 0 {
            answer.push_str(&format!("- {images} 張圖片\n"));
        }
        answer.push_str("\n（模擬模式不會真的讀內容。）");
        if !self.stream_text(tid, &answer, false, cancel).await {
            return None;
        }
        self.emit(
            tid,
            Event::AssistantMessageComplete {
                text: answer.clone(),
            },
        );
        self.record_assistant(tid, vec![Part::Text { text: answer }]);
        self.usage(tid, 12_000, 120);
        Some(TurnEndReason::Completed)
    }

    /// A long thinking block, then a run of tool calls (one failing, one slow
    /// shell) and a long answer: exercises auto-follow, the collapsed headers'
    /// live status and per-block expansion. Read-only, so no approvals.
    async fn long_script(
        &self,
        tid: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 300).await {
            return None;
        }
        // Paragraph by paragraph with a beat in between, like a real model that
        // thinks for a while (~9 s): long enough to watch the live timer and
        // an expanded trace growing.
        for p in LONG_THINKING {
            if !self.stream_text(tid, &format!("{p}\n\n"), true, cancel).await {
                return None;
            }
            if !Self::pause(cancel, 600).await {
                return None;
            }
        }
        self.stream_text(tid, "我先把相關的程式碼看一遍。", false, cancel)
            .await;
        self.emit(
            tid,
            Event::AssistantMessageComplete {
                text: "我先把相關的程式碼看一遍。".into(),
            },
        );
        let tools: [(&str, &str, Value, &str, bool, u64); 7] = [
            (
                "lc_map",
                "repo_map",
                json!({"focus": ["crates/engine/src/agent/turn.rs"]}),
                "Repo map of the workspace: 24 of 265 files shown, most used first; under each file `line: first line of a definition`.\n\ncrates/engine/src/agent/turn.rs:\n  308: impl Thread\n    310: pub(crate) async fn run_turn(&mut self, msg: Message)\n    340: fn build_request(&self) -> ModelRequest\ncrates/engine/src/context/mod.rs:\n  18: pub fn estimate_text_tokens(text: &str) -> u64\n…",
                false,
                300,
            ),
            (
                "lc_read1",
                "read_file",
                json!({"path": "crates/engine/src/agent/turn.rs"}),
                "1\t//! One agent turn.\n2\tuse crate::context;\n…",
                false,
                400,
            ),
            (
                "lc_grep",
                "grep",
                json!({"pattern": "fn title_from_message", "path": "crates"}),
                "crates/engine/src/context/mod.rs:144: pub fn title_from_message",
                false,
                500,
            ),
            (
                "lc_read2",
                "read_file",
                json!({"path": "crates/engine/src/context/mod.rs", "start_line": 140, "end_line": 180}),
                "140\t/// Title …",
                false,
                350,
            ),
            (
                "lc_glob",
                "grep",
                json!({"pattern": "TODO(attach)", "path": "app/ui"}),
                "grep: app/ui/vendor: permission denied",
                true,
                300,
            ),
            (
                "lc_ls",
                "list_dir",
                json!({"path": "app/ui/js"}),
                "app.js\nchat.js\ncomposer.js\neditor.js\n…",
                false,
                250,
            ),
            (
                "lc_sh",
                "shell",
                json!({"command": "cargo test -p prism-engine --quiet"}),
                "running 214 tests\n…\ntest result: ok. 214 passed; 0 failed",
                false,
                2600,
            ),
        ];
        for (id, name, args, out, is_error, ms) in tools {
            self.emit(
                tid,
                Event::ToolCallBegin {
                    call_id: id.into(),
                    name: name.into(),
                    arguments: args,
                    read_only: true,
                },
            );
            if !Self::pause(cancel, ms).await {
                return None;
            }
            self.emit(
                tid,
                Event::ToolCallEnd {
                    call_id: id.into(),
                    output: out.into(),
                    is_error,
                    truncated: false,
                    duration_ms: ms,
                },
            );
        }
        self.usage(tid, 31_000, 900);
        if !self
            .stream_text(
                tid,
                "測試都過了。整理一下結論，並列出可以接著做的事。",
                true,
                cancel,
            )
            .await
        {
            return None;
        }
        let answer = LONG_ANSWER;
        if !self.stream_text(tid, answer, false, cancel).await {
            return None;
        }
        self.emit(
            tid,
            Event::AssistantMessageComplete {
                text: answer.into(),
            },
        );
        self.record_assistant(
            tid,
            vec![
                Part::Reasoning {
                    text: LONG_THINKING.iter().map(|p| format!("{p}\n\n")).collect(),
                    signature: None,
                },
                Part::Text {
                    text: answer.into(),
                },
            ],
        );
        self.usage(tid, 33_500, 1_400);
        Some(TurnEndReason::Completed)
    }

    /// Add (or change) a job and tell the UI.
    fn push_job(&self, tid: &str, f: impl FnOnce(&mut Vec<prism_protocol::BackgroundJob>)) -> Option<prism_protocol::BackgroundJob> {
        let job = self.with_thread(tid, |t| {
            f(&mut t.jobs);
            t.jobs.last().cloned()
        })??;
        self.emit(tid, Event::Background { job: job.clone() });
        Some(job)
    }

    /// A command the sandbox stops: the engine asks (at every approval
    /// level) whether to run it again without the sandbox.
    async fn sandbox_script(
        &self,
        tid: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 300).await {
            return None;
        }
        let intro = "我先把 TypeScript 裝到全域，之後專案裡都能用 `tsc`。";
        if !self.stream_text(tid, intro, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: intro.into() });
        let command = "npm install -g typescript";
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_sbx".into(),
            name: "shell".into(),
            arguments: json!({ "command": command }),
            read_only: false,
        });
        if !Self::pause(cancel, 900).await {
            return None;
        }
        let blocked = "npm error code EPERM\nnpm error syscall mkdir\nnpm error path /opt/homebrew/lib/node_modules/typescript\nnpm error Error: EPERM: operation not permitted, mkdir '/opt/homebrew/lib/node_modules/typescript'";
        let cwd = self.with_thread(tid, |t| t.record.cwd.clone()).unwrap_or_default();
        // Not through `ask`: leaving the sandbox is asked even in full auto.
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.with_thread(tid, |t| t.approvals.insert(request_id.clone(), tx))?;
        self.emit(tid, Event::ApprovalRequest {
            request_id,
            call_id: "call_sbx".into(),
            tool: "shell".into(),
            approval: ApprovalKind::Command {
                command: command.into(),
                cwd,
                sandbox_denied: Some(blocked.lines().filter(|l| l.contains("EPERM")).collect::<Vec<_>>().join("\n")),
                always: vec!["npm install".into()],
                ssh: false,
            },
            subagent: None,
        });
        let decision = rx.await.ok();
        if *cancel.borrow() {
            return None;
        }
        let allowed = matches!(decision, Some(ApprovalDecision::Approve | ApprovalDecision::ApproveForSession));
        if allowed && !Self::pause(cancel, 1400).await {
            return None;
        }
        let output = if allowed {
            "[The sandbox blocked the first run; the user let the command run again without the sandbox.]\n\nadded 1 package in 2s\n[exit code: 0; 2.1s]".to_string()
        } else {
            format!("{blocked}\n[exit code: 1; 0.8s]\n[Prism's sandbox blocked this command: commands can write only in the work folder, temp folders and build-tool caches. The user chose not to run it without the sandbox.]")
        };
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_sbx".into(),
            output: output.clone(),
            is_error: !allowed,
            truncated: false,
            duration_ms: if allowed { 2_100 } else { 800 },
        });
        self.record_tools(tid, &[("call_sbx", "shell", json!({ "command": command }), output.as_str())]);
        let fin = if allowed {
            "裝好了，`tsc` 現在可以在任何專案使用。"
        } else {
            "沙盒擋下了全域安裝。我改成裝在專案裡：`npm install --save-dev typescript`，再用 `npx tsc` 執行。"
        };
        if !self.stream_text(tid, fin, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: fin.into() });
        self.record_assistant(tid, vec![Part::Text { text: fin.into() }]);
        self.usage(tid, 9_400, 160);
        Some(TurnEndReason::Completed)
    }

    async fn server_script(
        &self,
        tid: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 300).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_SERVER, true, cancel).await {
            return None;
        }
        let intro = "我先在背景把開發伺服器開起來，再改程式碼。";
        if !self.stream_text(tid, intro, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: intro.into() });
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_serve".into(),
            name: "shell".into(),
            arguments: json!({ "command": "npm run dev", "background": true }),
            read_only: false,
        });
        if !Self::pause(cancel, 500).await {
            return None;
        }
        let cwd = self.with_thread(tid, |t| t.record.cwd.clone()).unwrap_or_default();
        let job = self.push_job(tid, |jobs| {
            jobs.push(prism_protocol::BackgroundJob {
                id: "bg1".into(),
                command: "npm run dev".into(),
                cwd: cwd.clone(),
                pid: Some(48213),
                status: prism_protocol::BackgroundStatus::Running,
                exit_code: None,
                started_at: now(),
                ended_at: None,
                url: Some("http://localhost:5173/".into()),
                tail: DEV_LOG[..2].iter().map(|(l, _)| l.trim().to_string()).collect(),
                output_bytes: 86,
                call_id: Some("call_serve".into()),
                by_subagent: false,
                host: None,
            });
        })?;
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_serve".into(),
            output: format!(
                "Started in the background (id: {}, pid 48213).\nIt is serving at http://localhost:5173/\nOutput so far:\n{}\n[running; read later output with shell_output {{\"id\":\"bg1\"}}, stop it with shell_stop]",
                job.id, DEV_LOG[..2].iter().map(|(l, _)| *l).collect::<Vec<_>>().join("\n")
            ),
            is_error: false,
            truncated: false,
            duration_ms: 2_900,
        });
        self.record_tools(tid, &[("call_serve", "shell", json!({ "command": "npm run dev", "background": true }), "Started in the background (id: bg1)")]);
        if !Self::pause(cancel, 700).await {
            return None;
        }
        let more = "伺服器起來了。接著加一個重新整理按鈕，然後看伺服器日誌確認 API 的錯誤。";
        if !self.stream_text(tid, more, false, cancel).await {
            return None;
        }
        self.usage(tid, 18_400, 260);
        // Later output (the server keeps logging), then the agent reads it.
        if !Self::pause(cancel, 1_200).await {
            return None;
        }
        self.push_job(tid, |jobs| {
            if let Some(j) = jobs.first_mut() {
                j.tail = DEV_LOG[2..6].iter().map(|(l, _)| l.trim().to_string()).collect();
                j.output_bytes = 412;
            }
        });
        self.emit(tid, Event::ToolCallBegin {
            call_id: "call_out".into(),
            name: "shell_output".into(),
            arguments: json!({ "id": "bg1" }),
            read_only: true,
        });
        if !Self::pause(cancel, 400).await {
            return None;
        }
        let log = DEV_LOG[2..6].iter().map(|(l, _)| *l).collect::<Vec<_>>().join("\n");
        self.emit(tid, Event::ToolCallEnd {
            call_id: "call_out".into(),
            output: format!("bg1 · running for 12s · npm run dev\nAddress: http://localhost:5173/\n--- new output ---\n{log}"),
            is_error: false,
            truncated: false,
            duration_ms: 3,
        });
        self.record_tools(tid, &[("call_out", "shell_output", json!({ "id": "bg1" }), "…GET /api/todos 500…")]);
        let answer = "伺服器在背景跑著（http://localhost:5173/）。日誌裡 `GET /api/todos` 回 500，我先看一下那個路由。\n\n你可以按下面的「npm run dev」打開日誌查看，或把它停掉。";
        if !self.stream_text(tid, answer, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: answer.into() });
        self.record_assistant(tid, vec![Part::Text { text: answer.into() }]);
        Some(TurnEndReason::Completed)
    }

    /// Three subagents at once (`spawn_agent`): two read-only explorers and a
    /// worker whose edit needs approval, like the engine's subagents.
    async fn subagent_script(
        &self,
        tid: &str,
        turn: u32,
        cancel: &mut watch::Receiver<bool>,
    ) -> Option<TurnEndReason> {
        const A: &str = "call_sub_a";
        const B: &str = "call_sub_b";
        const C: &str = "call_sub_c";
        let (provider, model, cwd, effort, policy) = self.with_thread(tid, |t| {
            (t.record.provider.clone(), t.record.model.clone(), t.record.cwd.clone(), t.record.effort, t.record.approval_policy)
        })?;
        if !Self::pause(cancel, 300).await {
            return None;
        }
        if !self.stream_text(tid, REASONING_SUB, true, cancel).await {
            return None;
        }
        let intro = "這三件事彼此獨立，我派三個子任務同時處理。";
        if !self.stream_text(tid, intro, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: intro.into() });
        let jobs = [
            (A, "explorer", "找出設定檔的讀取流程", "找出 Prism 讀取 ~/.prism/config.toml 的完整流程：從哪個函式開始、經過哪些檔案、錯誤怎麼處理。回報檔案路徑與行號。"),
            (B, "explorer", "檢查測試涵蓋範圍", "列出 crates/engine/tests 裡和 agent loop 有關的測試，說明哪些情境還沒有測到。"),
            (C, "general", "新增 greet 函式", "在 src/lib.rs 新增 `pub fn greet(name: &str) -> String`，回傳 `Hello, {name}!`，並補一個測試。只改 src/lib.rs。"),
        ];
        // Like the engine: one checkpoint (the worker may edit), then the agents start.
        let cp = CheckpointInfo {
            id: format!("cp-{turn}-sub"),
            label: "before spawn_agent: 新增 greet 函式".into(),
            created_at: now(),
            turn,
        };
        self.checkpoint(tid, cp);
        for (id, agent, desc, prompt) in jobs {
            self.emit(tid, Event::ToolCallBegin {
                call_id: id.into(),
                name: "spawn_agent".into(),
                arguments: json!({ "description": desc, "agent": agent, "prompt": prompt }),
                read_only: agent == "explorer",
            });
        }
        for (id, agent, ..) in jobs {
            self.sub(tid, id, Event::SessionConfigured {
                thread_id: uuid::Uuid::new_v4().to_string(),
                provider: provider.clone(),
                model: model.clone(),
                cwd: cwd.clone(),
                effort,
                mode: if agent == "explorer" { AgentMode::Plan } else { AgentMode::Build },
                approval_policy: policy,
                context_window: Some(CONTEXT_WINDOW),
                ssh_hosts: vec![],
                extra_prompt: None,
            });
            self.sub(tid, id, Event::TurnStarted { turn_id: uuid::Uuid::new_v4().to_string() });
        }
        let begin = |id: &str, call: &str, name: &str, args: Value, ro: bool| {
            self.sub(tid, id, Event::ToolCallBegin { call_id: call.into(), name: name.into(), arguments: args, read_only: ro });
        };
        let end = |id: &str, call: &str, out: &str, err: bool, ms: u64| {
            self.sub(tid, id, Event::ToolCallEnd { call_id: call.into(), output: out.into(), is_error: err, truncated: false, duration_ms: ms });
        };
        let usage = |id: &str, input: u64, output: u64| {
            let u = Usage { input_tokens: input, output_tokens: output, cached_input_tokens: 0, reasoning_tokens: 0, cache_write_tokens: 0 };
            self.sub(tid, id, Event::TokenUsage { last: u, total: u, context_tokens: input + output, context_window: Some(CONTEXT_WINDOW), cost_usd: None, reply: None, breakdown: Some(mock_breakdown(input + output)) });
            u
        };

        // Round 1: all three look around at once.
        if !self.sub_text(tid, A, "先找設定檔載入的進入點。", true, cancel).await {
            return None;
        }
        begin(A, "a1", "grep", json!({ "pattern": "fn load", "path": "crates/config" }), true);
        if !self.sub_text(tid, B, "列出測試資料夾。", true, cancel).await {
            return None;
        }
        begin(B, "b1", "list_dir", json!({ "path": "crates/engine/tests" }), true);
        begin(C, "c1", "read_file", json!({ "path": "src/lib.rs" }), true);
        if !Self::pause(cancel, 700).await {
            return None;
        }
        let a1 = "crates/config/src/lib.rs:612: pub fn load() -> anyhow::Result<Config> {\ncrates/config/src/lib.rs:640: pub fn load_from(path: &Path) -> anyhow::Result<Config> {";
        let b1 = "agent_compaction.rs\nagent_engine.rs\nagent_loop.rs\nagent_support/\nsubagents.rs\ntools_builtin.rs";
        let c1 = "1\t//! Demo crate.\n2\t\n3\tpub fn add(a: i32, b: i32) -> i32 {\n4\t    a + b\n5\t}\n";
        end(A, "a1", a1, false, 38);
        end(B, "b1", b1, false, 4);
        end(C, "c1", c1, false, 3);
        begin(A, "a2", "read_file", json!({ "path": "crates/config/src/lib.rs", "start_line": 600, "end_line": 680 }), true);
        begin(B, "b2", "grep", json!({ "pattern": "#\\[tokio::test\\]", "path": "crates/engine/tests/agent_loop.rs" }), true);
        if !Self::pause(cancel, 500).await {
            return None;
        }
        end(A, "a2", "600\t/// Load ~/.prism/config.toml (or $PRISM_HOME/config.toml) …\n612\tpub fn load() -> anyhow::Result<Config> {\n613\t    let path = config_path();\n614\t    if !path.exists() { return Ok(Config::default()); }\n615\t    load_from(&path)\n616\t}", false, 6);
        end(B, "b2", "crates/engine/tests/agent_loop.rs:15: #[tokio::test]\n… 31 matches", false, 9);

        // The worker wants to edit: its approval comes up while the others go on.
        let patch = "*** Begin Patch\n*** Update File: src/lib.rs\n@@\n pub fn add(a: i32, b: i32) -> i32 {\n     a + b\n }\n+\n+/// Greets someone by name.\n+pub fn greet(name: &str) -> String {\n+    format!(\"Hello, {name}!\")\n+}\n*** End Patch";
        begin(C, "c2", "apply_patch", json!({ "patch": patch }), false);
        let answer = self.ask(tid, C, "apply_patch", ApprovalKind::FileChange { path: "src/lib.rs".into(), diff: DIFF.into() }, Some(("c2", "新增 greet 函式")))?;

        let report_a = "設定檔由 `prism_config::load()`（crates/config/src/lib.rs:612）讀取：\n\n1. `config_path()` 決定路徑（`$PRISM_HOME/config.toml` 或 `~/.prism/config.toml`）。\n2. 檔案不存在時回傳 `Config::default()`。\n3. `load_from()`（:640）解析 TOML，錯誤以 `anyhow` 帶檔名回報。";
        if !self.sub_text(tid, A, report_a, false, cancel).await {
            return None;
        }
        self.sub(tid, A, Event::AssistantMessageComplete { text: report_a.into() });
        let ua = usage(A, 18_400, 260);
        self.sub(tid, A, Event::TurnComplete { turn_id: String::new(), reason: TurnEndReason::Completed });
        self.emit(tid, Event::ToolCallEnd { call_id: A.into(), output: report_a.into(), is_error: false, truncated: false, duration_ms: 2_900 });
        let report_b = "agent loop 的測試在 `agent_loop.rs`（31 個）與 `subagents.rs`。沒有測到的情境：\n\n- 子任務執行中切換模型\n- 壓縮對話時有子任務在跑";
        if !self.sub_text(tid, B, report_b, false, cancel).await {
            return None;
        }
        self.sub(tid, B, Event::AssistantMessageComplete { text: report_b.into() });
        let ub = usage(B, 12_100, 180);
        self.sub(tid, B, Event::TurnComplete { turn_id: String::new(), reason: TurnEndReason::Completed });
        self.emit(tid, Event::ToolCallEnd { call_id: B.into(), output: report_b.into(), is_error: false, truncated: false, duration_ms: 3_400 });

        let decision = match answer {
            Ok(d) => Some(d),
            Err(rx) => rx.await.ok(),
        };
        if *cancel.borrow() {
            return None;
        }
        let approved = matches!(decision, Some(ApprovalDecision::Approve | ApprovalDecision::ApproveForSession));
        let changes = vec![fc("src/lib.rs", FileChangeKind::Modified, 8, 1)];
        let (c2_out, report_c) = if approved {
            if !Self::pause(cancel, 300).await {
                return None;
            }
            self.sub(tid, C, Event::FileChanges { call_id: "c2".into(), changes: changes.clone() });
            ("Success. Updated src/lib.rs", "已在 src/lib.rs 新增 `greet`，回傳 `Hello, {name}!`，並在檔案底部的 `tests` 模組加上一個測試。")
        } else {
            ("The user denied this tool call. Do not retry it unchanged; adjust your approach or ask the user.", "沒有修改任何檔案：使用者拒絕了 src/lib.rs 的修改。")
        };
        end(C, "c2", c2_out, !approved, 12);
        if !self.sub_text(tid, C, report_c, false, cancel).await {
            return None;
        }
        self.sub(tid, C, Event::AssistantMessageComplete { text: report_c.into() });
        let uc = usage(C, 9_600, 210);
        self.sub(tid, C, Event::TurnComplete { turn_id: String::new(), reason: TurnEndReason::Completed });
        let mut out_c = report_c.to_string();
        if approved {
            self.file_changes(tid, C, changes.clone());
            out_c.push_str("\n\nFiles changed by the subagent:\n- src/lib.rs (modified, +8 -1)");
        }
        self.emit(tid, Event::ToolCallEnd { call_id: C.into(), output: out_c.clone(), is_error: false, truncated: false, duration_ms: 5_200 });

        let summary = if approved {
            "三個子任務都完成了：\n\n- **設定檔**：由 `prism_config::load()` 讀取，檔案不存在時用預設值。\n- **測試**：缺「子任務執行中切換模型」與「壓縮時有子任務」兩個情境。\n- **greet**：已加入 src/lib.rs，附一個測試。"
        } else {
            "兩個探索子任務完成了，greet 因為你拒絕修改而沒有加入：\n\n- **設定檔**：由 `prism_config::load()` 讀取。\n- **測試**：缺「子任務執行中切換模型」與「壓縮時有子任務」兩個情境。"
        };
        if !self.stream_text(tid, summary, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: summary.into() });

        // History like the engine's: the spawn calls with their reports, and each subagent's own steps.
        let record = |agent: &str, desc: &str, prompt: &str, steps: Vec<(&str, &str, Value, &str, bool)>, report: &str, u: Usage, files: Vec<(&str, Vec<FileChange>)>| SubagentRecord {
            agent: agent.into(),
            description: desc.into(),
            provider: provider.clone(),
            model: model.clone(),
            mode: if agent == "explorer" { AgentMode::Plan } else { AgentMode::Build },
            messages: vec![
                Message { role: Role::User, parts: vec![Part::Text { text: prompt.into() }], stats: None },
                Message { role: Role::Assistant, parts: steps.iter().map(|(id, name, args, _, _)| Part::ToolCall { id: (*id).into(), name: (*name).into(), arguments: args.clone() }).collect(), stats: None },
                Message { role: Role::Tool, parts: steps.iter().map(|(id, _, _, out, err)| Part::ToolResult { call_id: (*id).into(), content: (*out).into(), is_error: *err }).collect(), stats: None },
                Message { role: Role::Assistant, parts: vec![Part::Text { text: report.into() }], stats: None },
            ],
            file_changes: files.into_iter().map(|(k, v)| (k.to_string(), v)).collect(),
            total_usage: u,
            reason: Some(TurnEndReason::Completed),
            notices: vec![],
        };
        let subs = [
            (A, record("explorer", jobs[0].2, jobs[0].3, vec![("a1", "grep", json!({ "pattern": "fn load", "path": "crates/config" }), a1, false)], report_a, ua, vec![])),
            (B, record("explorer", jobs[1].2, jobs[1].3, vec![("b1", "list_dir", json!({ "path": "crates/engine/tests" }), b1, false)], report_b, ub, vec![])),
            (C, record("general", jobs[2].2, jobs[2].3, vec![("c1", "read_file", json!({ "path": "src/lib.rs" }), c1, false), ("c2", "apply_patch", json!({ "patch": patch }), c2_out, !approved)], report_c, uc, if approved { vec![("c2", changes)] } else { vec![] })),
        ];
        self.record_assistant(tid, vec![Part::Reasoning { text: REASONING_SUB.into(), signature: None }, Part::Text { text: intro.into() }]);
        let outs = [report_a.to_string(), report_b.to_string(), out_c];
        self.with_thread(tid, |t| {
            t.record.messages.push(Message {
                role: Role::Assistant,
                parts: jobs.iter().map(|(id, agent, desc, prompt)| Part::ToolCall { id: (*id).into(), name: "spawn_agent".into(), arguments: json!({ "description": desc, "agent": agent, "prompt": prompt }) }).collect(),
                stats: None,
            });
            t.record.messages.push(Message {
                role: Role::Tool,
                parts: jobs.iter().zip(outs.iter()).map(|((id, ..), out)| Part::ToolResult { call_id: (*id).into(), content: out.clone(), is_error: false }).collect(),
                stats: None,
            });
            for (id, rec) in subs {
                t.record.subagents.insert(id.into(), rec);
            }
        });
        self.record_assistant(tid, vec![Part::Text { text: summary.into() }]);
        self.usage(tid, 26_800 + ua.input_tokens + ub.input_tokens + uc.input_tokens, 520);
        Some(TurnEndReason::Completed)
    }

    /// Persist one round of tool calls (assistant calls + tool results), so a
    /// reopened thread shows them like the real engine's history does.
    fn record_tools(&self, tid: &str, calls: &[(&str, &str, Value, &str)]) {
        self.with_thread(tid, |t| {
            t.record.messages.push(Message {
                role: Role::Assistant,
                parts: calls
                    .iter()
                    .map(|(id, name, args, _)| Part::ToolCall {
                        id: (*id).into(),
                        name: (*name).into(),
                        arguments: args.clone(),
                    })
                    .collect(),
                stats: None,
            });
            t.record.messages.push(Message {
                role: Role::Tool,
                parts: calls
                    .iter()
                    .map(|(id, _, _, out)| Part::ToolResult {
                        call_id: (*id).into(),
                        content: (*out).into(),
                        is_error: false,
                    })
                    .collect(),
                stats: None,
            });
        });
    }

    /// A checkpoint, like the engine: none while they are off in Settings.
    fn checkpoint(&self, tid: &str, cp: CheckpointInfo) {
        if !self.inner.config.lock().unwrap().checkpoints.enabled {
            return;
        }
        self.with_thread(tid, |t| {
            t.record.turn_checkpoint.get_or_insert_with(|| cp.id.clone());
            t.record.checkpoints.push(cp.clone());
        });
        self.emit(tid, Event::CheckpointCreated { checkpoint: cp });
        let mut u = self.inner.checkpoints.lock().unwrap();
        u.0 += 1_310_720;
        u.1 = u.1.max(1);
    }

    fn record_assistant(&self, tid: &str, parts: Vec<Part>) {
        self.with_thread(tid, |t| {
            t.record.messages.push(Message {
                role: Role::Assistant,
                parts,
                stats: None,
            })
        });
    }

    fn submit(&self, tid: &str, op: Op) -> Result<(), String> {
        let mut threads = self.inner.threads.lock().unwrap();
        let t = threads
            .get_mut(tid)
            .ok_or_else(|| "unknown thread".to_string())?;
        match op {
            Op::SetTitle { title, by, .. } => {
                t.record.title = title;
                t.record.title_by = Some(by);
            }
            Op::UserMessage { text, images } => {
                let n = images.len();
                let mut parts = vec![Part::Text { text: text.clone() }];
                parts.extend(images.into_iter().map(|i| Part::Image {
                    mime: i.mime,
                    data: i.data,
                }));
                t.record.messages.push(Message {
                    role: Role::User,
                    parts,
                    stats: None,
                });
                // A group's room keeps when the person said each message.
                if let Some(g) = t.record.group.as_deref_mut() {
                    g.said_at.push(now());
                }
                if t.running {
                    t.interjections.push(text);
                    return Ok(());
                }
                // Keep working: the person's message is a round of the run.
                let active = t.record.run().is_some_and(|r| r.status.active());
                if active {
                    drop(threads);
                    self.persist_person(tid);
                    return Ok(());
                }
                let (tx, rx) = watch::channel(false);
                t.running = true;
                t.cancel = Some(tx);
                drop(threads);
                tokio::spawn(self.clone().run_turn(tid.to_string(), text, n, rx));
            }
            Op::RewindToUserMessage { from_end, .. } => {
                if t.running {
                    return Err("cannot edit a message while a turn is running".into());
                }
                let prompts: Vec<usize> = t
                    .record
                    .messages
                    .iter()
                    .enumerate()
                    .filter(|(_, m)| m.role == Role::User)
                    .map(|(i, _)| i)
                    .collect();
                let idx = prompts
                    .len()
                    .checked_sub(from_end + 1)
                    .map(|k| prompts[k])
                    .ok_or("message not found")?;
                t.record.messages.truncate(idx);
                t.record.notices.retain(|n| n.at <= idx);
                t.record.drop_replies_from(idx);
            }
            Op::SaveUserMessage { from_end, text, .. } => {
                if t.running {
                    return Err("cannot edit a message while a turn is running".into());
                }
                let idx = mock_prompt_index(&t.record, from_end).ok_or("message not found")?;
                // The first text part takes the new words; images stay (like the engine).
                let mut new = Some(text);
                t.record.messages[idx].parts.retain_mut(|p| match p {
                    Part::Text { text } => match new.take() {
                        Some(n) => {
                            *text = n;
                            true
                        }
                        None => false,
                    },
                    _ => true,
                });
            }
            Op::Regenerate { adjust, restore_checkpoint, .. } => {
                if t.running {
                    return Err("cannot answer again while a turn is running".into());
                }
                if t.record.group.is_some() {
                    return Err("answering again is not available in a group conversation".into());
                }
                let idx = mock_prompt_index(&t.record, 0).ok_or("message not found")?;
                let text = t.record.messages[idx].text();
                let n = t.record.messages[idx].parts.iter().filter(|p| matches!(p, Part::Image { .. })).count();
                // Like the engine: the answer is kept as a version; the history ends with the prompt.
                t.record.set_aside_reply(idx, adjust, &now());
                t.regen = Some(adjust);
                let (tx, rx) = watch::channel(false);
                t.running = true;
                t.cancel = Some(tx);
                drop(threads);
                if let Some(checkpoint_id) = restore_checkpoint {
                    self.emit(tid, Event::CheckpointRestored { checkpoint_id });
                }
                tokio::spawn(self.clone().run_turn(tid.to_string(), text, n, rx));
            }
            Op::SelectReply { version, .. } => {
                if t.running {
                    return Err("cannot edit a message while a turn is running".into());
                }
                let idx = mock_prompt_index(&t.record, 0).ok_or("message not found")?;
                t.record.select_reply(idx, version)?;
            }
            Op::EditUserMessage { from_end, text, .. } => {
                if t.running {
                    return Err("cannot edit a message while a turn is running".into());
                }
                let prompts: Vec<usize> = t
                    .record
                    .messages
                    .iter()
                    .enumerate()
                    .filter(|(_, m)| m.role == Role::User)
                    .map(|(i, _)| i)
                    .collect();
                let idx = prompts
                    .len()
                    .checked_sub(from_end + 1)
                    .map(|k| prompts[k])
                    .ok_or("message not found")?;
                // Images of the edited prompt are kept (like the engine).
                let images: Vec<Part> = t.record.messages[idx]
                    .parts
                    .iter()
                    .filter(|p| matches!(p, Part::Image { .. }))
                    .cloned()
                    .collect();
                let n = images.len();
                t.record.messages.truncate(idx);
                t.record.notices.retain(|n| n.at <= idx);
                t.record.drop_replies_from(idx);
                let mut parts = vec![Part::Text { text: text.clone() }];
                parts.extend(images);
                t.record.messages.push(Message {
                    role: Role::User,
                    parts,
                    stats: None,
                });
                let (tx, rx) = watch::channel(false);
                t.running = true;
                t.cancel = Some(tx);
                drop(threads);
                tokio::spawn(self.clone().run_turn(tid.to_string(), text, n, rx));
            }
            Op::Interrupt => {
                if let Some(c) = t.cancel.take() {
                    let _ = c.send(true);
                }
                t.approvals.clear();
                t.questions.clear();
            }
            Op::Approval {
                request_id,
                decision,
            } => {
                // "Deny and stop" (Abort), like the engine: a deny, and in a turn
                // that is the person's own (not a group's, not a Keep working
                // round) the turn ends there, as Stop does. Scripts only see Deny.
                let stop = decision == ApprovalDecision::Abort
                    && t.record.group.is_none()
                    && !t.record.run().is_some_and(|r| r.status == prism_protocol::RunStatus::Working);
                let decision = if decision.denies() { ApprovalDecision::Deny } else { decision };
                if let Some(tx) = t.approvals.remove(&request_id) {
                    let _ = tx.send(decision);
                }
                if stop {
                    if let Some(c) = t.cancel.take() {
                        let _ = c.send(true);
                    }
                    t.approvals.clear();
                    t.questions.clear();
                }
            }
            Op::Answer { request_id, answer, picks } => {
                if let Some(tx) = t.questions.remove(&request_id) {
                    let _ = tx.send(prism_protocol::AskReply { text: answer, picks });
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
            Op::ReloadGroup => {
                // Like the engine: the group's approval level applies at once.
                let Some(gid) = t.record.group.as_ref().map(|g| g.group.id.clone()) else { return Ok(()) };
                let Some(def) = prism_config::groups::load_groups().into_iter().find(|g| g.id == gid) else { return Ok(()) };
                t.record.approval_policy = def.approval_policy;
                if let Some(g) = t.record.group.as_mut() {
                    g.group = def;
                }
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::SetHosts { hosts } => {
                t.record.ssh_hosts = hosts;
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::SetExtraPrompt { choice } => {
                t.record.extra_prompt = choice;
                let rec = t.record.clone();
                drop(threads);
                self.session_configured(&rec);
            }
            Op::Compact => {
                let before = t.record.context_tokens;
                // Only the conversation shrinks, not the prompt and tools.
                let messages = t.record.context_breakdown.iter().flatten().find(|p| p.id == "messages").map(|p| p.tokens);
                t.record.context_tokens = match messages {
                    Some(m) => before - m * 3 / 4,
                    None => before / 4,
                };
                let after = t.record.context_tokens;
                t.record.context_breakdown = Some(mock_breakdown(after));
                let usage = Event::TokenUsage {
                    last: Usage::default(),
                    total: t.record.total_usage,
                    context_tokens: after,
                    context_window: Some(CONTEXT_WINDOW),
                    cost_usd: None,
                    reply: None,
                    breakdown: t.record.context_breakdown.clone(),
                };
                drop(threads);
                self.emit(
                    tid,
                    Event::Compacted {
                        tokens_before: before,
                        tokens_after: after,
                    },
                );
                self.emit(tid, usage);
            }
            Op::RestoreCheckpoint { checkpoint_id } => {
                drop(threads);
                self.emit(tid, Event::CheckpointRestored { checkpoint_id });
            }
            Op::Shutdown => {
                drop(threads);
                self.emit(tid, Event::ShutdownComplete);
            }
            Op::Persistent { action } => {
                drop(threads);
                return self.persist_op(tid, action);
            }
            Op::Wake { .. } => {}
        }
        Ok(())
    }
}

/// Index of the user prompt `from_end` places before the latest one (the
/// person's messages: no wake or summary messages).
fn mock_prompt_index(r: &ThreadRecord, from_end: usize) -> Option<usize> {
    let prompts: Vec<usize> = r
        .messages
        .iter()
        .enumerate()
        .filter(|(_, m)| m.role == Role::User && !prism_protocol::is_wake_text(&m.text()) && !m.text().starts_with("[Conversation summary]"))
        .map(|(i, _)| i)
        .collect();
    prompts.len().checked_sub(from_end + 1).map(|k| prompts[k])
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
        group: r.group.as_ref().map(|g| g.group.name.clone()),
        group_id: r.group.as_ref().map(|g| g.group.id.clone()),
        persistent: r.run().map(|p| p.status),
        ssh_hosts: r.ssh_hosts.clone(),
    }
}

#[async_trait]
impl Handler for MockBridge {
    async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        if cmd.starts_with("ssh_") || matches!(cmd, "save_ssh_host" | "delete_ssh_host" | "save_ssh_settings") {
            let threads: Vec<ThreadSummary> = self.inner.threads.lock().unwrap().values().map(|t| summary(&t.record)).collect();
            if let Some(r) = self.inner.hosts.call(&self.inner.config, &threads, cmd, &args).await {
                return r;
            }
        }
        let s = |k: &str| {
            args.get(k)
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| format!("missing '{k}'"))
        };
        match cmd {
            "ping" => Ok(crate::ping_payload(true)),
            // ── Keep working ─────────────────────────────────────────────────
            "persistent_list" => Ok(self.persist_list()),
            "persistent_pause_all" => Ok(self.persist_all(true)),
            "persistent_resume_all" => Ok(self.persist_all(false)),
            "set_presence" | "set_on_battery" => Ok(Value::Null),
            "persistent_settings" => Ok(crate::persistent_settings(&self.inner.config.lock().unwrap(), true)),
            "get_config" => Ok(config_for_ui(&self.inner.config.lock().unwrap())),
            // The body the real adapter would send for a conversation's next
            // request (its model's sampling settings and extra prompt), so a
            // test can check that unset fields stay out. Mock only.
            "mock_request_preview" => {
                let cfg = self.inner.config.lock().unwrap().clone();
                let arg = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string);
                let (provider, model, choice) = match arg("thread_id") {
                    Some(id) => self
                        .with_thread(&id, |t| (t.record.provider.clone(), t.record.model.clone(), t.record.extra_prompt.clone()))
                        .ok_or("unknown thread")?,
                    None => (arg("provider").ok_or("provider")?, arg("model").ok_or("model")?, None),
                };
                let pc = cfg.providers.get(&provider).ok_or("unknown provider")?;
                let mut sampling = cfg.sampling(&provider, &model);
                let extra = cfg.extra_prompt(&provider, &model, choice.as_ref());
                let mut system = "You are Prism, a coding agent.".to_string();
                if let Some(e) = &extra {
                    prism_engine::agent::prompt::push_extra_prompt(&mut system, e);
                }
                let req = ModelRequest {
                    model,
                    system: Some(system),
                    messages: vec![Message::user_text("hi")],
                    temperature: sampling.temperature.take(),
                    max_output_tokens: sampling.max_tokens.take(),
                    sampling,
                    ..Default::default()
                };
                Ok(json!({ "body": prism_engine::provider::request_body(pc, &req), "extra_prompt": extra }))
            }
            "chatgpt_status" | "chatgpt_sign_in_start" | "chatgpt_sign_in_wait" | "chatgpt_sign_in_cancel"
            | "chatgpt_sign_out" | "chatgpt_welcomed" => self.chatgpt_call(cmd).await,
            "save_config" => {
                let warnings = {
                    let mut cfg = self.inner.config.lock().unwrap();
                    let mut next = merge_config_from_ui(&cfg, &args)?;
                    let mut warnings = next.repair_references();
                    warnings.extend(next.validate().map_err(|e| info_err(e.info()))?);
                    *cfg = next;
                    warnings
                };
                (self.inner.sink)(config_event("saved", None, Some(self.next_gen())));
                Ok(json!({ "warnings": warnings, "changed": [] }))
            }
            // Self-update (the desktop shell does the real one): offered only
            // when PRISM_MOCK_UPDATE names a version; "fail" makes the
            // download break halfway.
            "app_update_check" => Ok(match std::env::var("PRISM_MOCK_UPDATE") {
                Ok(v) if !v.is_empty() => json!({
                    "version": v.trim_start_matches("fail:"),
                    "current": env!("CARGO_PKG_VERSION"),
                    "notes": "Math in answers, the git branch under the message box, and a + menu for files, Skills and MCP.",
                    "date": "2026-12-12 09:00:00 +00:00",
                }),
                _ => Value::Null,
            }),
            "app_update_install" => {
                let fail = std::env::var("PRISM_MOCK_UPDATE").map(|v| v.starts_with("fail:")).unwrap_or(false);
                let sink = self.inner.sink.clone();
                let send = move |phase: &str, got: u64| {
                    sink(json!({ "thread_id": null, "event": { "type": "update_progress", "phase": phase, "downloaded": got, "total": 18_000_000u64 } }));
                };
                for step in 0..=10u64 {
                    send("download", step * 1_800_000);
                    if fail && step == 5 {
                        return Err("error sending request for url (https://github.com/…/Prism.app.tar.gz): connection reset".into());
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                }
                send("install", 0);
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                send("restart", 0);
                Ok(Value::Null)
            }
            // The devserver's folders are made up: every one is on `main`,
            // except ~/demo/detached (a detached HEAD) and the home folder.
            "git_head" => {
                let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or_default();
                Ok(match cwd {
                    "" | "~" => Value::Null,
                    c if c.ends_with("detached") => json!({ "root": c, "branch": null, "commit": "3d8fbcb" }),
                    c if c.contains("feature") => json!({ "root": c, "branch": "feature/math-rendering", "commit": null }),
                    c => json!({ "root": c, "branch": "main", "commit": null }),
                })
            }
            "list_skills" => {
                let disabled = self.inner.config.lock().unwrap().skills.disabled.clone();
                let on = |n: &str| !disabled.iter().any(|d| d == n);
                let sk = |name: &str, desc: &str, path: &str, scope: &str| {
                    json!({ "name": name, "description": desc, "path": path, "scope": scope, "enabled": on(name) })
                };
                let mut out = json!({
                    "skills": [
                        sk("release-notes", "Write release notes from the git log since the last tag, in the project's format.", "~/demo/.agents/skills/release-notes/SKILL.md", "project"),
                        sk("pdf", "Read, fill and merge PDF files with the bundled scripts.", "~/.prism/skills/pdf/SKILL.md", "user"),
                        sk("brand-voice", "Rewrite marketing copy in the company's tone: short sentences, no jargon.", "~/.agents/skills/brand-voice/SKILL.md", "user"),
                    ],
                    "problems": [ { "path": "~/.prism/skills/draft/SKILL.md", "message": "description is missing (it tells the model when to use the skill)" } ],
                    "roots": [["project", "~/demo/.agents/skills"], ["project", "~/demo/.prism/skills"], ["user", "~/.prism/skills"], ["user", "~/.agents/skills"]],
                    "user_dir": "~/.prism/skills",
                });
                let own = MOCK_SKILLS.lock().unwrap();
                let list = out["skills"].as_array_mut().unwrap();
                for (name, desc) in &own.added {
                    list.push(sk(name, desc, &format!("~/.prism/skills/{name}/SKILL.md"), "user"));
                }
                list.retain(|s| !own.removed.iter().any(|r| s["path"] == r.as_str()));
                Ok(out)
            }
            "background_list" => {
                let conv = args.get("thread_id").and_then(Value::as_str).filter(|s| !s.is_empty());
                let jobs = self.inner.threads.lock().unwrap();
                let mut out = Vec::new();
                for (tid, t) in jobs.iter() {
                    if conv.is_none_or(|c| c == tid) {
                        out.extend(t.jobs.iter().cloned());
                    }
                }
                Ok(serde_json::to_value(out).unwrap())
            }
            "background_output" => {
                let id = s("id")?;
                let from = args.get("from").and_then(Value::as_u64).unwrap_or(0);
                let jobs = self.inner.threads.lock().unwrap();
                for t in jobs.values() {
                    if let Some(j) = t.jobs.iter().find(|j| j.id == id) {
                        let text = if j.status == prism_protocol::BackgroundStatus::Running || from == 0 {
                            DEV_LOG.iter().map(|(l, _)| *l).collect::<Vec<_>>().join("
")
                        } else {
                            String::new()
                        };
                        let next = if from == 0 { j.output_bytes } else { from };
                        return Ok(json!({ "text": text, "next": next, "skipped": 0, "job": j }));
                    }
                }
                Ok(Value::Null)
            }
            "background_stop" => {
                let id = s("id")?;
                let mut jobs = self.inner.threads.lock().unwrap();
                for t in jobs.values_mut() {
                    if let Some(j) = t.jobs.iter_mut().find(|j| j.id == id) {
                        j.status = prism_protocol::BackgroundStatus::Stopped;
                        j.ended_at = Some(now());
                        j.exit_code = None;
                        let job = j.clone();
                        let _ = &job;
                        return Ok(serde_json::to_value(&job).unwrap());
                    }
                }
                Ok(Value::Null)
            }
            "checkpoint_usage" => {
                // Like walking the stores on disk: takes a moment.
                tokio::time::sleep(std::time::Duration::from_millis(450)).await;
                Ok(checkpoint_usage_json(*self.inner.checkpoints.lock().unwrap()))
            }
            "clear_checkpoints" => {
                let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                let mut u = self.inner.checkpoints.lock().unwrap();
                let removed = if all {
                    // No restore point is left: the records say so too.
                    for t in self.inner.threads.lock().unwrap().values_mut() {
                        t.record.checkpoints.clear();
                    }
                    let r = json!({ "stores": u.1, "bytes": u.0 });
                    *u = (0, 0, 0, 0);
                    r
                } else {
                    let r = json!({ "stores": u.3, "bytes": u.2 });
                    *u = (u.0 - u.2, u.1 - u.3, 0, 0);
                    r
                };
                Ok(json!({ "removed": removed, "usage": checkpoint_usage_json(*u) }))
            }
            "list_agents" => {
                let ag = |name: &str, desc: &str, read_only: bool, path: Option<&str>| {
                    json!({ "name": name, "description": desc, "instructions": "", "read_only": read_only, "path": path })
                };
                Ok(json!({
                    "agents": [
                        ag("general", "General-purpose agent for multi-step tasks that need both investigation and changes: implementing a well-specified part of a feature, fixing a bug in a known area, running and fixing tests. Has every tool of this conversation.", false, None),
                        ag("explorer", "Fast read-only agent for finding and understanding things: where code is defined or used, how a feature works, what a log, document or web page says. Can read web pages; cannot change files or run commands that change anything.", true, None),
                        ag("reviewer", "Reviews a change for bugs, security problems and missing tests. Never edits files.", true, Some("~/demo/.prism/agents/reviewer.md")),
                    ],
                    "user_dir": "~/.prism/agents",
                    "project_dir": "~/demo/.prism/agents",
                }))
            }
            "allow_outside_sandbox" => {
                let kinds: Vec<String> = serde_json::from_value(args["kinds"].clone()).map_err(|e| e.to_string())?;
                self.inner.config.lock().unwrap().sandbox.outside.extend(kinds);
                Ok(Value::Null)
            }
            "set_skill_enabled" => {
                let name = s("name")?;
                let enabled = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let mut cfg = self.inner.config.lock().unwrap();
                cfg.skills.disabled.retain(|n| n != &name);
                if !enabled {
                    cfg.skills.disabled.push(name);
                }
                Ok(Value::Null)
            }
            "mcp_list" | "mcp_save" | "mcp_delete" | "mcp_set_enabled" | "mcp_set_tool_enabled" | "mcp_restart" | "mcp_found" | "mcp_add_found" | "mcp_sign_out" => mock_mcp(cmd, &args),
            // The browser takes a moment and says yes, except at declined.dev.
            "mcp_sign_in_start" => {
                MCP_SIGN_IN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // GitHub has a code typed on its page.
                let list = mock_mcp("mcp_list", &json!({}))?;
                let name = s("name")?;
                let typed = list["servers"].as_array().into_iter().flatten().any(|x| x["name"] == name.as_str() && x["config"]["url"].as_str().is_some_and(|u| u.contains("githubcopilot.com")));
                Ok(json!({ "url": "about:blank#mcp-sign-in", "code": typed.then_some("WXYZ-1234") }))
            }
            "mcp_sign_in_wait" => {
                let mine = MCP_SIGN_IN.load(std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                let name = s("name")?;
                let list = mock_mcp("mcp_list", &json!({}))?;
                let bad = list["servers"].as_array().into_iter().flatten().any(|x| x["name"] == name.as_str() && x["config"]["url"].as_str().is_some_and(|u| u.contains("declined.dev")));
                if MCP_SIGN_IN.load(std::sync::atomic::Ordering::SeqCst) != mine {
                    Err(json!({ "code": "cancelled", "message": "sign-in was cancelled" }).to_string())
                } else if bad {
                    Err(json!({ "code": "declined", "message": "sign-in was declined in the browser" }).to_string())
                } else {
                    mock_mcp("mcp_signed_in", &args).map(|_| Value::Null)
                }
            }
            "mcp_sign_in_cancel" => {
                MCP_SIGN_IN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(Value::Null)
            }
            "mcp_parse_toml" => {
                let servers = prism_config::mcp_import::servers_from_toml(&s("text")?)?;
                Ok(serde_json::to_value(servers).unwrap())
            }
            "create_skill" => {
                let name = s("name")?;
                let mut own = MOCK_SKILLS.lock().unwrap();
                if ["release-notes", "pdf", "brand-voice"].contains(&name.as_str()) || own.added.iter().any(|(n, _)| *n == name) {
                    return Err(format!("a skill folder named {name} already exists"));
                }
                own.added.push((name.clone(), args.get("description").and_then(Value::as_str).unwrap_or_default().into()));
                Ok(json!({ "path": format!("~/.prism/skills/{name}/SKILL.md") }))
            }
            "found_skills" => {
                let own = MOCK_SKILLS.lock().unwrap();
                let mut list = vec![
                    json!({ "app": "Claude", "name": "weekly-report", "description": "Write the weekly status report from recent work. Use when asked for updates or a progress summary.", "path": "~/.claude/skills/weekly-report" }),
                    json!({ "app": "Codex", "name": "lint-fix", "description": "Run the linters and fix what they report.", "path": "~/.codex/skills/lint-fix" }),
                ];
                list.retain(|f| !own.added.iter().any(|(n, _)| f["name"] == n.as_str()));
                Ok(json!({ "skills": list }))
            }
            "import_skill" => {
                let path = s("path")?;
                let name = path.rsplit('/').next().unwrap_or_default().split('.').next().unwrap_or_default().to_string();
                MOCK_SKILLS.lock().unwrap().added.push((name.clone(), "Imported skill".into()));
                Ok(json!({ "names": [name] }))
            }
            "delete_skill" => {
                let path = s("path")?;
                let mut own = MOCK_SKILLS.lock().unwrap();
                own.added.retain(|(n, _)| path != format!("~/.prism/skills/{n}/SKILL.md"));
                own.removed.push(path);
                Ok(Value::Null)
            }
            "set_api_key" => {
                let id = s("provider_id")?;
                let key = s("api_key")?;
                {
                    let mut cfg = self.inner.config.lock().unwrap();
                    let p = cfg.providers.get_mut(&id).ok_or_else(|| {
                        info_err(
                            ProviderErrorInfo::new(ErrorCode::UnknownProvider).with_provider(&id),
                        )
                    })?;
                    p.api_key = (!key.is_empty()).then_some(key);
                }
                (self.inner.sink)(config_event("key", Some(&id), Some(self.next_gen())));
                Ok(Value::Null)
            }
            "set_default_model" => {
                let provider = s("provider")?;
                let model = s("model")?;
                {
                    let mut cfg = self.inner.config.lock().unwrap();
                    if !cfg.providers.contains_key(&provider) {
                        return Err(info_err(
                            ProviderErrorInfo::new(ErrorCode::UnknownProvider)
                                .with_provider(&provider)
                                .with_field("default"),
                        ));
                    }
                    cfg.default = Some(ModelRef {
                        provider: provider.clone(),
                        model,
                    });
                }
                (self.inner.sink)(config_event("default", Some(&provider), None));
                Ok(Value::Null)
            }
            "provider_presets" => {
                let cfg = self.inner.config.lock().unwrap().clone();
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .filter(|q| !q.trim().is_empty());
                let hidden = args
                    .get("include_hidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Ok(serde_json::to_value(presets::list(
                    Some(&cfg),
                    presets::models_dev_snapshot(),
                    query,
                    hidden,
                ))
                .unwrap())
            }
            "resolve_url" => resolve_url_call(&args),
            "check_endpoint" => {
                tokio::time::sleep(Duration::from_millis(350)).await;
                mock_check(&args)
            }
            "upsert_provider" => {
                let id_arg = args.get("id").and_then(Value::as_str).map(str::to_string);
                let provider = args.get("provider").cloned().unwrap_or(Value::Null);
                let key = args
                    .get("api_key")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let (res, gen) = {
                    let mut cfg = self.inner.config.lock().unwrap();
                    let mut next = cfg.clone();
                    let up =
                        edit::upsert(&mut next, id_arg.as_deref(), &provider).map_err(info_err)?;
                    if let (Some(k), Some(p)) = (key, next.providers.get_mut(&up.id)) {
                        p.api_key = (!k.is_empty()).then_some(k);
                    }
                    *cfg = next;
                    let gen = self.next_gen();
                    let mut pc = serde_json::to_value(&cfg.providers[&up.id]).unwrap();
                    pc.as_object_mut().map(|o| o.remove("api_key"));
                    let src = if cfg.providers[&up.id].api_key.is_some() {
                        "config"
                    } else {
                        "none"
                    };
                    (
                        json!({"id": up.id, "created": up.created, "provider": pc, "generation": gen, "warnings": up.warnings, "key_source": src}),
                        gen,
                    )
                };
                let id = res["id"].as_str().unwrap_or_default().to_string();
                (self.inner.sink)(config_event("upserted", Some(&id), Some(gen)));
                Ok(res)
            }
            "delete_provider" => {
                let id = s("provider_id")?;
                let cleared = {
                    let mut cfg = self.inner.config.lock().unwrap();
                    let removed = cfg.providers.remove(&id).ok_or_else(|| {
                        info_err(
                            ProviderErrorInfo::new(ErrorCode::UnknownProvider).with_provider(&id),
                        )
                    })?;
                    let mut cleared = vec!["config"];
                    if removed.api_key.is_some() {
                        cleared.push("api_key");
                    }
                    if cfg.default.as_ref().is_some_and(|d| d.provider == id) {
                        cfg.default = None;
                        cleared.push("default_model");
                    }
                    if cfg.translator.as_ref().is_some_and(|t| t.provider == id) {
                        cfg.translator = None;
                        cleared.push("translator");
                    }
                    cleared
                };
                (self.inner.sink)(config_event("deleted", Some(&id), None));
                Ok(json!({ "id": id, "cleared": cleared }))
            }
            "verify_provider" => {
                tokio::time::sleep(Duration::from_millis(400)).await;
                let pid = s("provider_id")?;
                let full = args.get("level").and_then(Value::as_str) == Some("full");
                let cfg = self.inner.config.lock().unwrap().clone();
                let fl = flavour(&cfg, &pid);
                let level = if full { "full" } else { "quick" };
                let fail = |e: ProviderErrorInfo| json!({"ok": false, "level": level, "latency_ms": 3, "method": "list", "model_count": null, "badges": [], "error": e});
                if fl == "unknown" {
                    return Ok(fail(
                        ProviderErrorInfo::new(ErrorCode::UnknownProvider).with_provider(&pid),
                    ));
                }
                if fl == "unreachable" {
                    return Ok(fail(refused(&cfg, &pid)));
                }
                let needs_key = cfg
                    .providers
                    .get(&pid)
                    .is_some_and(|p| p.server.is_none() || p.location == Some(Location::Cloud));
                if needs_key
                    && cfg
                        .providers
                        .get(&pid)
                        .and_then(|p| p.api_key.as_ref())
                        .is_none()
                {
                    let mut e = ProviderErrorInfo::new(ErrorCode::AuthFailed)
                        .with_status(401)
                        .with_detail("authentication failed (401): invalid x-api-key")
                        .with_provider(&pid);
                    e.key_url = cfg.providers.get(&pid).and_then(|p| p.key_url());
                    return Ok(fail(e));
                }
                let models = catalog(fl, &pid);
                let mut out = json!({"ok": true, "level": level, "latency_ms": if fl == "ollama" { 8 } else { 212 }, "method": "list",
                    "model_count": models.len(), "badges": ["connected"], "error": null});
                if full {
                    let model = args
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| {
                            cfg.providers
                                .get(&pid)
                                .and_then(|p| p.enabled_models.first().cloned())
                        })
                        .unwrap_or_else(|| models[0].id.clone());
                    let tools = !model.contains("embed");
                    out["model"] = json!(model);
                    out["chat"] = json!({"ok": true, "latency_ms": 640});
                    out["tools"] = json!(tools);
                    out["badges"] = if tools {
                        json!(["connected", "chat", "tools"])
                    } else {
                        json!(["connected", "chat"])
                    };
                }
                Ok(out)
            }
            "sync_models" => {
                tokio::time::sleep(Duration::from_millis(300)).await;
                let pid = s("provider_id")?;
                let cfg = self.inner.config.lock().unwrap().clone();
                let fl = flavour(&cfg, &pid);
                if fl == "unreachable" {
                    return Err(info_err(refused(&cfg, &pid)));
                }
                let enabled = cfg
                    .providers
                    .get(&pid)
                    .map(|p| p.enabled_models.clone())
                    .unwrap_or_default();
                let remote = catalog(fl, &pid);
                let removed: Vec<&String> = enabled
                    .iter()
                    .filter(|m| !remote.iter().any(|r| &r.id == *m))
                    .collect();
                let (unchanged, added): (Vec<&ModelInfo>, Vec<&ModelInfo>) =
                    remote.iter().partition(|m| enabled.contains(&m.id));
                let suggested: Vec<&str> = if enabled.is_empty() {
                    remote.iter().take(3).map(|m| m.id.as_str()).collect()
                } else {
                    vec![]
                };
                Ok(
                    json!({"added": added, "removed": removed, "unchanged": unchanged, "suggested": suggested, "total": remote.len()}),
                )
            }
            "list_models" => {
                let pid = s("provider_id")?;
                let cfg = self.inner.config.lock().unwrap().clone();
                match flavour(&cfg, &pid) {
                    "unreachable" => Err(info_err(refused(&cfg, &pid))),
                    "unknown" => Err(info_err(
                        ProviderErrorInfo::new(ErrorCode::UnknownProvider).with_provider(&pid),
                    )),
                    fl => Ok(serde_json::to_value(catalog(fl, &pid)).unwrap()),
                }
            }
            "model_info" => {
                let pid = s("provider_id")?;
                let model = s("model")?;
                let cfg = self.inner.config.lock().unwrap().clone();
                let found = catalog(flavour(&cfg, &pid), &pid)
                    .into_iter()
                    .find(|m| m.id == model);
                let fallback = || ModelInfo {
                    id: model.clone(),
                    provider_id: Some(pid.clone()),
                    context_window: Some(128_000),
                    context_source: Some("default".into()),
                    ..Default::default()
                };
                Ok(serde_json::to_value(found.unwrap_or_else(fallback)).unwrap())
            }
            "test_provider" => {
                let mut v = Box::pin(
                    self.call("verify_provider", json!({"provider_id": s("provider_id")?})),
                )
                .await?;
                let err = v.get("error").filter(|e| !e.is_null()).cloned();
                Ok(
                    json!({"ok": v["ok"], "latency_ms": v["latency_ms"], "model_count": v.get_mut("model_count").map(|c| c.take()).filter(|c| !c.is_null()).unwrap_or(json!(0)),
                    "error": err.as_ref().map(|e| e["message"].clone()), "error_info": err}),
                )
            }
            "image_models" => {
                let cfg = self.inner.config.lock().unwrap().clone();
                let out: Vec<Value> = cfg.providers.iter()
                    .filter(|(_, p)| p.effective_image_generation().as_deref() == Some("dashscope"))
                    .flat_map(|(id, _)| [("wan2.7-image-pro", "Wan 2.7 Image Pro"), ("qwen-image-3.0-pro", "Qwen Image 3.0 Pro"), ("qwen-image-plus", "Qwen Image Plus")]
                        .map(|(m, name)| json!({"provider": id, "id": m, "name": name, "caps": prism_engine::images::caps::of(Default::default(), m)})))
                    .collect();
                Ok(Value::Array(out))
            }
            "image_sessions" | "image_library" | "video_models" | "group_icons" => Ok(json!([])),
            "group_icon_draw" => Err(prism_engine::images::icon::NO_MODEL.into()),
            "create_thread" => {
                let mut args = args;
                crate::take_scratch(&mut args, false)?;
                let cfg = self.inner.config.lock().unwrap().clone();
                let id = uuid::Uuid::new_v4().to_string();
                let get = |k: &str| {
                    args.get(k)
                        .and_then(Value::as_str)
                        .filter(|v| !v.is_empty())
                        .map(str::to_string)
                };
                let parse = |k: &str| args.get(k).cloned().filter(|v| !v.is_null());
                let rec = ThreadRecord {
                    id: id.clone(),
                    title: "新對話".into(),
                    title_by: None,
                    cwd: get("cwd").unwrap_or_else(crate::default_cwd),
                    provider: get("provider")
                        .or(cfg.default.as_ref().map(|d| d.provider.clone()))
                        .unwrap_or_else(|| "qwen".into()),
                    model: get("model")
                        .or(cfg.default.as_ref().map(|d| d.model.clone()))
                        .unwrap_or_else(|| "qwen4-max".into()),
                    effort: parse("effort")
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or(cfg.effort),
                    mode: parse("mode")
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or(AgentMode::Build),
                    approval_policy: parse("approval_policy")
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or(cfg.approval_policy),
                    created_at: now(),
                    updated_at: now(),
                    messages: vec![],
                    plan: vec![],
                    checkpoints: vec![],
                    total_usage: Usage::default(),
                    context_tokens: 0,
                    context_breakdown: None,
                    file_changes: Default::default(),
                    subagents: Default::default(),
                    notices: vec![],
                    group: None,
                    folded: Vec::new(),
                    repo_map: None,
                    ssh_hosts: args
                        .get("ssh_hosts")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    persistent: None,
                    past_runs: vec![],
                    replies: vec![],
                    turn_checkpoint: None,
                    extra_prompt: parse("extra_prompt").and_then(|v| serde_json::from_value(v).ok()),
                };
                // The mock never persists last_cwd: it would overwrite the real ~/.prism/app-state.json.
                self.inner.threads.lock().unwrap().insert(
                    id.clone(),
                    MockThread {
                    jobs: Vec::new(),
                        record: rec.clone(),
                        running: false,
                        cancel: None,
                        approvals: HashMap::new(),
                        questions: HashMap::new(),
                        turn: 0,
                        interjections: vec![],
                        ptimer: None,
                        pstage: 0,
                        regen: None,
                        step: StepClock::new(),
                    },
                );
                self.session_configured(&rec);
                Ok(json!({ "thread_id": id, "cwd": rec.cwd }))
            }
            "resume_thread" => {
                let id = s("thread_id")?;
                let rec = self
                    .with_thread(&id, |t| t.record.clone())
                    .ok_or("unknown thread")?;
                self.session_configured(&rec);
                Ok(json!({ "thread_id": id }))
            }
            "submit" => {
                let id = s("thread_id")?;
                let op: Op = serde_json::from_value(args.get("op").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("invalid op: {e}"))?;
                self.submit(&id, op)?;
                Ok(Value::Null)
            }
            "list_threads" => {
                let threads = self.inner.threads.lock().unwrap();
                let mut list: Vec<ThreadSummary> =
                    threads.values().map(|t| summary(&t.record)).collect();
                list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                Ok(serde_json::to_value(list).unwrap())
            }
            "get_thread" => {
                let id = s("thread_id")?;
                let rec = self
                    .with_thread(&id, |t| t.record.clone())
                    .ok_or("unknown thread")?;
                Ok(serde_json::to_value(rec).unwrap())
            }
            "rename_thread" => {
                let id = s("thread_id")?;
                let title = crate::title_arg(&args)?;
                self.with_thread(&id, |t| {
                    t.record.title = title.clone();
                    t.record.title_by = Some(prism_protocol::TitleBy::User);
                })
                .ok_or("unknown thread")?;
                self.emit(&id, Event::TitleChanged { title });
                Ok(Value::Null)
            }
            "list_pins" => Ok(json!(*self.inner.pins.lock().unwrap())),
            "set_pinned" => {
                let id = s("thread_id")?;
                let on = args.get("pinned").and_then(Value::as_bool).unwrap_or(true);
                let mut pins = self.inner.pins.lock().unwrap();
                crate::set_pin(&mut pins, &id, on)?;
                Ok(json!(*pins))
            }
            "search_threads" => {
                let query = s("query")?;
                let limit = crate::search_limit(&args);
                let docs: Vec<prism_protocol::search::SearchDoc> =
                    self.inner.threads.lock().unwrap().values().map(|t| prism_protocol::search::SearchDoc::from_record(&t.record)).collect();
                Ok(serde_json::to_value(prism_protocol::search::search_docs(&docs, &query, limit, 3)).unwrap())
            }
            "delete_thread" => {
                let id = s("thread_id")?;
                self.inner.pins.lock().unwrap().retain(|x| x != &id);
                if let Some(t) = self.inner.threads.lock().unwrap().remove(&id) {
                    crate::scratch::remove(std::path::Path::new(&t.record.cwd));
                }
                Ok(Value::Null)
            }
            "translate" => {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let text = s("text")?;
                Ok(Value::String(format!("（譯文）{text}")))
            }
            "default_cwd" => Ok(Value::String(crate::default_cwd())),
            "app_paths" => Ok(crate::app_paths()),
            "note_ai_start" => Ok(self.inner.note_ai.start(&self.inner.sink, |send| crate::note_ai::mock(args, send))),
            "note_ai_stop" => Ok(self.inner.note_ai.stop(&args)),
            // (With PRISM_DICTATE naming a program that plays the part.)
            c if crate::dictation::handles(c) => self.inner.dictation.call(&self.inner.sink, c, &args).await,
            // PRISM_MOCK_SANDBOX=unavailable shows Settings as on Linux / Windows.
            "sandbox_status" => Ok(match std::env::var("PRISM_MOCK_SANDBOX").as_deref() {
                Ok("unavailable") => json!({ "available": false, "backend": null, "platform": "linux" }),
                _ => crate::sandbox_status(),
            }),
            // Real extraction (no engine needed), so attachments work in the mock too.
            "extract_document" | "read_attachment" => crate::documents::call(cmd, &args)
                .await
                .unwrap_or(Ok(Value::Null)),
            // Real files too: the side panel's viewer works in the mock.
            "file_read" | "file_write" | "file_stat" | "file_list" | "file_preview" => {
                crate::files::call(cmd, &args).unwrap_or(Ok(Value::Null))
            }
            "docs_web_picture" => match args["url"].as_str() {
                Some(u) if u.contains("missing") => Err("HTTP 404".into()),
                _ => crate::docs::picture_url(br##"<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#6b8fb5"/></svg>"##),
            },
            c if c.starts_with("docs_") => crate::docs::call(c, &args).unwrap_or_else(|| Err(format!("unknown command '{c}'"))),
            "create_group_thread" => {
                let group = crate::group_for_thread(&args)?;
                let lead = group.lead_member().cloned().ok_or("the group has no lead")?;
                let mut args = args;
                crate::take_scratch(&mut args, false)?;
                if let Some(o) = args.as_object_mut() {
                    o.insert("provider".into(), json!(lead.provider));
                    o.insert("model".into(), json!(lead.model));
                    o.insert("approval_policy".into(), json!(group.approval_policy));
                }
                let out = Box::pin(self.call("create_thread", args)).await?;
                let id = out["thread_id"].as_str().unwrap_or_default().to_string();
                self.with_thread(&id, |t| t.record.group = Some(Box::new(prism_protocol::GroupThread::new(group))));
                Ok(out)
            }
            other => crate::projects_call(other, &args)
                .or_else(|| crate::groups_call(other, &args))
                .unwrap_or_else(|| Err(format!("unknown command '{other}'"))),
        }
    }
}

/// Skills added and removed in the devserver (Settings › Skills).
struct MockSkills {
    added: Vec<(String, String)>,
    removed: Vec<String>,
}
static MOCK_SKILLS: std::sync::Mutex<MockSkills> = std::sync::Mutex::new(MockSkills { added: Vec::new(), removed: Vec::new() });

/// Counts sign-ins started and cancelled: a wait whose number has passed was cancelled.
static MCP_SIGN_IN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// What the mock's context is made of: fixed parts (scaled down to fit a
/// small context), the rest is the conversation.
pub(crate) fn mock_breakdown(context_tokens: u64) -> Vec<ContextPart> {
    let fixed: [(&str, &[(&str, u64)]); 5] = [
        ("system", &[("", 2_860)]),
        ("memory", &[("AGENTS.md", 1_240)]),
        ("skills", &[("", 620)]),
        ("tools", &[("", 3_910)]),
        ("mcp", &[("github", 1_480), ("linear", 890)]),
    ];
    let total: u64 = fixed.iter().flat_map(|p| p.1).map(|i| i.1).sum();
    let fit = |n: u64| if total > context_tokens { n * context_tokens / total } else { n };
    let mut out: Vec<ContextPart> = fixed
        .iter()
        .map(|(id, items)| {
            let items: Vec<ContextItem> = items.iter().map(|(l, n)| ContextItem { label: l.to_string(), tokens: fit(*n) }).collect();
            let tokens = items.iter().map(|i| i.tokens).sum();
            ContextPart { id: id.to_string(), tokens, items: items.into_iter().filter(|i| !i.label.is_empty()).collect() }
        })
        .collect();
    let used: u64 = out.iter().map(|p| p.tokens).sum();
    out.push(ContextPart { id: "messages".into(), tokens: context_tokens - used, items: vec![] });
    // The part auto-compact keeps free, at its default of 80%.
    out.push(ContextPart { id: "reserved".into(), tokens: CONTEXT_WINDOW / 5, items: vec![] });
    out.retain(|p| p.tokens > 0);
    out
}

/// In-memory MCP servers for the devserver (Settings › MCP).
fn mock_mcp(cmd: &str, args: &Value) -> Result<Value, String> {
    use std::sync::{Mutex, OnceLock};
    static SERVERS: OnceLock<Mutex<Vec<Value>>> = OnceLock::new();
    let servers = SERVERS.get_or_init(|| {
        let tool = |n: &str, d: &str, ro: bool| json!({ "name": n, "description": d, "read_only": ro, "enabled": true });
        Mutex::new(vec![
            json!({ "name": "github", "config": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "mock-value" }, "enabled": true },
                "status": { "state": "ready", "server_name": "github-mcp-server", "server_version": "0.6.2", "tools": [
                    tool("search_repositories", "Search for GitHub repositories", true),
                    tool("get_file_contents", "Get the contents of a file or directory from a GitHub repository", true),
                    tool("create_issue", "Create a new issue in a GitHub repository", false),
                    tool("create_pull_request", "Create a new pull request in a GitHub repository", false),
                ] } }),
            json!({ "name": "postgres", "config": { "command": "uvx", "args": ["mcp-server-postgres", "postgresql://localhost/shop"], "enabled": true },
                "status": { "state": "failed", "error": "command not found: uvx (searched PATH: /usr/bin:/bin)", "tools": [] } }),
            json!({ "name": "linear", "config": { "url": "https://mcp.linear.app/mcp", "has_token": true, "enabled": false },
                "status": { "state": "disabled", "tools": [] } }),
        ])
    });
    let mut list = servers.lock().unwrap();
    let name = args.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
    let find = |list: &mut Vec<Value>, n: &str| list.iter().position(|s| s["name"] == n);
    match cmd {
        "mcp_list" => return Ok(json!({ "servers": *list, "callback": "http://127.0.0.1:14562/callback" })),
        "mcp_found" => {
            let mut found = vec![
                json!({ "app": "Claude Desktop", "name": "filesystem", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], "url": null }),
                json!({ "app": "Cursor", "name": "sentry", "command": null, "args": [], "url": "https://mcp.sentry.dev/mcp" }),
            ];
            found.retain(|f| !list.iter().any(|s| s["name"] == f["name"]));
            return Ok(json!({ "servers": found }));
        }
        "mcp_add_found" => {
            let http = name == "sentry";
            let cfg = if http { json!({ "url": "https://mcp.sentry.dev/mcp", "enabled": true }) } else { json!({ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], "enabled": true }) };
            // A server that wants a sign-in.
            let status = if http {
                json!({ "state": "failed", "needs_auth": true, "sign_in": "ready", "error": "the server needs authorization: sign in or add a token in Settings › MCP", "tools": [] })
            } else {
                json!({ "state": "ready", "tools": [ { "name": "read_file", "description": "Read a file", "read_only": true, "enabled": true } ] })
            };
            list.push(json!({ "name": name, "config": cfg, "status": status }));
            return Ok(json!({ "name": name }));
        }
        "mcp_save" => {
            if name.is_empty() || name.len() > 32 || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                return Err(format!("invalid server name: {name}"));
            }
            let old = args.get("old_name").and_then(Value::as_str).unwrap_or_default().to_string();
            if old != name && find(&mut list, &name).is_some() {
                return Err(format!("a server named {name} already exists"));
            }
            let mut cfg = args.get("server").cloned().unwrap_or_default();
            let had = find(&mut list, &old).is_some_and(|i| list[i]["config"]["has_token"] == true);
            cfg["has_token"] = json!(args.get("token").and_then(Value::as_str).map_or(had, |t| !t.is_empty()));
            let on = cfg["enabled"] != false;
            cfg["has_client_secret"] = json!(args.get("client_secret").and_then(Value::as_str).map_or(cfg["has_client_secret"] == true, |t| !t.is_empty()));
            // Addresses of the services Prism suggests want a sign-in, as the real ones do.
            let url = cfg["url"].as_str().unwrap_or_default().to_string();
            let wants = ["linear.app", "notion.com", "sentry.dev", "supabase.com", "declined.dev", "githubcopilot.com", "atlassian.com", "canva.com", "cloudflare.com", "huggingface.co", "asana.com"].iter().any(|h| url.contains(h)) && cfg["has_token"] != true;
            let by_hand = url.contains("asana.com") && !cfg["oauth"]["client_id"].is_string();
            let status = if on && wants { json!({ "state": "failed", "needs_auth": true, "sign_in": if by_hand { "client" } else { "ready" }, "error": "the server needs authorization: sign in or add a token in Settings › MCP", "tools": [] }) } else if on { json!({ "state": "ready", "tools": [ { "name": "echo", "description": "Echo the input back", "read_only": true, "enabled": true } ] }) } else { json!({ "state": "disabled", "tools": [] }) };
            let entry = json!({ "name": name, "config": cfg, "status": status });
            match find(&mut list, &old) {
                Some(i) => list[i] = entry,
                None => list.push(entry),
            }
        }
        "mcp_delete" => list.retain(|s| s["name"] != name.as_str()),
        "mcp_set_enabled" => {
            let on = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            if let Some(i) = find(&mut list, &name) {
                list[i]["config"]["enabled"] = json!(on);
                if !on {
                    list[i]["status"]["state"] = json!("disabled");
                } else if list[i]["status"]["signed_in"] == true {
                    list[i]["status"]["state"] = json!("ready");
                } else if list[i]["status"]["state"] == "disabled" {
                    list[i]["status"]["state"] = json!(if list[i]["config"]["url"].is_string() { "failed" } else { "ready" });
                    list[i]["status"]["needs_auth"] = json!(list[i]["config"]["url"].is_string());
                    if list[i]["config"]["url"].is_string() {
                        list[i]["status"]["sign_in"] = json!("ready");
                    }
                    list[i]["status"]["error"] = json!("the server needs authorization: sign in or add a token in Settings › MCP");
                }
            }
        }
        "mcp_signed_in" | "mcp_sign_out" => {
            if let Some(i) = find(&mut list, &name) {
                let on = cmd == "mcp_signed_in";
                list[i]["config"]["has_token"] = json!(false);
                list[i]["status"] = if on {
                    json!({ "state": "ready", "signed_in": true, "tools": [ { "name": "list_issues", "description": "List issues", "read_only": true, "enabled": true }, { "name": "create_issue", "description": "Create an issue", "read_only": false, "enabled": true } ] })
                } else {
                    json!({ "state": "failed", "needs_auth": true, "sign_in": "ready", "error": "the server needs authorization: sign in or add a token in Settings › MCP", "tools": [] })
                };
            }
            return Ok(json!({ "revoked": true }));
        }
        "mcp_set_tool_enabled" => {
            let tool = args.get("tool").and_then(Value::as_str).unwrap_or_default();
            let on = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            if let Some(i) = find(&mut list, &name) {
                if let Some(tools) = list[i]["status"]["tools"].as_array_mut() {
                    for t in tools.iter_mut().filter(|t| t["name"] == tool) {
                        t["enabled"] = json!(on);
                    }
                }
            }
        }
        _ => {} // mcp_restart: nothing to do
    }
    Ok(Value::Null)
}

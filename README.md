# Prism（暫名）

把 Obsidian Prism 從 Antigravity 拔離的獨立桌面 App，配上自己用 Rust 寫的 agent 引擎。
計畫書：`../Prism 獨立 App 計畫書.md`。授權 GPL-3.0-only（繼承 Obsidian Prism，見 `THIRD_PARTY_NOTICES.md`）。

## 結構

```text
crates/protocol   引擎 ↔ 介面的型別：Message/Part、ModelRequest、StreamEvent、Op、Event、ThreadRecord
crates/config     ~/.prism/config.toml、provider 設定、keyring 金鑰
crates/engine     引擎本體
  provider/       OpenAI 相容、Anthropic、Gemini、OpenAI Responses、Models.dev 目錄
  agent/          Thread（一個對話一個 tokio task）、agent 迴圈、取消、插話、步數上限、build/plan
  tools/          Tool trait、註冊表、read_file/list_dir/grep/write_file/apply_patch/shell/update_plan
  policy/         三級權限、工作區限制、指令白名單/黑名單
  context/        token 計量、自動壓縮、AGENTS.md
  store/          對話紀錄（JSON）、檢查點（隱藏 git）
crates/cli        `prism` 命令列（REPL / exec）
crates/bridge     介面橋接（Tauri 與 dev server 共用）+ `prism-devserver`
app/src-tauri     Tauri 2 外殼
app/ui            Prism 介面（純 ES modules，無打包器）
docs/BRIDGE.md    介面 ↔ 引擎呼叫協定
```

## 執行

```bash
source ~/.cargo/env
# 設定 provider（範例：DashScope OpenAI 相容端點）
cat >> ~/.prism/config.toml <<'EOF'
default_provider = "qwen"
default_model = "qwen4-max"
[providers.qwen]
kind = "openai_compat"
base_url = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
EOF
cargo run -p prism-cli -- config set-key qwen      # 從 stdin 讀金鑰存進系統金鑰圈

cargo run -p prism-cli                              # 終端機 REPL
cargo run -p prism-cli -- exec "讀專案並修好測試"     # 單次任務
cargo run -p prism-bridge --bin prism-devserver     # 瀏覽器版 http://127.0.0.1:7878/（加 --mock 用假事件）
cd app && npm install && npx tauri dev               # 桌面 App（或 npx tauri build --debug）
```

金鑰解析順序：`api_key_env` 環境變數 → 系統金鑰圈 → 設定檔明文 `api_key`（不建議）。

## 測試

```bash
cargo test --workspace                                   # 136 個測試
cargo run -p prism-engine --example provider_smoke       # 真實端點冒煙測試（需設定 qwen / qwen-anthropic）
PRISM_SELFTEST=/tmp/ws PRISM_SELFTEST_OUT=/tmp/r.json \
  target/debug/bundle/macos/Prism.app/Contents/MacOS/prism-app   # 桌面 App IPC 自我測試（跑一輪真實 agent 對話後退出）
```

## 與計畫書里程碑對照（2026-11-28）

| 階段 | 狀態 |
| --- | --- |
| M0 引擎骨架 | ✅ 完成。qwen4-max 透過 OpenAI 相容與 Anthropic 兩種端點都能讀專案、改檔、跑測試。Ollama 沒有在本機實測（同屬 OpenAI 相容轉接） |
| M1 桌面 App 雛形 | ✅ 對話畫面、思考區塊、工具卡片、確認對話框、Provider 設定頁、左側欄、檢查點時間軸 |
| M2 Prism 功能回歸 | ✅ 大部分完成：context 計量條、推理滑桿、元素週期表模型選單（2D 版）、費用、思考翻譯、小夥伴、apply_patch/grep/update_plan、對話保存與載入 |
| M3 可靠與安全 | 🟡 部分完成：自動壓縮、檢查點與還原、三級權限、指令規則、Gemini/Responses 轉接（只做 fixture 測試，沒有實際金鑰驗證） |
| M4 進階 | ⬜ 未開始：系統沙盒、MCP、repo map、子 agent、安裝檔與自動更新 |

## 已知缺口

- Gemini、OpenAI Responses 轉接未用真實金鑰驗證；OpenRouter/DeepSeek 的推理參數對應未驗證
- 圖片附件 UI 未做；原 Prism 的 3D 選單/鍵盤以較輕的 2D 週期表取代
- token 數用估算（未接 tiktoken-rs），實際以 API 回傳 usage 為準
- shell 在 Windows 只殺直接子行程；系統沙盒尚未實作
- 檢查點用 `git` CLI 的影子倉庫（非 `gix`），需要 PATH 上有 git
- 待決定：正式 App 名稱、主要開發平台

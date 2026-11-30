# Front-end bridge contract

The UI talks to the engine through **one call function and one event channel**,
identical over both transports:

| Transport | Call | Events |
| --- | --- | --- |
| Tauri (desktop app) | `invoke('prism_call', { cmd, args })` → `Promise<result>` | `listen('prism://event', e => e.payload)` |
| Dev server (browser, `prism-devserver`, ws://127.0.0.1:7878/ws) | send `{"id":1,"cmd":"...","args":{...}}` → recv `{"id":1,"ok":<result>}` or `{"id":1,"err":"msg"}` | recv `{"event":<payload>}` |

The JS side wraps this as `window.prism.call(cmd, args)` / `window.prism.on(fn)`
(`app/ui/js/transport.js`) and auto-selects Tauri when `window.__TAURI__` exists.

Event payload: `{ "thread_id": "<id>", "event": <prism_protocol::Event JSON> }`.

All Rust logic lives in `crates/bridge` (`Bridge::call(cmd, args) -> Result<Value>` +
event fan-out); `app/src-tauri` and the dev server are thin wrappers.

## Commands

| cmd | args | result |
| --- | --- | --- |
| `get_config` | – | `Config` JSON (plaintext `api_key` fields blanked; adds `has_key: {provider_id: bool}`) |
| `save_config` | `{ config }` | `null` (keeps existing plaintext keys if blank) |
| `set_api_key` | `{ provider_id, api_key }` | `null` (stored in OS keyring) |
| `list_models` | `{ provider_id }` | `ModelInfo[]` |
| `model_info` | `{ provider_id, model }` | `ModelInfo \| null` |
| `test_provider` | `{ provider_id }` | `ProviderTestResult` |
| `create_thread` | `ThreadOptions` (`cwd`, optional `provider`,`model`,`effort`,`mode`,`approval_policy`) | `{ thread_id }` (events start flowing) |
| `resume_thread` | `{ thread_id }` | `{ thread_id }` |
| `submit` | `{ thread_id, op }` (`op` = `prism_protocol::Op` JSON) | `null` |
| `list_threads` | – | `ThreadSummary[]` |
| `get_thread` | `{ thread_id }` | `ThreadRecord` |
| `delete_thread` | `{ thread_id }` | `null` |
| `translate` | `{ text, target_language }` | `string` |
| `default_cwd` | – | `string` (home dir or last used folder) |

Tauri-only extras: `pick_folder` → `string|null` (native dialog).

## Provider base_url convention

- `openai_compat`: base URL **including** `/v1` (adapter appends `/chat/completions`, `/models`).
- `openai_responses`: base URL including `/v1` (adapter appends `/responses`).
- `anthropic`: base URL **without** `/v1` (adapter appends `/v1/messages`, `/v1/models`).
  Sends both `x-api-key` and `Authorization: Bearer` headers.
- `gemini`: e.g. `https://generativelanguage.googleapis.com/v1beta` (adapter appends `/models/{model}:streamGenerateContent?alt=sse`).

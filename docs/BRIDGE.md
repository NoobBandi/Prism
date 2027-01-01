# Front-end bridge contract (v0.2)

The UI talks to the engine through **one call function and one event channel**,
identical over both transports:

| Transport | Call | Events |
| --- | --- | --- |
| Tauri (desktop app) | `invoke('prism_call', { cmd, args })` → `Promise<result>` | `listen('prism://event', e => e.payload)` |
| Dev server (browser, `prism-devserver`, ws://127.0.0.1:7878/ws) | send `{"id":1,"cmd":"...","args":{...}}` → recv `{"id":1,"ok":<result>}` or `{"id":1,"err":"msg"}` | recv `{"event":<payload>}` |

The JS side wraps this as `window.prism.call(cmd, args)` / `window.prism.on(fn)`
(`app/ui/js/transport.js`) and auto-selects Tauri when `window.__TAURI__` exists.

All Rust logic lives in `crates/bridge` (`Bridge::call(cmd, args) -> Result<Value, String>`
plus event fan-out); `app/src-tauri` and the dev server are thin wrappers.
`prism-devserver --mock` serves the same commands from `crates/bridge/src/mock.rs`
with fake data (see [Mock data](#mock-data)).

## Errors

A failed call rejects with a **string**. Provider and config commands (marked
**E** below) reject with a JSON-encoded [`ProviderErrorInfo`](#providererrorinfo);
the others with plain text. Parse defensively:

```js
function parseErr(e) {
  try { const v = JSON.parse(e); if (v && v.code) return v; } catch {}
  return { code: 'other', message: String(e) };
}
```

Commands that *test* something (`check_endpoint`, `verify_provider`,
`test_provider`) do not reject on a provider failure: the result carries
`error: ProviderErrorInfo | null`.

### ProviderErrorInfo

```jsonc
{
  "code": "connection_refused",      // stable, see table; localise by code
  "message": "Could not connect: …", // short English fallback
  "detail": "network error: …",      // raw error, for a "details" disclosure (optional)
  "status": 404,                      // HTTP status (optional)
  "retry_after_secs": 20,             // rate_limited (optional)
  "suggested_url": "https://…/v1",    // not_found: base URL worth trying (optional)
  "key_url": "https://…/api-keys",    // auth_failed / needs_key: where to get a key (optional)
  "provider": "ollama-2",             // provider id (optional)
  "location": "lan",                  // self-hosted: local | lan | cloud (optional)
  "server": "ollama",                 // self-hosted server type (optional)
  "field": "base_url",                // validation: offending field (`host`, `default`, `vars.resource`…)
  "models": ["…"]                     // model_not_found: what the provider offers (optional)
}
```

| code | meaning / next step |
| --- | --- |
| `auth_failed` | 401/403 with a key: key wrong or lacks permission → `key_url` |
| `needs_key` | server is up but wants a key (401/403 without one) → show the key field |
| `missing_key` | no key configured for a provider that needs one |
| `not_found` | 404/405 on the API path → `suggested_url` (toggles `/v1`) |
| `model_not_found` | provider does not serve the model → `models` |
| `rate_limited` | 429 → `retry_after_secs` |
| `insufficient_credit` | 402, or a body saying the account is out of credit / quota (Anthropic "credit balance is too low", OpenAI `insufficient_quota`); never retried |
| `connection_refused` | server not running / not listening on the network (LAN: `OLLAMA_HOST=0.0.0.0`) |
| `timeout` | no answer in time (12 s for listings; server may be loading a model) |
| `dns_failed` | host name not found |
| `tls_failed` | TLS/certificate problem, often http↔https mix-up |
| `network` | other transport error |
| `server_error` | 5xx |
| `bad_request` | other 4xx |
| `context_length_exceeded` | prompt too long for the model |
| `bad_response` | unexpected response body (wrong server type / path) |
| `invalid_url` | URL / host could not be parsed (`field`) |
| `invalid_config` | validation failed (`field`, `detail`) |
| `unknown_provider` | provider id not in config |
| `provider_deleted` | the provider of a running conversation was deleted (thread event only) |
| `keyring_failed` | OS keychain read/write failed; nothing was saved |
| `unsupported` | feature not available for this provider (image generation) |
| `other` | anything else |

## Events

Payload: `{ "thread_id": "<id>" | null, "event": {...} }`.

- **Thread events** (`thread_id` set): `prism_protocol::Event` JSON (`type` tag,
  snake_case). v0.2 changes:
  - `{"type":"error","message":"…","error":ProviderErrorInfo?}`: `error` is present
    for provider failures (plain-language code; `message` keeps the raw text).
    `error.code == "provider_deleted"` means the conversation's provider is gone:
    offer the model picker.
  - `{"type":"provider_updated","provider":"p","generation":7}`: the thread
    noticed changed provider settings and rebuilt its connection before the next
    request. Show a one-line notice ("Provider settings updated").
  - `{"type":"background","job":BackgroundJob}`: a background process started,
    printed its address, ended or was stopped. `job`: `{id, command, cwd, pid,
    status: "running"|"exited"|"stopped"|"failed", exit_code, started_at,
    ended_at?, url?, tail: [last lines], output_bytes, call_id, by_subagent}`.
    Its output is read with `background_output`.
  - `{"type":"subagent","call_id":"c7","event":Event}`: something the subagent
    started by `spawn_agent` call `c7` did — `event` is one of the subagent's
    own events (`session_configured`, `text_delta`, `tool_call_begin`,
    `file_changes`, `token_usage`, `turn_complete` …). The `spawn_agent` call's
    own `tool_call_end` carries the subagent's report.
  - `token_usage` may carry `"reply":{first_token_ms, first_text_ms, total_ms,
    input_tokens, output_tokens, tokens_per_sec, tool_calls, continuations}`:
    the request finished an assistant reply (one model response, its
    automatic continuations merged in). The same numbers are kept on the
    message (`Message.stats`) in `get_thread`. `session_configured` carries the
    conversation's `extra_prompt` pick (absent: the model's own).
  - `token_usage` may carry `"breakdown":[{id, tokens, items?:[{label,
    tokens}]}]`: what fills the context window. Ids, in this order, only those
    above 0: `system` (Prism's instructions), `memory` (`AGENTS.md` and project
    instructions, an item each), `skills` (the skills list), `tools` (built-in
    tool definitions), `mcp` (MCP tool definitions, an item per server),
    `messages` (the conversation), `reserved` (window − auto-compact threshold ×
    window). All but `reserved` add up to `context_tokens`; they are estimates,
    fitted to that number. The record from `get_thread` keeps the latest one as
    `context_breakdown` (absent in conversations saved before this).
  - `approval_request` with `approval.kind == "command"` may carry
    `"sandbox_denied":"touch: /Users/me/x: Operation not permitted"`: the
    sandbox stopped the command (those are the output lines that show it), and
    approving runs it again **without** the sandbox. Asked at every approval
    level, full auto included; "allow for this chat" lets later commands with
    the same prefix skip the sandbox. `"always":["xcrun simctl"]` (absent when
    empty) are the kinds that can be let out for good: call
    `allow_outside_sandbox` with them, then answer `approve_for_session`. Same `call_id` as the command's own call.
  - `approval_request` may carry `"subagent":{"call_id":"w1","label":"…"}`: a
    subagent asks; `call_id` of the request is then the `spawn_agent` call and
    `subagent.call_id` the subagent's own call. Answer with `Op::Approval` to
    the same thread as usual.
  - Group conversations (see **Groups** below) add three events:
    - `{"type":"group_member","call_id":"c3","member":"designer","event":Event}`:
      something member `designer` did for the `assign` call `c3` (same inner
      events as `subagent`). One `assign` call can hand work to up to four
      members, so rows are keyed by `(call_id, member)`.
    - `{"type":"group_update","status":GroupStatus}`: after every change of
      the run. `GroupStatus`: `{group: Group, members: [{id, state:
      "idle"|"queued"|"working"|"waiting"|"done"|"failed", assignment?}],
      run: {index, started_at, assignments, steps, cost_usd, failures_in_row,
      paused?: {reason: "assignments"|"steps"|"cost"|"time"|"repeated"|"failures",
      message}}, assignments: Assignment[] (this run), plan_revision}`.
      `Assignment`: `{id: "a1", call_id, member, requester ("user" for an
      @mention), parent?, depth, run, brief, done_when, files, mode:
      "work"|"consult", rework, status: "queued"|"running"|"completed"|
      "needs_input"|"failed"|"cancelled"|"refused", result?, images: [paths
      relative to the work folder], refs_used?: [used, given] (an image
      member whose model takes fewer reference pictures), merge?:
      "copy"|"redo"|"merged"|"kept" (work done in the member's own copy of
      the folder: members that write work at the same time), error?, question?: {question, category,
      default, from, answer?}, started_at, duration_ms}`. `paused.message` is
      written for the lead model (English); show the reason in the UI's words.
    - `{"type":"notice","notice":ThreadNotice}`: a note kept with the
      conversation (`ThreadRecord.notices`), as it is made. Kind `room`: a
      group's round ended with asks nobody got to; `message` is
      `hops:<names>` (members passed it on three times in a row) or
      `turns:<names>` (12 turns).
    - A `user_message` sent while a group works: one that @mentions members
      goes to them (at once to a member at work, else before the lead's next
      step), any other to the lead.
    - `{"type":"question","request_id":"q1","call_id":"c3","from":"coder",
      "question":"…","category":"secret"|"spend"|"publish"|"destructive"|"taste"|"other",
      "default":"…"}`: a member (or the lead) asks the person and waits. Answer
      with `Op::Answer {request_id, answer}` — `answer: null` takes the asker's
      default. Questions are dropped when the turn ends or is interrupted.
  - Answering again (`Op::Regenerate {original, adjust?, restore_checkpoint?}`):
    the latest prompt's answer is kept and the prompt is answered again —
    the usual `turn_started` … `turn_complete`, with no new user message.
    `adjust`: `concise`|`detailed`|`formal`|`casual`|`rephrase`|`english`|
    `traditional_chinese` adds a short instruction to that run's requests only
    (never stored, never shown). `restore_checkpoint` restores the files first
    (`checkpoint_created` for the pre-restore snapshot, `checkpoint_restored`,
    then the turn); if the restore fails there is an `error` and nothing else.
    `Op::SelectReply {original, version}` makes another kept answer of the
    latest prompt the one in the history (no events; files untouched);
    `Op::SaveUserMessage {from_end, original, text}` changes a prompt's words
    and keeps what follows (「只儲存」). All three: `error` while a turn runs,
    in a Keep-working run, or (regenerate / select) in a group.
  - Thread records have `replies` (left out when empty): `[{at (the prompt's
    index in messages), current: {n, adjust?, created_at}, others: [{n,
    adjust?, created_at, messages, file_changes?, subagents?, notices? (at
    counted from the answer's first message), checkpoint?}]}]` — the answers
    of a prompt that was answered again, the one in `messages` described by
    `current` (`n` orders them; at most 10 per prompt, the oldest go first).
    Rewinding or editing at or before the prompt drops them; a compaction
    moves them with their prompt or drops them with the summarized part.
    `turn_checkpoint` (left out when none): the first checkpoint the latest
    turn took — restoring it undoes that turn's file changes.
  - Thread records (`get_thread`) have `subagents`: `{ <spawn call id>:
    {agent, description, provider, model, mode, messages, file_changes?,
    total_usage, reason?, notices?} }` with each subagent's whole history.
  - Thread records have `notices` (left out when empty): `[{at, kind,
    message, error?, created_at}]`, things shown in the conversation that are
    not part of the model's history. `at`: shown after the first `at`
    `messages`. `kind: "error"` is the `error` event that ended a turn
    (`message` and `error` as in the event, `error.detail` and `message`
    capped at 4 KB); render it like the live event, followed by the
    "turn ended with an error" line. Other kinds may come later: skip what you
    don't know. Notices are never sent to a model; compaction drops those of
    the summarized turns and rewinding drops those after the cut.
  - Calls on SSH hosts ask with their own kinds, so an older renderer can't
    show them as local: `approval.kind == "remote_command"` (`{host,
    host_label, target, command, cwd, session_ok, asks_password?}`;
    `asks_password`: it uses `sudo`, and once allowed an `ssh_prompt` of kind
    `sudo` is expected), `"remote_file_change"`
    (`{host, host_label, target, path, diff, session_ok}`; `path` may be a
    comma-joined list) and `"remote_file_read"` (`{host, host_label, target,
    path}`, a sensitive file). Hide "allow for this chat" when `session_ok`
    is false (production hosts, `sudo`, commands that reach another host).
    `approval.kind == "command"` with `"ssh": true` is a local `ssh`/`scp`/
    `rsync` to a host: always asked, never remembered.
  - Changes to the person's notes (`notes_write`, `notes_edit`, `notes_move`)
    ask with `approval.kind == "note_change"` (`{path, diff, created, to?,
    links}`; paths in the documents folder; `to`: it is moved there, and the
    links to it in `links` other notes change too; without `to`, those to
    headings that get other words). Their `file_changes` entries have `note`
    (`{mtime_ms, version?, from?, links?: {notes, parts}}`): give it to
    `docs_undo` to take the change back. They are not in the workspace, so
    there is no checkpoint for them.
  - `session_configured` has `ssh_hosts` (left out when empty): the hosts
    attached to the conversation (`Op::SetHosts {hosts}` changes them).
    `file_changes` entries of remote files have `host` and `backup` (restore
    with `ssh_restore`); background jobs on a host have `host`.
- **SSH events** (`thread_id: null`; they belong to a connection):
  `{"type":"ssh_status","host":"staging","state":"idle"|"connecting"|"connected"|"failed","latency_ms"?,"error"?}`,
  `{"type":"ssh_prompt","request_id","host","host_label","target","kind":"host_key"|"passphrase"|"password"|"otp"|"sudo"|"other","text","thread_id"?,"retry"?,"fingerprint"?,"key_type"?,"key_path"?}`
  (answer with `ssh_prompt_answer`; nothing typed is stored or logged; `sudo`:
  the user's password for sudo on the host, asked in the conversation
  `thread_id`, `text` is the command that needs it; a wrong password sends the
  prompt again with the same `request_id` and `retry`) and
  `{"type":"ssh_prompt_closed","request_id"}` (answered, cancelled or timed
  out after two minutes; `sudo`: after ten, and once a password was right or
  the tries are used up). `error`: `{code, message, detail?, known_hosts_line?}`
  with `code` one of `ssh_not_found`, `dns`, `refused`, `timeout`,
  `auth_failed`, `host_key_unknown`, `host_key_changed`, `prompt_cancelled`,
  `connection_lost`, `unsupported_os`, `other`.
- **Dictation events** (`thread_id: null`): `{"type":"dictation","id":1,"t":…}` with
  `t`: `download` (`p` 0…1: the voice model, first use), `ready` (listening),
  `level` (`v`: loudness per 50 ms, 0…1), `text` (`final` + `partial`: all of the
  text so far, as recognised; the UI mends Chinese, `dictation-text.js`), and as
  the last one `done` or `error` (`code`: `mic_denied` | `no_mic` | `download` |
  `unsupported` | `failed`, `message`).
- **Note AI events** (`thread_id: null`): `{"type":"note_ai","id":1,"t":…}` with `t`:
  `text` (all of the answer so far: `say`, `text`, `kind`, `edits`), and as the last one `done`
  (the same, `cut`: the model stopped at its limit, `usage`) or `error` (`error`: as in
  the `error` event). `say` is what the model tells the person, `text` what can go into
  the note; an answer has one of them or both. `kind`, only for `ask`: `change` (the
  passage, changed) or `new` (new text for the note), as the model marked it; `null`
  when there is no `text` or the model marked nothing. `edits`, for a whole note: changes
  to single places, `[{ from, to, why }]`, in the order of the note; `from` as it stands
  there, `to` empty to delete it. After `note_ai_stop` nothing more comes.
- **Config events** (`thread_id: null`; older UI code ignores them):

  ```json
  {"thread_id": null, "event": {"type": "config_changed", "change": "upserted",
   "provider_id": "ollama-2", "generation": 7}}
  ```

  `change`: `upserted` | `deleted` | `key` | `saved` | `default`. `provider_id`
  may be `null` (`saved` with no provider change). On every config event:
  re-read `get_config`, drop the cached model list of `provider_id` (all
  providers when `null`) and re-derive the composer's draft model if it became
  invalid.

## Config shape (`get_config`)

`prism_config::Config` as JSON, plus UI helpers:

```jsonc
{
  "default": {"provider": "qwen", "model": "qwen4-max"},   // or absent
  "effort": "medium", "mode": "build", "approval_policy": "always_ask",
  "max_steps": 50, "tool_output_limit": 16384, "auto_compact_threshold": 0.8,
  "language": "zh-TW",
  "translator": {"provider": "qwen", "model": "qwen3.8-flash", "target_language": "zh-TW"},
  "shell": {"allow": […], "deny": […], "timeout_secs": 120},
  "sandbox": {"mode": "workspace_write", "network": true, "writable_roots": []},
                                     // absent while default; mode: workspace_write | off
  "providers": {
    "ollama-2": {
      "preset": "ollama",            // absent for custom endpoints
      "variant": "intl",             // preset variant, if any
      "kind": "openai_compat",       // openai_compat | anthropic | gemini | openai_responses
      "name": "Ollama · 192.168.1.20",
      "base_url": "http://192.168.1.20:11434",  // stored form, see URL convention
      "auth": "bearer",              // bearer | x-api-key | api-key | x-goog-api-key | none
      "location": "lan",             // self-hosted: local | lan | cloud
      "server": "ollama",            // self-hosted server type
      "vars": {"resource": "…"},     // URL template variables (Azure)
      "api_key_env": "OPENAI_API_KEY",
      "enabled_models": ["qwen3:32b"],
      "model_overrides": {"qwen3:32b": {"name": "…", "kind": "chat", "tools": true, "vision": false,
                                        "reasoning": true, "context": 32768, "max_output": 8192}},
      "headers": {"X-Custom": "…"},
      "image_generation": "dashscope",  // override; normally from the preset
      "quirks": {"reasoning_param": "reasoning_effort", "max_tokens_field": "max_tokens",
                 "reasoning_echo": "reasoning_content", "stream_usage": true},
      "models": ["qwen3:32b"]        // v0.1 mirror of enabled_models (read-only)
    }
  },
  "has_key":    {"ollama-2": false},                 // any key available
  "key_source": {"ollama-2": "none"},                // env | keyring | config | none
  "default_provider": "qwen", "default_model": "qwen4-max"  // v0.1 mirrors of `default`
}
```

Sections at their defaults (`web`, `skills`, `agents`, `repo_map`) are left
out of `get_config`; the UI treats a missing `repo_map.auto` or `auto_title` as `true`.

Plaintext `api_key` is never sent to the UI. `save_config` accepts the v0.2
shape and the v0.1 shape (`default_provider`/`default_model`, `models`); when
both are echoed, the one that differs from the stored config wins.

### Migration of old `config.toml`

Loading upgrades in memory; the next save writes the new form:

- `default_provider` + `default_model` → `default = {provider, model}` (provider
  only: its first enabled model; model only: the first provider).
- `providers.*.models` → `enabled_models` (`models` is still accepted on read).
- `providers.*.context_windows` → `model_overrides.<model>.context`.
- Providers without `preset` whose URL matches a curated preset get `preset`
  (+ `variant`); `localhost:11434` / `:1234` get `server` + `location = "local"`.
  URLs are not rewritten until the provider is saved again (validation then
  normalises them).
- A default model / translator pointing at a missing provider is cleared on
  save (reported as a `default_cleared` / `translator_cleared` warning).

## URL convention

`base_url` is stored as the **API root**; adapters add the API path. The
`resolve_url` command shows the resulting URLs.

| kind | stored | requests go to |
| --- | --- | --- |
| `openai_compat` | `https://api.openai.com` (empty path = `/v1` implied; a path of exactly `/v1` is stripped; other paths kept: `…/compatible-mode/v1`, `…/api/paas/v4`) | `{base}{/v1}/chat/completions`, `/models` |
| `openai_responses` | same as `openai_compat` | `{base}{/v1}/responses` |
| `anthropic` | `https://api.anthropic.com` (trailing `/v1` stripped) | `{base}/v1/messages`, `/v1/models` |
| `gemini` | `https://generativelanguage.googleapis.com` (empty = `/v1beta`) | `{base}/v1beta/models/{model}:streamGenerateContent?alt=sse` |
| self-hosted (`server` set) | host root `http://192.168.1.20:11434` | root + server API path (`/v1`; Lemonade `/api/v1`; Docker `/engines/v1`); native metadata at the root |

Presets may override the implied path (`api_path`, e.g. Perplexity `""`).
Normalisation also: adds a scheme (`https` for public hosts, `http` for
loopback / private IPs / `.local` / single-label names), turns `localhost` and
`0.0.0.0` into `127.0.0.1`, strips `/chat/completions`, `/models`, `/messages`,
fragments and trailing slashes, adds the server's default port for self-hosted
hosts, and fills `{var}` templates. Warning codes: `url_normalized`,
`kind_mismatch`, `insecure_http`, `unencrypted_lan` (plus `server_mismatch`,
`server_unconfirmed`, `no_models`, `ollama_host_hint` from `check_endpoint`).

Warnings are `{code, message, provider?, field?}`.

## Commands

### Config & keys

| cmd | args | result |
| --- | --- | --- |
| `get_config` | – | config JSON (above) |
| `save_config` **E** | `{ config }` (or the config object itself) | `{ warnings: ConfigWarning[], changed: string[] }` — validates + normalises; blank plaintext keys keep the stored ones; emits `config_changed {change:"saved"}` per changed provider |
| `set_api_key` | `{ provider_id, api_key }` (`""` deletes) **E** | `null`; keyring (or plaintext when `PRISM_NO_KEYRING`); emits `config_changed {change:"key"}` |
| `set_default_model` **E** | `{ provider, model }` | `null`; provider must exist; emits `config_changed {change:"default"}` |

### Providers

| cmd | args | result |
| --- | --- | --- |
| `provider_presets` | `{ query?, include_hidden? }` | `Preset[]` (below), sorted by group/order/name |
| `resolve_url` **E** | `{ url, kind?, preset?, variant?, server?, location?, vars? }` | `{ base_url, chat_url, models_url, native_url?, host_class: "loopback"\|"private"\|"public", warnings }` — pure, no network |
| `check_endpoint` | `{ server, location, host?, api_key?, provider_id? }` | `CheckResult` (below). No key given + `provider_id` → uses that provider's stored key. Rejects (**E**) only on bad arguments |
| `upsert_provider` **E** | `{ id?, provider: {...partial ProviderConfig, host?}, api_key? }` | `{ id, created, provider, generation, warnings, key_source }` |
| `delete_provider` **E** | `{ provider_id }` | `{ id, cleared: ["config","api_key","default_model","translator"] }` (subset) |
| `verify_provider` | `{ provider_id, level?: "quick"\|"full", model? }` | `VerifyResult` (below) |
| `sync_models` **E** | `{ provider_id }` | `{ added: ModelInfo[], removed: string[], unchanged: ModelInfo[], suggested: string[], total }` — preview only; save with `upsert_provider {enabled_models}` |
| `list_models` **E** | `{ provider_id, refresh? }` | `ModelInfo[]` — cached per provider until its settings change; `refresh` bypasses; 12 s timeout; never falls back to enabled models (except Anthropic endpoints without `/v1/models`, which show the enabled ones) |
| `model_info` | `{ provider_id, model }` | `ModelInfo \| null` (unknown cloud model: 128k `context_source:"default"`; unknown self-hosted: 32k) |
| `test_provider` | `{ provider_id }` | legacy: `{ ok, latency_ms, model_count, error: string\|null, error_info: ProviderErrorInfo? }` (= `verify_provider` quick) |

**`upsert_provider` details**

- Create: omit `id` (allocated from the preset / server: `ollama`, `ollama-2`, …;
  custom endpoints from the host) or pass a new valid id (`[A-Za-z0-9._-]{1,64}`).
  Update: pass an existing `id`; only the given fields change, `null` clears a field.
- New providers start from the preset: default variant, preset URL/kind/auth,
  first location. `variant` / `location` changes on an existing preset provider
  move its URL accordingly unless `base_url` is given.
- Self-hosted: send `{preset, location, host}`; `host` is what the user typed
  (`192.168.1.20`, `studio.local:11500`, `http://…/v1`); `location:"cloud"`
  ignores `host` and uses the cloud URL (Ollama → `https://ollama.com`, Bearer).
  `location:"local"` with an empty host = `127.0.0.1:<default port>`.
- Name defaults to the preset name, plus host (`Ollama · 192.168.1.20`, the port
  when it is not the default) or `Ollama Cloud`, or `<preset> · <variant label>`
  for non-default variants.
- `api_key`: absent = keep; `""` = delete; otherwise stored. Config and key are
  written together: a failing keyring write saves nothing (`keyring_failed`);
  a failing config write restores the previous key. Creating a provider without
  `api_key` deletes any stale keyring entry with that id.
- Emits `config_changed {change:"upserted", provider_id, generation}`.

**`delete_provider`** removes the config entry and keyring key, clears the
default model and translator when they used it, forgets tool-probe results and
emits `config_changed {change:"deleted"}`. Running threads on it report
`provider_deleted` on their next request.

#### Preset

```jsonc
{
  "id": "ollama", "name": "Ollama",
  "group": "self_hosted",        // popular | advanced | self_hosted | more | custom
  "featured": true,              // show as a big card
  "hidden": false,               // only with include_hidden
  "deferred": false,             // planned (Bedrock, Vertex, Copilot): show disabled
  "custom": false,               // custom endpoint: user picks `kind`
  "order": 10, "logo": "ollama",
  "kind": "openai_compat",       // fixed unless `custom`
  "base_url": "http://127.0.0.1:11434",
  "api_path": "",                // optional implied-path override
  "auth": "none",
  "env": "OLLAMA_API_KEY", "key_url": "…", "docs_url": "…",
  "models_dev": "deepseek",      // catalog id
  "note": "model_is_deployment", // UI hint code (optional)
  "aliases": ["通義千問"],
  "endpoints": {"anthropic": "https://api.deepseek.com/anthropic"},  // other formats
  "vars": [{"name": "resource", "label": "Resource name", "example": "my-openai"}],
  "variants": [{"id": "coding-intl", "label": "Coding Plan (International)", "region": "intl",
                "plan": "coding", "default": false, "separate_key": true,
                "base_url": "…", "kind": "anthropic", "key_url": "…", "models_dev": "…", "endpoints": {}}],
  "quirks": {…}, "image_generation": "dashscope",
  // self-hosted
  "server": "ollama", "locations": ["local", "lan", "cloud"],
  "cloud": {"name": "Ollama Cloud", "base_url": "https://ollama.com", "auth": "bearer",
            "key_url": "https://ollama.com/settings/keys", "models_dev": "ollama-cloud"},
  "default_port": 11434, "legacy_ports": [],
  "location_defaults": {"local": "127.0.0.1:11434", "lan": "", "cloud": "https://ollama.com"},
  // computed
  "source": "builtin",           // builtin | models_dev
  "model_count": 42,             // models.dev count, when known
  "configured": ["ollama", "ollama-2"]  // provider ids created from it
}
```

Curated presets live in `crates/engine/presets.toml`; models.dev providers not
covered by a curated card are appended in group `more` (from the live catalog,
else the built-in snapshot `crates/engine/models-dev-providers.json`).
Self-hosted server types: `ollama` 11434, `lmstudio` 1234, `llamacpp` 9931,
`vllm` 8000, `sglang` 30000, `jan` 1337, `localai` 8080, `koboldcpp` 5001,
`lemonade` 13305 (`/api/v1`), `docker` 12434 (`/engines/v1`), `mlx-lm` 8080,
`textgen` 5000, `gpt4all` 4891, `openai-compatible` 8080 (path kept).
No port scanning or auto-discovery: the user picks the server type and location.

#### CheckResult

```jsonc
{
  "base_url": "http://192.168.1.20:11434",            // what would be stored
  "url": "http://192.168.1.20:11434/v1/chat/completions",
  "models_url": "http://192.168.1.20:11434/v1/models",
  "reachable": true,
  "server_guess": "ollama",      // fingerprint (null: unknown OpenAI-compatible server)
  "server_mismatch": false,      // guess differs from the chosen server type
  "needs_key": false,            // 401/403 without a key
  "model_count": 4, "models": ["…first 50 ids"],
  "latency_ms": 9,
  "warnings": [ConfigWarning],   // url_normalized, server_mismatch, server_unconfirmed, no_models, ollama_host_hint, unencrypted_lan…
  "error": ProviderErrorInfo | null
}
```

#### VerifyResult

```jsonc
{
  "ok": true, "level": "full",
  "latency_ms": 212,             // model listing (or the chat request, see method)
  "method": "list",              // list | chat (endpoint has no model list; a 1-token request decided)
  "model_count": 37,
  "model": "deepseek-chat",      // model used for the chat / tool steps (full)
  "chat": {"ok": true, "latency_ms": 640, "error": null},   // full
  "tools": true,                 // full: the model called the probe tool
  "badges": ["connected", "chat", "tools"],
  "error": ProviderErrorInfo | null
}
```

`quick` lists models (no cache, no fallback). `full` additionally sends a
1-token chat and a tool-call probe to `model` (default: the default model when
it is on this provider → first enabled → first listed). Tool-probe results are
remembered per (provider, model) in `$PRISM_HOME/cache/tool-probes.json` and
show as `supports_tools` + `verified: true` in `ModelInfo`.

#### ModelInfo

```jsonc
{
  "id": "qwen3:32b", "name": "…", "provider_id": "ollama",
  "context_window": 32768,       // usable context
  "context_max": 40960,          // model maximum when the server runs it smaller
  "context_source": "loaded",    // loaded | configured | server_default | server | catalog | override | default
  "loaded": true,                // self-hosted: in memory now
  "max_output_tokens": 8192,
  "supports_tools": true, "supports_reasoning": true, "supports_images": false,
  "verified": true,              // false: capabilities guessed → "unverified" dot
  "reasoning": {"levels": ["off", "medium"], "budget": false, "budget_min": null, "budget_max": null, "default": null},
  "outputs_image": false,
  "kind": "chat",                // chat | image | video | speech | transcription | music | embedding | rerank | realtime;
                                 // absent: nobody says (counts as chat). Only chat ones are offered for conversations
  "input_price_per_mtok": 0.0, "output_price_per_mtok": 0.0   // 0 on this computer / LAN; null on Ollama Cloud
}
```

### Threads

| cmd | args | result |
| --- | --- | --- |
| `create_thread` | `ThreadOptions` (`cwd`, optional `provider`, `model`, `effort`, `mode`, `approval_policy`, `ssh_hosts`, `extra_prompt`: `{type:"off"}` or `{type:"preset", id}`) | `{ thread_id }` (events start flowing). Without provider/model: the default model, else the provider's first enabled model |
| `resume_thread` | `{ thread_id }` | `{ thread_id }` |
| `submit` | `{ thread_id, op }` (`op` = `prism_protocol::Op` JSON) | `null`. `set_model` always rebuilds the provider connection |
| `list_threads` | – | `ThreadSummary[]` |
| `get_thread` | `{ thread_id }` | `ThreadRecord`. `checkpoints` lists only those that can still be restored (their store was not cleared). `repo_map`, when present, is the map sent with the first user message; it is not part of `messages` and isn't shown |
| `delete_thread` | `{ thread_id }` | `null` (also unpins it) |
| `search_threads` | `{ query, limit? }` | `SearchHit[]`: what was said in the saved conversations (the person's messages without attachment blocks, and the answers' text; not thinking or tool output), the query matched as a phrase, case-insensitively. Newest conversations first, at most 3 hits each and `limit` in all (default 40, at most 100). The engine reads each thread file once and keeps its words until the file changes (size or modification time), off the async workers. `SearchHit`: `{thread_id, title, updated_at, group?, group_id?, message_index (in the record's messages), nth (how many earlier messages of the thread match too), role: "user"\|"assistant", snippet (one line, `…` where cut), mark_start, mark_len (the match in snippet, in characters)}` |
| `list_pins` | – | `string[]`: pinned thread ids, most recently pinned first (`$PRISM_HOME/pins.json`, apart from the thread files) |
| `rename_thread` | `{ thread_id, title }` | `null`; `title_changed` follows. One line, at most 120 characters. A name given this way is never replaced by an automatic one |
| `set_pinned` | `{ thread_id, pinned }` | `string[]`: the list afterwards. Pinning again moves it to the top |
| `translate` | `{ text, target_language }` | `string` (translator provider, else the default model) |
| `default_cwd` | – | `string` (last used folder or home) |

### Attachments

The composer takes files from the paperclip, a drop, or a paste. What it can
read itself it reads in the page (images and text / code files through the
browser `File` API); PDF and Word go to the bridge for text extraction. A file
dropped on the desktop window arrives as a **path** (Tauri `tauri://drag-drop`
event), and the bridge reads it whole with `read_attachment`. Both commands run
on a blocking thread.

| cmd | args | result |
| --- | --- | --- |
| `read_attachment` | `{ path }` | attachment JSON (below) |
| `extract_document` | `{ path }` or `{ name, data }` (base64) | `{ kind, text, chars, truncated, pages? }` |

`read_attachment` returns `{ name, path, size, kind, mime, ... }` where `kind`
is one of

- `image` — `mime` sniffed from the bytes (PNG / JPEG / WebP / GIF), plus
  `data` (base64).
- `text` — `text`, `chars`, `truncated`. Text and code files, capped at
  `TEXT_CAP` (100 000) characters.
- `pdf` / `docx` — text extracted in Rust (`text`, `chars`, `truncated`,
  `pages`), so any model can use it. PDF pages are split by `--- page N ---`.

Limits: images 20 MB, documents 50 MB (25 MB when sent as base64 from the
page), text 20 MB. A failure is a JSON object `{ code, message, detail? }` with
`code` in `no_text` (scanned / image-only PDF: nothing to extract), `encrypted`,
`unsupported`, `too_large`, `bad_file` (corrupt, or contents do not match the
extension), `not_found`, `read_failed`. The UI localises `code` (`att.err.*`;
an old `.doc` is reported as `doc_legacy` before the bridge is asked).

**On the wire** nothing new is added to the protocol. Images travel as
`images: [{ mime, data }]` on `Op::UserMessage` (scaled down to a 2048 px long
edge first) and are stored as `Part::Image`. Every other file becomes a block in
the message text, before the typed prompt, so every model reads it and a saved
thread re-renders without extra fields:

```text
<attachment name="report.pdf" type="pdf" size="79595" pages="2">
…extracted text…
</attachment>

<attachment name="server.log" type="text" size="159580" truncated="true" chars="159580">
…first 100 000 characters…
[… truncated: first 100,000 of 159,580 characters]
</attachment>

<attachment name="shot.png" type="image" size="40410" />
Summarise the report.
```

The image marker only names the image for the bubble. The truncation note is
written in the UI language. The UI shows these blocks as file cards and
thumbnails, never as text. If the current model reports `supports_images:
false`, the composer asks before sending (pick another model, or send the text
only); when support is unknown it also offers "send anyway".

### Projects

| cmd | args | result |
| --- | --- | --- |
| `list_projects` | – | `Project[]` (`{id, name, cwd, instructions, created_at, ssh_hosts?}`; `ssh_hosts`: attached to new conversations in the project) |
| `save_project` | `{ project }` (or the project itself; empty `id` = create) | `Project`. Errors: missing name/folder, folder does not exist, folder used by another project |
| `delete_project` | `{ id }` | `null` |

### Documents

One folder of Markdown notes. Paths are relative to it, with `/`; names that start with a dot are neither listed nor touched. `Entry`: `{ path, dir?, size, mtime_ms }`.

| cmd | args | result |
| --- | --- | --- |
| `docs_state` | – | `{ folder, exists, suggested, ai }` — the folder chosen (`null`: none yet; `exists: false`: not there now), one to offer, and whether conversations may use the notes |
| `docs_use` | `{ on?, ai? }` | the new state. `on`: the page is switched on (Settings › Features; the UI tells the engine at start); `ai`: conversations may use the notes. Both true and a folder there: they get the `notes_*` tools |
| `docs_open` | `{ path, create? }` | the new state. Errors: `not_found`, `bad_path`, `not_this_folder` (the home folder, a whole disk, Prism's own files) |
| `docs_tree` | – | `{ entries: Entry[], truncated, order }`, folders included, sorted by path. `order`: `{ [dir]: names[] }`, the folders somebody arranged by hand; a name that is not in it comes after those that are |
| `docs_arrange` | `{ dir?, names }` | `null` — the order of a folder in the list; no names: by name again. Kept outside the folder; renames and moves are followed |
| `docs_read` | `{ path }` | `{ path, text, eol, size, mtime_ms, readonly }` (`text` has `\n` line ends) |
| `docs_save` | `{ path, text, eol?, expected_mtime_ms?, keep? }` | `Entry`. `changed_on_disk` / `not_found`: somebody else changed or removed it since; without `expected_mtime_ms` it is written anyway. The text it replaces is kept (one per five minutes; `keep: true`: always) |
| `docs_new` / `docs_new_folder` | `{ dir?, title, text? }` / `{ dir?, name }` | `Entry`; a taken name gets a number |
| `docs_rename` / `docs_move` | `{ path, name, links? }` / `{ path, dir, links? }` | `Entry` and `links: { changed, left }`. `exists`: nothing is ever replaced. With `links: true` the links to it in other notes are changed too; `left`: notes that could not be |
| `docs_touches` | `{ path, name }` or `{ path, dir }` | `{ path, links }[]` — the notes such a rename would change |
| `docs_headings_used` | `{ path, text }` | `string[]` — the headings of the note that links lead to, as the links write them (`Heading`, `Heading#Deeper`); `text`: what the note says now, saved or not |
| `docs_relink` | `{ path, text, parts, only? }` | `{ own: { from, to, insert }[], changed, left }`. `parts`: `{ [old]: new }`, what links to a heading of the note say from now on. Other notes are changed (`only`: just these; `left`: could not be), the links of the note to itself come back as changes for `text`, in UTF-16 units |
| `docs_props` | – | `{ name, count, holds }[]`, the properties in most notes first. `holds`: `text`, `list`, `check`, `date` or `nothing` |
| `docs_names` | – | `{ path, title, aliases }[]` — what a `[[link]]` can lead to |
| `docs_resolve` | `{ from?, target, markdown? }` | the path of the note a link means, or `null`; `markdown`: the target of a `[words](note.md)`, not of a `[[note]]` |
| `docs_tags` | – | `{ tag, count, total }[]`, the ones on most notes first. `total` counts the tags inside it too (`a/b` for `a`), `count` only the tag itself |
| `docs_about` | `{ path }` | `{ headings, tags, aliases, backlinks, unlinked }`; `backlinks` / `unlinked`: `{ path, title, mentions: { line, snippet, range }[] }[]`, ranges in characters |
| `docs_graph` | `{ places?, folders?, again? }` | `{ nodes: { path, title, degree, missing?, at?: [x, y] }[], links: [from, to][] }`, links by place in `nodes`; `missing`: linked to, not written yet. With `places: true` each has `at`, worked out once and kept in `$PRISM_HOME/docs-graph.json`, so that old notes stay where they are; `folders`: the top folders from left to right; `again`: forget the kept places |
| `docs_search` | `{ query, limit? }` | `{ path, title, title_ranges, line, snippet, ranges }[]`, best first |
| `docs_trash` | `{ path }` | `null`, moved to the system's Trash |
| `docs_versions` / `docs_version_text` | `{ path }` / `{ path, at_ms }` | `{ at_ms, size }[]`, newest first / the text |
| `docs_undo` | `{ path, undo, force? }` | `null` — takes a change by the AI back (`undo`: the change's `note`, see `file_changes`): the text before it, the place before a move (links go along), links in other notes that went along with a heading, or the Trash for a note made new. What it says now is kept as an old version. `changed_since`: it was changed after that; `force` does it anyway |
| `docs_keep` | `{ path, text }` | `null` — keeps a text as an old version without saving it (the side of a conflict that was not chosen) |
| `docs_add_picture` | `{ dir, name, data }` or `{ dir, path }` | `Entry` — puts a picture (base64, or a file on this computer) into `dir`, made when missing; the same picture under the same name is used again, a taken name gets a number, and one from inside the folder is not copied. A file and its picture share their place on a disk that can do that (APFS). Errors: `not_a_picture`, `picture_too_large` (over 25 MB), `not_found` |
| `docs_web_picture` | `{ url }` | a `data:` address of a picture on the web, for showing only; asked for with a click, and only from public addresses |
| `note_ai_start` | `{ provider, model, effort?, task, text, before?, after?, title?, language?, wish?, cell?, whole?, earlier? }` | `{ id }` — asks a model about a note or selected words of it; then `note_ai` events. One request, no tools, nothing is saved or written. `task`: `improve`, `fix`, `shorter`, `longer`, `list`, `summary`, `explain`, `translate` (into `language`, a name; for `fix` with `whole`, the language of the reasons) or `ask` (`wish`). `effort`: as in `set_effort`, `off` when missing. `whole`: `text` is all of the note. `earlier`: what was asked before, the same fields with an `answer` (its `text`), `say`, `kind` and `edits`; as much as fits is sent. `text`: at most 24,000 characters; of `before` and `after` the closest 600 are sent |
| `note_ai_stop` | `{ id }` | `null` — ends that request, at the provider too |
| `docs_open_file` | `{ path }` | `null` — opens it in the system's app for it (desktop app only; notes, pictures, PDF, Office, sound and video) |

Other errors: `no_folder`, `bad_path`, `bad_name`, `not_a_note`, `too_large`, `permission_denied`, `into_itself`, `no_version: …` (the old text could not be kept, so nothing was saved).

### Groups

A group is stored in `$PRISM_HOME/groups.json`; a conversation bound to one
keeps a snapshot of it (refreshed from the file at each message of the person)
in `ThreadRecord.group` (`{group, sessions: {member id: {provider, model,
messages, total_usage, cost_usd}}, assignments, run, plan_revision}`).
`ThreadSummary.group` is the group's name for such conversations. Each
member's steps for one hand-off are in `ThreadRecord.subagents` under
`"<assign call id>/<member id>"`. The lead's tools are `assign`, `ask` and
`group_plan`; they appear as ordinary tool calls in `messages`.

`Group`: `{id, name, description, members: [{id, name, persona, provider,
model, kind: "chat"|"image", permission: "writer"|"reviewer"|"advisor",
can_assign, output_dir?, image_size?}], lead (member id, a chat member),
approval_policy, budgets: {max_assignments, max_steps, max_cost_usd,
max_minutes}, created_at, updated_at}`.

| cmd | args | result |
| --- | --- | --- |
| `list_groups` | – | `Group[]` |
| `save_group` | `{ group }` (or the group itself; empty `id` = create) | `Group`, normalized: member ids are made from names when empty (unique, never `user`), `lead` may be given as a member's name, budgets are clamped. Errors: no name, no members or more than 12, a member without name or model, two members with the same name, a lead that is not a chat member |
| `delete_group` | `{ id }` | `null` (conversations already started keep their snapshot) |
| `create_group_thread` | `{ group_id, cwd?, scratch? }` | `{ thread_id, cwd }`: a conversation on the lead's provider/model and the group's approval policy. Send the first message with `submit` as usual; a message starting with `@Member` goes to that member directly |
| `group_plan` | `{ thread_id }` | `{ revision, updated_by, text }`: the shared plan (`$PRISM_HOME/groups/<thread id>/plan.md`), revision 0 and empty text before the lead writes one |

### Keep working (持續工作)

A group conversation, or a chat with one agent, can keep working toward a
standing order: the lead (the chat's agent) works in wakes and rests between
them (no model requests while resting). A group's run is
`ThreadRecord.group.persistent`, a chat's `ThreadRecord.persistent`
(`PersistentRun`: `{id, status:
"working"|"resting"|"needs_you"|"paused"|"done"|"stopped"|"expired", order,
done_when?, started_at, deadline_at, budget: {max_cost_usd,
max_cost_per_day_usd, max_tokens, max_wakes_per_day, min_rest_secs,
max_rest_secs, deadline_hours, no_spend_limit?}, spent: {cost_usd, tokens,
active_secs (working time, shown to the agent; it bounds nothing), day, cost_today_usd, wakes_today, wakes_total}, rest?: {since,
until?, reason, next_check, watch_jobs, watch_pattern?, then}, pending:
[PendingRequest], schedules, wakes: [{id, at, why: {kind, …}, steps, cost_usd,
secs, outcome, posts, files, note}], guard, paused?: {reason, message, at},
finished?: {summary, evidence, at, verification?}, working_since?, waking?, notes?,
checks?, check_revisions?, attempts?, reviews?, verify?, approach?,
base_checkpoint?, blocker?}`), earlier
runs in `group.past_runs` (a chat's in `past_runs`).

Verification: early in a run the agent sets how completion is verified with
`set_checks {checks: [{name, kind: "command"|"http"|"file"|"judgement",
command?, url?, status?, path?, expect?, timeout_secs?}], reason?}` (a change
after the first needs a reason; every revision is kept in `check_revisions`).
`finish {summary, evidence?, approach?, answers?}` doesn't end the run on the
agent's word: Prism runs the mechanical checks itself (commands through the
same approval gate and sandbox as the model's calls, HTTP under web_fetch's
rules; while the person is away a check needing approval waits as a pending
request), then a read-only reviewer (a group's review member, else a subagent on
the conversation's model) looks at the order, the checks, the diff since
`base_checkpoint` and the summary. A failure is the tool's error result and the
run goes on; it is recorded in `attempts` (`{n, at, stage: "checks"|"review",
failed, signature, approach}`) and `reviews` (`{n, at, passed, issues, by,
unavailable?}`). `checks[].last` is a check's latest result (`{passed, at,
detail, output, pending}`). `verify` is where it stands for the run's row:
`{state: "checking"|"repairing"|"reviewing"|"fixing"|"verified", attempt?,
issues?}`. A finished run's `finished.verification` is `{checks, reviewed,
unresolved, repairs, rounds, note?}` (after three review rounds, or near the
deadline, the run finishes with the review's issues in `unresolved`). The same
check failure three times in a row sets `blocker {at, text, signature}`, adds
the notice `blocker` and pauses the run (`paused:blocked`). `ThreadSummary.persistent`
is the run's status. A wake starts with a user-role message beginning
`[Wake w3] ` (Prism's, not the person's); the `rest`, `post`, `finish`,
`set_checks` and `schedule` calls are ordinary tool calls (a `post`'s `text` is a message in the
room or the chat). A chat's agent also gets `ask` while its run works
(`question` events with `from: ""`), and remembers with its own plan
(`update_plan`) and the `notes` it gives `rest` (`PersistentRun.notes`); a
group's lead uses the shared plan. Notices of kind `persistent` (`started`,
`paused:<reason>`, `resumed`, `stopped`, `done`, `expired`, `blocker`) mark the
room or the chat. Group definitions gain `persistent: {always_on, max_cost_usd,
max_cost_per_day_usd, deadline_hours}`; a chat's run takes these limits from
`[persistent]` (`max_cost_usd`, `max_cost_per_day_usd`, `deadline_hours`).
Editing or rewinding a chat's message is refused while its run is active.

Control a run with `submit` and `{type: "persistent", action: {action: …}}`:
`start {order, done_when?, images?, max_cost_usd?, max_cost_per_day_usd?,
deadline_hours?, no_spend_limit?}` (the order shows as the person's message;
the limits are the run's own),
`pause`, `resume {cost_usd?, hours?}`, `stop`, `wake_now`, `extend {cost_usd?,
hours?}`, `edit {order?, done_when?}`, `answer {request_id, approve? | text?}`
(a pending request: works whether or not the thread is running),
`pause_all`, `resume_all`. While a run is active a plain `user_message` is the
person's word to it (a wake). The scheduler wakes runs with `{type: "wake",
why}` itself.

Events: thread `{type: "persistent", run: PersistentRun | null}` on every
change (the newest 60 wakes); thread `{type: "persistent_notify", kind:
"needs_you"|"report"|"paused"|"done", group, text}` (`group`: the group's name
or the chat's title; rate-limited; the desktop
app shows these natively while the window is away); global (`thread_id: null`)
`{type: "persistent_summary", summary: {working, resting, needs_you, paused,
stopped, runs: [{thread_id, group, chat?, status, next_due?, deadline_at,
pending, reason, order}]}}` (groups' and chats' runs alike; `chat: true` for a
chat, `group` its title).

| cmd | args | result |
| --- | --- | --- |
| `persistent_list` | – | the summary above |
| `persistent_pause_all` / `persistent_resume_all` | – | `{ affected }`: creates / removes `$PRISM_HOME/persistent/STOP` and pauses / resumes runs |
| `set_presence` | `{ present }` | `null`: the person is at the window (approvals and questions queue as pending requests after 2 minutes away) |
| `set_on_battery` | `{ on }` | `null`: the host's power source (runs on local models pause on battery) |
| `persistent_settings` | – | `{ config: [persistent], platform: {os, sandbox, tray, notifications, autostart, keep_awake, mock} }` |
| `app_autostart` | `{ on }` | desktop app only: install or remove the login item (starts Prism hidden with `--background`) |

### Images

Image generation is a provider **capability** (`image_generation = "dashscope"`,
`"openrouter"`, `"openai"` or `"gemini"`, from the preset or set in config); hosts
are not sniffed. OpenRouter's models and what they take come from its own lists
(`GET /images/models`, `/videos/models`), kept for a day in `$PRISM_HOME/cache`;
those that only draw SVG, or need a video or a voice to work on, are left out.

| cmd | args | result |
| --- | --- | --- |
| `image_models` | – | `[{ provider, id, name, maker?, caps }]` — image-output models of providers with the capability (OpenRouter: only with a key) |
| `image_generate` **E** | `{ provider, model, prompt, tier?, ratio?, size?="1024*1024", n?=1, session_id?, references?: string[], seed?, negative?, quality? }` | `{ session: ImageSession, generation: Generation }`; `tier` + `ratio` ("3:4", "auto") from the model's `caps`, or `size` in pixels without them (DashScope gets it as it is, the others the nearest tier and shape); `references` are library paths in the order the prompt counts them (`reference`: a single one, still read); `session_id` may be a new UUID, so several can start one session at once; API failures are recorded as a generation with `status:"error"`; never sent twice; a provider without the capability rejects with `unsupported` |
| `image_add_reference` | `{ data }` (base64) | `{ path, width, height }` — kept once under `images/refs`; rejects with `too_small` (a side under 240 px) or `too_narrow` (over 8:1). Those no generation uses go after a day |
| `image_library` | – | `Work[]` (`{session_id, session_title, …Generation}`), newest first, only those with images |
| `image_star` | `{ paths, on }` | number of images found |
| `image_delete` | `{ paths }` | number of images deleted (a generation goes with its last image, a session with its last generation) |
| `image_sessions` | – | `ImageSummary[]` (`{id, title, created_at, updated_at, image_count, cover?, model?, running}`); `running`: videos still being made |
| `image_session` | `{ id }` | `ImageSession` (`{id, title, created_at, updated_at, generations: Generation[]}`) |
| `delete_image_session` | `{ id }` | `null` |
| `image_data` | `{ path, edge? }` | `string` data URL (library images only); with `edge` a JPEG preview no larger than that, kept in `.previews`. For a video the preview of its poster, or `null` while it has none |
| `image_download` | `{ path, name? }` | `string` saved path (Downloads) |
| `image_copy` | `{ path }` | `null` (clipboard) |
| `image_export` | `{ path, cwd? }` | `string` path under `<cwd>/assets/generated` |
| `video_models` | – | `[{ provider, id, name, maker?, caps, price: "listed"\|"plan"\|"unknown" }]`: the enabled video models; whether the prices in `caps` apply, a plan's credits do, or it isn't known |
| `video_generate` **E** | `{ provider, model, prompt, tier, ratio?="auto", seconds, audio?=true, frames?: string[], session_id?, seed? }` | `{ session, generation }` at once, with `status: "sending"`; the rest comes as `image_job` events. `frames`: the first and the last picture (library paths). Rejects before anything is sent when a choice isn't the model's |
| `video_cancel` | `{ session_id, generation_id }` | `Generation`; rejects with `already_running` when it can't be called off: DashScope's once it has begun, OpenRouter's never. A Gemini job may be stopped while it runs; its `error` is then `may_be_billed` |
| `video_poster` | `{ path, data }` (base64 image) | `null`: the still that stands for a video (the page draws it; the engine has no decoder) |

`Generation`: `{id, prompt, provider, model, size, n, tier?, ratio?, references?, reference?, seed?, negative?, quality?, cost?, dims?: [w, h][], starred?: string[], created_at, status: "done"|"error", error?, images: string[], elapsed_ms}`. `cost`: US dollars, as OpenRouter reports them or by
OpenAI's list price for the tokens it counted.

**Videos.** A video is a `Generation` with `kind: "video"`, `seconds`, `audio?`,
`task?` (the provider's id) and one `.mp4` in `images`. Its `status` goes
`sending → queued → running → done`, or ends in `error`, `canceled`, `unsure`
(sent, but no answer: it may be charged) or `expired` (results are kept for 24
hours). The job is written down before it is sent and never sent twice; after a
restart the engine goes on asking for it. `trouble?` says why the provider can't
be asked right now, `progress?` how far it is in percent (only where the provider
says it), `can_cancel` whether it could be called off now. Every change is an event with no thread:
`{ type: "image_job", session_id, generation }`. Models and prices:
`crates/engine/video_models.toml`. `caps`: `{name, tiers: [{id, usd?, usd_silent?}], tier, ratios, seconds: {min, max, start, only?, between?}, frames, minutes?, audio, loud?, seed}`;
`usd` is for a second; `only`: the lengths there are; `between`: the longest with
two pictures; `audio`: the sound can be turned off; `loud`: it always has sound.

The page plays videos from their files: `prism-media://localhost/<path>` in the
desktop app (only for Prism's own window), `/media/<path>` from the dev server,
both with byte ranges and only for the library's videos. `media_open {path}`
(desktop) opens one in the system's player.

`caps` (`crates/engine/image_models.toml`): `{known, tiers: [{id, side, usd?, text_only}], auto?: "tier"|"omit"|"model", ratios, count, refs: {min, max, mb}, seed, negative, quality?}`. `tiers` and `ratios` may be empty; `usd`: one picture; `text_only`: not with reference images; `auto`: the model can choose the shape (`omit`: and the resolution; `tier`: it follows the last reference image); `negative`: characters of what to avoid, 0 without it; `known: false`: a model without a description gets the plain set.

### Misc

| cmd | args | result |
| --- | --- | --- |
| `ping` | – | `{ mock: bool }` |
| `app_paths` | – | `{ home, threads, scratch, logs, no_folder }` — Prism's folders (`logs`: where `prism.log` is) |
| `log_client_error` | `{ kind, message, source?, line?, transport? }` | `null` — a UI script error for `prism.log` (handled by the transports, Tauri and the dev server; the UI sends a few per session) |
| `background_list` | `{thread_id?}` | `BackgroundJob[]` (a conversation's, or all) |
| `background_output` | `{id, from?}` | `{text, next, skipped, job}` — output after byte `from` (the newest 64 KB; `skipped` bytes were dropped) |
| `background_stop` | `{id}` | `BackgroundJob` after it stopped (null: unknown id) |
| `checkpoint_usage` | – | `{ bytes, stores, orphan_bytes, orphan_stores }` — space under `$PRISM_HOME/checkpoints`; orphans are stores of work folders no saved conversation uses. Measured on a blocking thread |
| `clear_checkpoints` | `{ all? }` | `{ removed: {stores, bytes}, usage }` — deletes the orphan stores, or every store with `all: true` (no restore point is left; drop `checkpoints` from loaded views) |
| `allow_outside_sandbox` | `{ kinds: ["xcrun simctl"] }` | `null` — adds them to `[sandbox] outside`, emits `config_changed`. Fails for a kind that can't be let out for good |
| `sandbox_status` | – | `{ available, backend, platform }` — whether agent commands can be sandboxed here (`backend: "seatbelt"` on macOS; `available: false` on Linux and Windows for now). The mock answers `available: false` with `PRISM_MOCK_SANDBOX=unavailable` |
| `dictation_status` | `{ lang }` | `{ available, installed }` — whether the microphone can be offered for this language (`zh-TW`, `en-US` …): needs the Mac app on macOS 26 or later; `installed` is false until Apple's voice model has been fetched |
| `dictation_start` | `{ lang }` | `{ id }` — starts `prism-dictate` (`app/src-tauri/dictate`), which listens; a dictation that was going is dropped. Then `dictation` events |
| `dictation_stop` / `dictation_cancel` | `{ id }` | `null` — finishes (the last words still come, then `done`) or drops that dictation. The microphone is off when the program ends |
| `list_agents` | `{cwd?}` | `{ agents: [{name, description, instructions, read_only, tools?, model?, path?}], user_dir, project_dir }` — subagent types (built-ins have no `path`) |

### SSH hosts

Hosts live in `config.toml` (`[ssh]`, `[ssh_hosts.<id>]`) and change only
through these commands (a whole-config `save_config` keeps them).

| cmd | args | result |
| --- | --- | --- |
| `ssh_hosts` | – | `[{id, label, host: SshHost, target, access, production, status, facts?, used_by}]` |
| `save_ssh_host` | `{id?, old_id?, host}` | `{id, host}`; a new host without `id` gets one from its label. Validation errors are `{code, message, field}` JSON |
| `delete_ssh_host` | `{id}` | `null` (its connection closes) |
| `save_ssh_settings` | `{ssh}` | `null` (`[ssh]`: `idle_close_mins`, `audit`, `read_allow`, `deny`, `ssh_path`) |
| `ssh_import_candidates` | – | `[{alias, hostname, user, port, proxy_jump, already, file}]` from `~/.ssh/config` (or `$PRISM_SSH_CONFIG`) and `ssh -G` |
| `ssh_test` | `{id}` or `{host}` (unsaved) | `{ok, latency_ms?, facts?, effective, error?}`; never rejects on an ssh failure. A saved host stays connected |
| `ssh_connect` / `ssh_disconnect` | `{id}` | host status (`error` on failure) |
| `ssh_status` | – | host statuses |
| `ssh_prompt_answer` | `{request_id, answer: string \| null}` | `bool` (false: it no longer waits); `null` cancels |
| `ssh_audit` / `ssh_audit_clear` | `{host?, limit?}` / – | audit entries, newest first / `null` |
| `ssh_restore_preview` | `{thread_id, backup}` | `{host, host_label, path, diff, expect}`: the diff from the file now back to the backup |
| `ssh_restore` | `{thread_id, backup, expect}` | `FileChange` (with a new `backup`, so it can be undone); refused if the file changed since the preview |

Tauri-only extras: `pick_folder` → `string|null` (native dialog); `save_text_file` `{name, text, ext?, label?}` → `string|null` (save dialog that writes `text`, e.g. a Markdown or CSV export; null when cancelled — the browser dev server downloads the file instead).

## Mock data

`prism-devserver --mock` (no engine, no network) starts with (unless
`$PRISM_HOME/config.toml` has providers):

- `qwen` (Qwen intl, has key, default model `qwen4-max`, image capability),
- `anthropic` (no key → `verify_provider` fails with `auth_failed`),
- `ollama` — LAN Ollama at `192.168.1.20` (models with `loaded` /
  `server_default` / `configured` contexts, price 0),
- `ollama-2` — Ollama Cloud (has key, no prices),
- `lmstudio` — local LM Studio that is not running (`connection_refused` for
  `list_models`, `verify_provider`, `sync_models`, `check_endpoint`).

`check_endpoint` in the mock: `server:"lmstudio"` → refused; host `10.0.0.9` →
answers like LM Studio (`server_mismatch`); `location:"cloud"` without
`api_key`/`provider_id` → `needs_key`; anything else → an Ollama with 4 models.
Of the image commands the mock only answers `image_models`, `video_models` and
`image_sessions` (and `image_library`), the last three empty.
A prompt with `subagent`, `parallel`, `子任務` or `平行` runs three subagents
at once (two explorers and a worker whose edit asks for approval). A prompt with
`server`, `dev server`, `伺服器` or `serve` leaves an `npm run dev` running in
the background, reads its log and shows the list and the output tab.
A prompt with `400` or `bad request` fails with a provider 400 (the error is
kept in the record like the engine does). A prompt with `table` or `表格`
answers with two GFM tables (a numeric benchmark, and cells with a pipe, a
comma, quotes and a line break); in a group the lead answers with them in the
room. A prompt with `简体`, `簡體` or `simplified` answers (and thinks) in
Simplified Chinese, with a fenced code block, inline code, a bare path, URLs
and a `$ ` command line that hold Simplified characters too (for the 台灣繁體
display, which must leave those alone) — in a group the lead answers with it
in the room; `日本語` or `japanese` answers in
Japanese. `Op::Regenerate` works like the engine's (the old answer kept in
`replies`, `restore_checkpoint` emits `checkpoint_restored` first): a chat
prompt is answered with a different scripted text per `adjust` (English for
`english` …), an agent prompt (`file`, `寫` …) runs its script again with its
checkpoint (`turn_checkpoint`). `search_threads`, `list_pins` and
`set_pinned` work on the in-memory threads (pins are not written to disk). `checkpoint_usage` starts at 343 MB
in 6 stores, 205 MB of it in 4 orphans; `clear_checkpoints` subtracts from
that (`all` also empties every mock record's `checkpoints`), and the scripted
checkpoints follow `[checkpoints] enabled`.
Groups are real in the mock (`groups.json` under `$PRISM_HOME`). A message in
a group conversation runs a scripted group run: the lead writes the shared plan,
hands work to the first writer and the image member at once (the image member
copies a sample picture into `assets/generated/` of the work folder), the
writer asks the person a `taste` question (answer it or take the default), then
the first reviewer looks read-only and the lead sums up. A prompt with
`budget` or `預算` pauses the run before the reviewer (assignment budget).
`@Member …` goes to that member directly.
`read_attachment` and `extract_document` are real in the mock too: they read
the file you give them (no engine needed).
Two fake SSH hosts: `staging` (asks to trust its host key the first time,
then connects) and `old-box` (read only; fails with `host_key_changed`); a
host with a key file asks for its passphrase. `PRISM_MOCK_SSH=offline` makes
every host refuse. A prompt with `ssh`, `遠端`, `主機`, `staging`, `remote` or
`nginx` works on the conversation's attached host: two reads, a config
write with diff approval (and a backup for `ssh_restore`), and a reload
that asks.

## Environment

- `PRISM_HOME` — data dir (default `~/.prism`).
- `PRISM_NO_KEYRING` — keep keys as plaintext `api_key` in `config.toml` (dev / CI).
- `PRISM_MCP_CALLBACK_PORT`: port the browser returns to after signing in to an MCP server (default 14562; 0: any, for tests).
- `PRISM_OFFLINE_CATALOG` — never download models.dev data (cache / built-in snapshot only).
- `PRISM_SSH_CONFIG` — an ssh config file to import from and to pass to every `ssh` (`-F`) instead of `~/.ssh/config` (tests, dev servers).
- `PRISM_MOCK_SSH=offline` — the mock's hosts all refuse the connection.

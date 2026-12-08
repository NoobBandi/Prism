# Prism

**A desktop AI coding agent: a Rust agent engine in a Tauri 2 app.**

Prism reads, edits and runs commands in your project folder. Before it changes anything, it asks you first. It works with any OpenAI-compatible, Anthropic, Gemini or OpenAI Responses endpoint — cloud or your own Ollama / LM Studio on the LAN. Your API keys are stored in the OS keyring.

> **Status: preview (v0.2.0).** It is developed and tested mainly on macOS. Windows and Linux builds are produced by the release pipeline but have seen little manual testing.

![Prism home screen](docs/screenshots/home.jpg)

| Conversation | Plan dock |
| --- | --- |
| ![A finished agent turn](docs/screenshots/chat.jpg) | ![The plan dock rising out of the composer](docs/screenshots/plan-dock.jpg) |

![The Garden view](docs/screenshots/garden.jpg)

> The UI language follows your settings (English or Traditional Chinese). The screenshots were taken with the built-in mock backend, so no real provider was called.

---

## Credits: built on Obsidian Prism

Prism's interface **began as a fork of [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) (黑曜棱镜) by [RMvdesi](https://github.com/RMvdesi)**. Obsidian Prism is an optical UI, motion and thought suite for the Antigravity editor, licensed under GPL-3.0-only.

What Prism took from Obsidian Prism:

- **Copied unchanged** (only a header comment added): the design tokens and component styles (`v2-tokens.css`, `v2-components.css`), the motion engine, the glyph-ripple field, the context vial, the reasoning-effort slider, the dual pixel-mascot rig, the animated icons, and the logo.
- **Adapted**: the sidebar, conversation stream and composer started from Obsidian Prism's DOM structure and class names. The home-screen ripple, the context popover, the effort-slider adapter and the model picker are based on its code or its visual language.

What the Prism project changed afterwards (from 2026-11-28):

- Took the UI out of the Antigravity host and rebuilt it as a standalone Tauri 2 app, driven by its own Rust agent engine instead of the host editor.
- Rewrote or added most screens:
  - the "Facets" model picker
  - the code-block-aware composer and the plan dock
  - tool cards, the approval dialog and the inspector panel
  - the Projects page and image generation
  - Settings
  - the 3D voxel Garden, where the mascots also roam across the other views
- Restyled toward a calmer look and added full English and Traditional Chinese localisation.

Each changed file says so in its header, with the dates. The complete per-file list is in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Obsidian Prism's own `NOTICE` and `THIRD_PARTY_NOTICES.md` are kept unchanged in [`licenses/obsidian-prism/`](licenses/obsidian-prism/), as its license terms require. Attribution is also shown in the app under **Settings → About**.

> Prism is an independent project. It is **not** an official Obsidian Prism release and is **not endorsed by RMvdesi** or the Obsidian Prism project.

Obsidian Prism itself builds on MIT-licensed work by [0DNANCY/agy-claude-style](https://github.com/0DNANCY/agy-claude-style), [LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider](https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider), [wp3171216237/dsh-TUI](https://github.com/wp3171216237/dsh-TUI) and [ATtacK030130/antigrative-dashboard](https://github.com/ATtacK030130/antigrative-dashboard). Their notices are reproduced in `THIRD_PARTY_NOTICES.md`.

Prism also bundles these libraries:

| Library | License |
| --- | --- |
| [marked](https://github.com/markedjs/marked) | MIT |
| [DOMPurify](https://github.com/cure53/DOMPurify) | Apache-2.0 / MPL-2.0 |
| [three.js](https://github.com/mrdoob/three.js) | MIT |
| [SunCalc](https://github.com/mourner/suncalc) | BSD-2-Clause |
| [LobeHub Icons](https://github.com/lobehub/lobe-icons) | MIT |

---

## Features

### Agent engine (Rust)

- **Providers**
  - Supported APIs: OpenAI Chat Completions–compatible (OpenAI, DeepSeek, OpenRouter, Ollama, LM Studio, vLLM, DashScope…), Anthropic Messages, Google Gemini, and OpenAI Responses.
  - Model metadata comes from [models.dev](https://models.dev).
  - Curated presets for the popular cloud and Chinese providers: pick one, paste a key. Self-hosted servers are described by what they are (Ollama, LM Studio, llama.cpp, vLLM…) and where they run (this machine / LAN / cloud), which decides the default port, the model list, the context window and the price. Addresses are normalised (missing scheme, missing port, a pasted `/v1/chat/completions`), and the form shows the exact URL that will be called.
  - Endpoint checks come back as localised sentences (`connection refused`, `401`, `rate limited`…) rather than raw HTTP text, and a server that is not the type you picked is reported as a warning instead of a dead end.
- **Tools**: `read_file`, `list_dir`, `grep`, `write_file`, `apply_patch`, `shell`, `update_plan`.
- **Approval policies**
  - Three levels: **Always ask**, **Ask for risky actions only**, **Full auto**.
  - Writes are limited to the workspace.
  - Shell commands go through an allow-list and a deny-list. Writes to sensitive paths (`.git/`, `.env*`, `.ssh/`, keys) always ask.
- **Build / Plan modes**
  - Interject while the agent is running, or cancel it at any time.
  - The step limit and reasoning effort are configurable (off / low / medium / high).
- **Context**
  - Token metering and automatic compaction.
  - `AGENTS.md` in the project is loaded into the instructions.
- **Checkpoints**: before each change, the engine snapshots the workspace in a hidden shadow git repository. You can restore any checkpoint from the timeline.
- **Conversations** are saved as JSON under `~/.prism`.

### Desktop app (Tauri 2, plain ES modules, no bundler)

- **Streaming conversation**
  - Markdown, collapsible reasoning with optional translation, tool cards, cost and tokens/s.
  - A context ring shows how full the context window is.
  - Auto-follow: the stream follows the answer while you sit at the bottom, and stops the moment you scroll up (a pill takes you back). Long thinking and tool runs collapse into one line.
- **Composer**
  - Typing <code>```</code> turns into a code block on the spot; language detection, paste support and IME-safe Enter.
  - A slash menu, file attachments, a model picker and a reasoning-effort slider.
  - The draft (text and attachments) is kept per conversation.
- **Attachments**: drag, paste or pick images, code and text files, PDF and Word (`.docx`). PDF/DOCX text is extracted in Rust, so any model can read it; images are only sent to models that can see them, and Prism asks when the current one cannot.
- **Settings → Providers**: add, edit, duplicate and delete providers without touching a config file — a preset palette, one address field, model selection, per-model context windows and capability corrections, and a live status light per server.
- **Plan dock**: rises out of the composer while the agent works through a plan.
- **Inspector panel**: plan history grouped by run, checkpoints and run details.
- **Projects page**: name a folder, add instructions specific to it, and see all of its conversations in one place.
- **Image generation**: DashScope Wan / Qwen-Image, with a per-session image library.
- **Garden**: a 3D voxel island in real Taipei time and weather. Two pixel pets live there and can also wander around the other views.
- **Languages**: English and Traditional Chinese.
- **Power**: while the window is hidden Prism stops polling, redraws, mascot work and ripple animation, and it does not re-ping a model that is already loaded on your local server.

---

## Download

Pre-built bundles are attached to each [GitHub release](https://github.com/NoobBandi/Prism/releases):

| Platform | File |
| --- | --- |
| macOS (Apple Silicon) | `Prism_<version>_aarch64.dmg` |
| Windows | `Prism_<version>_x64-setup.exe` |
| Linux | `.deb` / `.AppImage` |

The builds are not signed with a paid Apple or Microsoft certificate yet:

- **macOS**: the app is ad-hoc signed but not notarized. The first time you open it, macOS says it cannot verify the developer. Click **Done**, then go to **System Settings → Privacy & Security** and choose **Open Anyway**. You can also clear the quarantine flag from a terminal:

  ```bash
  xattr -dr com.apple.quarantine /Applications/Prism.app
  ```

- **Windows**: SmartScreen will show a warning. Choose **More info → Run anyway**.

---

## Build from source

Requirements:

- Rust 1.80+ ([rustup](https://rustup.rs))
- Node.js 20+
- `git` on your PATH (used for checkpoints)
- On Linux, the [Tauri system dependencies](https://tauri.app/start/prerequisites/#linux)

```bash
git clone https://github.com/NoobBandi/Prism.git
cd Prism

# Desktop app
cd app
npm install
npx tauri dev            # run in development
npx tauri build          # release bundle in target/release/bundle/
cd ..

# Browser UI against the real engine: http://127.0.0.1:7878/
cargo run -p prism-bridge --bin prism-devserver
# …or against scripted mock events (no provider needed)
cargo run -p prism-bridge --bin prism-devserver -- --mock

# Terminal front-end
cargo run -p prism-cli                          # interactive REPL
cargo run -p prism-cli -- exec "fix the failing tests"
```

## Configuration

Settings live in `~/.prism/config.toml`. Set the `PRISM_HOME` environment variable to use a different directory. You can also edit most of these settings in the app under **Settings**.

```toml
default = { provider = "deepseek", model = "deepseek-chat" }
approval_policy = "dangerous_only"   # always_ask | dangerous_only | full_auto

[providers.deepseek]
preset = "deepseek"                  # curated preset this provider came from
kind = "openai_compat"               # openai_compat | anthropic | gemini | openai_responses
base_url = "https://api.deepseek.com" # the root; Prism adds the API path
auth = "bearer"                      # bearer | x-api-key | api-key | x-goog-api-key | none
api_key_env = "DEEPSEEK_API_KEY"     # optional: read the key from this variable
enabled_models = ["deepseek-chat", "deepseek-reasoner"]   # what the model picker offers
```

A self-hosted server says what it is and where it runs:

```toml
[providers.ollama-lan]
preset = "ollama"
kind = "openai_compat"
base_url = "http://192.168.1.20:11434"
location = "lan"                     # local | lan | cloud
server = "ollama"                    # ollama | lmstudio | vllm | …
enabled_models = ["qwen3:32b"]

[providers.ollama-lan.model_overrides."qwen3:32b"]
context = 32768                      # the window you gave the server
tools = true                         # also: vision, reasoning, max_output, name
```

Older configs keep loading: `default_provider`/`default_model`, `models` and
`context_windows` are migrated to the shape above on the next save.

Store the key in the OS keyring. The key is read from stdin, so it does not end up in your shell history:

```bash
cargo run -p prism-cli -- config set-key deepseek
```

Prism looks for a key in this order:

1. the environment variable named by `api_key_env`
2. the OS keyring
3. a plaintext `api_key` in the config file (not recommended)

---

## Repository layout

```text
crates/protocol   Types shared by the engine and UI: messages, model requests, stream events, ops
crates/config     ~/.prism/config.toml, provider presets, endpoint resolving, keyring access
crates/engine     The agent engine
  provider/         OpenAI-compatible, Anthropic, Gemini, OpenAI Responses, models.dev catalog
  agent/            Thread loop (one tokio task per conversation), cancel, interject, build/plan
  tools/            Tool trait, registry and the built-in tools
  policy/           Approval levels, workspace sandboxing, command rules
  context/          Token metering, compaction, AGENTS.md
  store/            Conversation store, shadow-git checkpoints
crates/cli        `prism` terminal front-end (REPL / exec)
crates/bridge     UI bridge shared by Tauri and the dev server, PDF/DOCX/text attachment
                    extraction, plus `prism-devserver` (real and `--mock`)
app/src-tauri     Tauri 2 shell
app/ui            The Prism UI (plain ES modules, no bundler)
docs/BRIDGE.md    UI ↔ engine call protocol
licenses/         Preserved upstream notices
```

## Development

```bash
cargo test --workspace --exclude prism-app    # engine, config, bridge, CLI tests
for f in $(find app/ui/js -name '*.js'); do node --check "$f"; done   # UI syntax check
```

Two GitHub Actions workflows run automatically:

- **Verify** runs on every push and pull request. It runs the tests on Linux and macOS, type-checks the desktop shell, and syntax-checks the UI.
- **Release Bundles** runs when a `v*` tag is pushed. It builds the installers for macOS (Apple Silicon), Windows and Linux and publishes them to a GitHub release.

---

## License

Prism is free software, licensed under the **GNU General Public License v3.0 only** (see [`LICENSE`](LICENSE)). The license is inherited from Obsidian Prism. See [`NOTICE`](NOTICE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for attribution and the licenses of the bundled components.

Model and provider logos are trademarks of their respective owners. They are shown only to identify which model is in use.

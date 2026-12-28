<h1 align="center">
  <img src="docs/media/banner.webp" alt="Prism: an agentic development environment for any model" width="100%" />
</h1>

<p align="center">
  <a href="https://github.com/NoobBandi/Prism/actions/workflows/verify.yml"><img src="https://github.com/NoobBandi/Prism/actions/workflows/verify.yml/badge.svg" alt="Verify" /></a>
  <a href="https://github.com/NoobBandi/Prism/releases"><img src="https://img.shields.io/github/v/release/NoobBandi/Prism?include_prereleases" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-blue" alt="License: GPL-3.0-only" /></a>
</p>

<p align="center">
  <a href="https://github.com/NoobBandi/Prism/releases"><b>Download</b></a> ·
  <a href="docs/FEATURES.md">Features</a> ·
  <a href="docs/CONFIGURATION.md">Configuration</a> ·
  <a href="docs/releases/">Release notes</a>
</p>

**Prism is a desktop agentic development environment (ADE): a Rust agent engine in a Tauri 2 app.**

Prism reads, edits and runs commands in your project folder, and asks before it changes anything. Bring your own model: any OpenAI-compatible, Anthropic, Gemini or OpenAI Responses endpoint, your ChatGPT plan, or your own Ollama / LM Studio server. API keys stay in the OS keyring.

> **Preview.** Developed and tested mainly on macOS. Windows and Linux builds are published but have seen little manual testing.

<picture>
  <source srcset="docs/media/demo.webp" type="image/webp" />
  <img src="docs/media/demo.gif" alt="A discount bug in Prism: the agent finds the cause, shows its change for approval, runs the tests, sums up the fix, and the diff opens in the workbench" width="100%" />
</picture>

<sub>Both recordings on this page show Prism editing real files and running real tests. The model's replies are scripted.</sub>

## Highlights

- **Any model.** Cloud presets (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Qwen…), self-hosted servers on this computer or your LAN, and sign-in with a ChatGPT plan.
- **You stay in control.** Three approval levels, a sandbox that keeps commands writing only in the workspace (macOS), and a checkpoint before every change that you can roll back.
- **A workbench beside the chat.** Open changed files as diffs, edit code, read PDFs, Word, spreadsheets and slides, or browse the web.
- **Projects.** Give a project a name, a line about what it is and a work folder; its conversations stay together, and the AI knows what it is working on.
- **Connectors.** Sign in to services such as Notion, GitHub, Linear or Canva in your browser, and the model can use them in a conversation.
- **Extensible.** MCP servers, Skills and custom subagents, in the same formats Codex and Claude use.
- **Groups.** A team of AIs in one room: a lead and members on their own models, who answer as you @ them, hand work to each other and ask you with choices. A group shows its members' faces, a picture of yours, or an icon an image model draws right in the room (`/icon a cup of coffee`, or just ask).
- **Keep working.** In a group or an ordinary chat, turn a message into a standing order: the agents work in bursts for hours, rest at no cost in between, wake on time or on events, and stay within spending limits.
- **Your servers over SSH.** Attach hosts to a conversation and the agent can run commands and read and edit files on them, using your own `ssh` setup. Every host has its own access level, writes show a diff first and can be restored, and passwords and keys never reach Prism or the model.
- **Documents.** Linked notes in a folder of plain Markdown files, written in place with live formatting, tables and pictures, with links both ways and a graph of how they connect. The AI can search, read and write them, and asks before it changes one. Off until you switch it on in Settings › Features.
- **Images and videos (Preview).** Make pictures and videos with DashScope, OpenRouter, Google Gemini and OpenAI models on your own keys, all kept in one library.
- **Subagents and background processes.** The agent can hand tasks to subagents that work in parallel with their own context and report back, and leave a dev server or a long build running while it carries on. The inspector's Background tab lists both.
- **Pleasant to use.** Plan dock, collapsible thinking, attachments, math, English and Traditional Chinese, and updates that install themselves.

See [docs/FEATURES.md](docs/FEATURES.md) for the full list.

### A team in one room

The lead splits the request, two members work on it at the same time, and you approve what needs approving.

<picture>
  <source srcset="docs/media/groups.webp" type="image/webp" />
  <img src="docs/media/groups.gif" alt="A group in Prism: the lead hands one job to the engineer and one to the writer, both work at once, the engineer asks to run the tests, and the lead reports back" width="100%" />
</picture>

### Notes the AI can work on

![The Documents page: a list of notes, a note with links, a table and a checklist, and a graph of the notes around it](docs/screenshots/documents.jpg)

### Any provider

![OpenRouter's models grouped by maker in Settings](docs/screenshots/providers.jpg)

## Install

Download the latest build from [Releases](https://github.com/NoobBandi/Prism/releases):

| Platform | File |
| --- | --- |
| macOS (Apple Silicon) | `Prism_<version>_aarch64.dmg` |
| Windows | `Prism_<version>_x64-setup.exe` |
| Linux | `.deb` / `.AppImage` |

The macOS app is signed and notarized by Apple. The Windows build is not signed yet: on the SmartScreen warning, choose **More info → Run anyway**.

From v0.2.8 on, Prism updates itself.

## Getting started

1. Open Prism. With no provider configured, the home screen offers popular cloud presets and self-hosted servers.
2. Paste an API key (or, for a self-hosted server, enter its host).
3. Choose a working folder and describe the task.

Settings live in `~/.prism/config.toml` and can be edited in the app under **Settings**. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the file format and where keys are read from.

## Build from source

Requires Rust 1.80+, Node.js 24+ and `git`.

```bash
git clone https://github.com/NoobBandi/Prism.git
cd Prism/app
npm install
npx tauri dev
```

The full development setup (mock backend, CLI, tests, repository layout) is in [CONTRIBUTING.md](CONTRIBUTING.md#development-setup).

## Documentation

- [Features](docs/FEATURES.md)
- [Configuration](docs/CONFIGURATION.md)
- [Release notes](docs/releases/)
- [UI ↔ engine bridge protocol](docs/BRIDGE.md)

## Contributing

Bug reports, ideas and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Credits

Prism's interface began as a fork of **[Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) (黑曜棱镜) by [RMvdesi](https://github.com/RMvdesi)** (GPL-3.0-only), and was then rebuilt as a standalone Tauri app with its own Rust engine. Prism is an independent project: it is **not** an official Obsidian Prism release and is **not endorsed by RMvdesi** or the Obsidian Prism project.

What was copied, what was adapted, and the bundled libraries (marked, DOMPurify, LobeHub Icons, CodeMirror, PDF.js, KaTeX…) are listed file by file in [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Attribution is also shown in the app under **Settings → About**.

## License

[GPL-3.0-only](LICENSE), inherited from Obsidian Prism. Model and provider logos are trademarks of their respective owners and are shown only to identify which model is in use.

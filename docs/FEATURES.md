# Features

The full feature list. For what changed in each version, see the [release notes](releases/).

## Agent engine (Rust)

### Providers

- Supported APIs: OpenAI Chat Completions–compatible (OpenAI, DeepSeek, OpenRouter, Ollama, LM Studio, vLLM, DashScope…), Anthropic Messages, Google Gemini, and OpenAI Responses.
- Built-in presets for popular cloud providers (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Qwen, Kimi, Z.ai, MiniMax…), including regional and coding-plan variants: pick one and paste a key. Other providers come from the [models.dev](https://models.dev) catalog, which also supplies model metadata.
- Self-hosted servers (Ollama, LM Studio, llama.cpp, vLLM, LocalAI, KoboldCpp, mlx-lm): you pick the server and where it runs (this computer, another computer, or Ollama Cloud) and type the host. Prism fills in the port and API path, reads the real context window and loaded models, and prices them at zero. There is no auto-discovery, because your server may well be on another machine.
- **Sign in with ChatGPT**: use the usage included in a ChatGPT Go, Plus, Pro or Business plan instead of an API key. Plan models are listed under **Subscriptions**, apart from the API providers.
- Addresses are normalised (missing scheme or port, a pasted `/v1/chat/completions`), and the exact URL that will be called is shown.
- Errors come back as plain sentences (connection refused, wrong key, rate limited…) instead of raw HTTP text. The error stays in the conversation, with its code, HTTP status and the server's message under **Details**, also after reopening it or restarting Prism; it is never sent to a model.
- **Switching models in a conversation**: the next model gets the whole conversation, in a form it takes (tool call ids and reasoning differ between services). Each model has its own prompt cache, so its first request reads everything at the full price.
- **Prompt caching** on OpenRouter: Claude and the Qwen models that need it are marked for caching, and a conversation stays with one upstream provider. Cache reads and writes count at their own price.
- Settings changes (step limit, shell rules, output limit) reach conversations that are already open, at their next model request.

### Tools

- Built in: `read_file`, `list_dir`, `grep`, `repo_map`, `write_file`, `apply_patch`, `shell`, `update_plan`, `web_fetch`.
- **Repo map** (`repo_map`): an outline of the project's files and their most-used definitions, ranked with PageRank over which files use which names (the approach of Aider's repo map) and fitted to a token budget, so the model finds its way around a large project without reading every file. It can focus on files, folders or symbol names, or map one folder. Symbols for Rust, Go, Python and JavaScript/TypeScript (no parser libraries: a small lexer and line rules); other files by name. Respects `.gitignore`, skips dependencies, build output, binary and minified files, caps the scan at 20,000 files and 10 seconds, and rereads only changed files. A short map also goes into the first message of each new conversation, made once so the prompt cache stays valid; switch it off in **Settings › General › Repo map**.
- **Background processes**: `shell` with `background: true` leaves a command running — a dev server, a watcher, a long build — and returns at once with its id (and its address once it prints one). A foreground command that reaches its timeout moves to the background instead of being killed (not a `sleep`). The agent reads what it printed since its last look with `shell_output` and stops it with `shell_stop`, both without asking. They outlive the turn (interrupting the agent leaves them running), stop when you stop them, the conversation is deleted or Prism quits, and one a subagent started stops with it. Output is kept in memory (the newest 1 MB per process); at most eight run at once per conversation.
- Provider-hosted web search for OpenAI (Responses API) and Anthropic models, with the sources shown in the conversation. On Claude Opus and Sonnet 4.6 and later (and Haiku 5.5, Fable, Mythos) Anthropic's search filters the results with code before they reach the context (dynamic filtering, `web_search_20260318`), up to 20 searches a turn; older models use the plain search, up to 10. A custom Chat Completions server that searches the web itself can be used the same way: enter its tools' names under **Web tools** in the provider's advanced settings. A long search that the API pauses (`pause_turn`) goes on by itself. It can be turned off in **Settings › General › Web**.
- **Connectors** (Settings › Connectors): sign in to Notion, GitHub, Linear, Atlassian, Canva, Supabase, Sentry, Cloudflare or Hugging Face in your browser, and the model can use them in a conversation. GitHub shows a short code to paste on its page. Each service lists what it can read and what it can change; actions can be switched off one by one, and a service can be paused or disconnected. Sign-ins stay on this computer.
- **MCP servers** (Settings › MCP): local commands or remote URLs. Paste a URL, a command, a `claude mcp add` line or an `mcpServers` block and Prism fills in the rest; servers from Claude, Cursor and Codex on the same computer can be added with one click, and so can a few suggested ones. Servers that use OAuth are signed in to in your browser. Typed tokens are kept in the OS keyring. Each tool can be switched off on its own, and Prism asks before an MCP tool runs unless the server marks it read-only.
- **Skills** (Settings › Skills): folders with a `SKILL.md`. Write one in a form, or add one from a folder, a `.zip` or your Claude and Codex skills. Found in `~/.prism/skills`, `~/.agents/skills` and the project's `.agents/skills` or `.prism/skills`. The model loads one when a task matches, or type `$` to pick one. The format is the one Codex and Claude use.
- **Subagents** (`spawn_agent`): the agent can hand a task to a separate agent with its own fresh context, which returns only its report, so search results and logs stay out of the conversation. The model decides how many to start; up to four run at the same time and the rest wait their turn (`[agents] max_parallel` in `config.toml`). Built-in types: `general` (every tool) and `explorer` (read-only, but it can read web pages); add your own as Markdown files in the project's `.prism/agents/` or `~/.prism/agents/` (the format of Claude Code's agent files). Subagents inherit the conversation's model, folder and approval level, can't start subagents of their own, and their approval requests come to you like the agent's own. Switch them off in **Settings › General › Subagents**.

- **SSH hosts** (`ssh_exec`, `ssh_read_file`, `ssh_write_file`, `ssh_apply_patch`): add servers in **Settings › SSH Hosts** (type `user@host:port`, paste an `ssh …` command, or add the ones it finds in `~/.ssh/config`), then attach them to a conversation from the **+** menu; the agent reaches only the hosts attached there. Prism runs your own `ssh` (one shared connection per host on macOS and Linux), so ProxyJump, agents and keys work as in a terminal; agent, port and X11 forwarding are always off. Host-key, passphrase, password and one-time-code prompts open a Prism dialog and the answers go straight to `ssh`, never to the model or to disk. `sudo` works too: you approve each command, and when the host wants your password the approval turns into a field for it, in the conversation, with the command above it. A new host key is never accepted silently and a changed one is refused. Each host is **read only**, **ask** (the default) or **trusted**; simple read commands run without asking, remote writes show a diff first, are refused if the file changed since it was read, and keep a local copy to restore. Hosts marked production ask for every change. Remote actions are logged to `~/.prism/ssh/audit.jsonl`. Locally, `ssh`, `scp` and `rsync` through the shell always ask, even in Full auto.

### Safety

- Three approval levels: **Always ask**, **Ask for risky actions only**, **Full auto**.
- An approval request shows all of what it asks for: the whole command, arguments or diff, each file under its own name, and how many lines are still below. Characters that could reorder or hide text are written out, such as `⟨U+202E⟩`.
- Writes are limited to the workspace.
- **Sandbox** (macOS): shell commands and background processes run inside macOS Seatbelt, as in OpenAI Codex. They can read everything but write only in the conversation's folder, its git repository (not the hooks or config), temp folders and build-tool caches, so `cargo build`, `npm install`, `git commit` and `python -m venv` work; Prism's own folder stays read-only, a scratch conversation's folder excepted. The network is on by default; switched off, commands reach only localhost. When the sandbox stops a command, Prism asks — at every approval level, with “Always allow” to be asked only once for each kind of command — whether to run it again outside the sandbox, and tells the model what happened if you say no. **Settings › General › Sandbox**; on Linux and Windows commands run as before and Settings says the sandbox isn't available there. MCP servers are not sandboxed.
- Shell commands go through an allow-list and a deny-list. Writes to sensitive paths (`.git/`, `.env*`, `.ssh/`, keys) always ask.
- **Checkpoints**: before each change, the engine snapshots the workspace in a hidden shadow git repository, and you can restore any checkpoint from the timeline. Changes made through shell commands are included, and so are a subagent's edits (one snapshot before subagents that may write). Tools that can't change files, such as `web_fetch`, take no snapshot. Very large folders (a whole drive, your home folder, over 50,000 files or 1 GB) run without checkpoints, and files over 20 MB are left out. **Settings › General › Checkpoints** turns them off and shows the space they use, with **Free unused** (snapshots of folders no conversation uses any more) and **Clear all** (asks first; restore buttons go away with them).

### Agent loop

- **Build / Plan** modes. Plan mode offers only tools that can't change anything (reading files and web pages). Interject while the agent is running, or cancel it at any time.
- Configurable step limit and reasoning effort (off / low / medium / high).
- Token metering and automatic compaction of the context.
- `AGENTS.md` in the project is loaded into the instructions.
- Conversations are saved as JSON under `~/.prism`.

## Desktop app (Tauri 2, plain ES modules, no bundler)

### Conversation

- Markdown, math (KaTeX), reasoning with optional translation, tool cards, cost and tokens/s.
- A context ring shows how full the context window is.
- The view follows the answer while you are at the bottom and stops as soon as you scroll up; a pill counts what arrived and takes you back.
- Thinking and tool runs are collapsed by default, with a live status line ("thinking · 12 s", "running shell").
- File tool calls show their `+/−` line counts, and a turn that wrote files ends with an "Edited N files" card.
- **Background processes** show as a chip under the input box ("1 background process running"; it says when one exited with an error): open it for the list — command, state, address with Open, last line — and Stop. A process's output opens in the workbench as a tab that follows it until it ends, with Follow and Stop. The `shell` row that started it shows its state and links to the output.
- **Subagent cards**: each subagent gets a card with its type, task, what it is doing right now, its steps, tokens and time; subagents started together share a group ("3 subagents · 2 working"). Unfold a card to read its task, every step and its report. An approval a subagent needs names the subagent, and its edits count in the turn's file card. Reopened conversations show the subagents' steps too.
- Your messages can be copied, edited, or rewound to (which removes everything after them). Editing offers **Save only** (just the words change) or **Save and answer again**.
- **Regenerate** under the latest reply, with a menu of adjustments (shorter, more detailed, more formal, more casual, say it differently, in English, in Traditional Chinese) that apply to that run only. A turn that changed files first offers to restore its checkpoint. Every answer is kept: a ‹ 1/2 › switcher brings an earlier one back (on the latest turn the conversation continues from the one shown; on earlier turns it is for reading).
- **Simplified Chinese shown as Taiwan Traditional** (OpenCC s2twp, Taiwan phrasing) for replies, thinking and group-room bubbles, with a 原文 / 繁體 toggle per reply. Code, paths, URLs and commands stay as written, and what is saved or exported is the original. **Settings › General › Language**; on by default in Traditional Chinese.
- **Plan dock**: rises out of the composer while the agent works through a plan.

### Composer

- Typing <code>```</code> turns into a code block on the spot; language detection, paste support and IME-safe Enter.
- A slash menu, a model picker with favourites and recent models, and a reasoning-effort slider. An eye marks the models that can see images, and a tab lists just those; a model nobody says anything about reads “Vision unknown” and can be marked by hand in its provider’s settings. Models that are for something else (speech, pictures, embeddings, reranking…) stay out of the model menus; the provider’s page says what each is for, and it can be corrected there under Advanced.
- A **+** menu to attach files (also ⌘U) and switch Skills and MCP servers on and off.
- The working folder and its git branch are shown under the box.
- The draft text is kept per conversation.
- **Dictation** (Mac app, macOS 26 or later): the microphone beside the send key writes what you say into the box, at the caret, while you speak; ✓ or Enter finishes, Esc drops it, and nothing is sent until you send it. The Mac's own speech recognition does the work, in the language Prism is set to: the sound stays on the computer and isn't saved. The first time, macOS asks for the microphone and the voice model is downloaded from Apple.
- **Attachments**: pick, drag or paste images, code and text files, PDF and Word (`.docx`). PDF and DOCX text is extracted in Rust, so any model can read it. Images are only sent to models that can see them, and Prism asks first when the current one cannot.

### Workbench

A panel beside the conversation:

- **Diffs** of the files the agent changed, one section per edit.
- **Editor** (CodeMirror 6) with tabs, highlighting, search, `⌘S` to save, and Quick Open (`⌘P`). Changes made on disk are picked up.
- **Document viewers** for PDF, Word, spreadsheets (`.xlsx`, `.xls`, `.ods`, CSV/TSV) and slides (`.pptx`).
- **Browser tabs** with an address bar, for docs or a local dev server.

### Documents

Linked notes in the way of Obsidian, on a page of their own. Off until you switch it on in **Settings › Features**.

- **Plain files**: a folder of Markdown files that you choose, with subfolders. Nothing is converted, so any other editor can open them. A change made outside while you write is noticed, both versions are kept, and earlier versions of every note can be brought back.
- **Writing**: the text is formatted where you write it; the marks show only where the caret is. A `/` menu, tables edited in place (rows and columns are added, moved and removed by hand), checklists, code and several tabs.
- **Formatting and colours**: select words and a bar offers bold, italic, underline, strikethrough, code, a link, and six colours for the letters or behind them, in tables too; one button takes all of it off again. ⌘B, ⌘I, ⌘U, ⌘E and ⇧⌘X do the same, ⇧⌘H gives the colour you used last. Underlined words are written as `<u>…</u>`. Highlights are written as Obsidian does (`==words==`, `==🟢words==`), coloured letters as `<span style="color:…">`, so both show there as well; highlights made in Obsidian show here.
- **Kinds of lines**: the same bar turns the selected lines into text, three sizes of heading, a list, a numbered list, to-dos, a quote, a callout or a block of code, and back. ⌥⌘0 to ⌥⌘6 do it from the keyboard. “/” at the start of a line offers these too, and a table, a picture, a link to a note and a divider.
- **Ask AI**: a tab of the panel beside the note (⌘J, or the button at the top right). It asks about the words you selected, or about the whole note when nothing is selected: improve, fix mistakes, shorter, longer, a list, translate, summarize, explain, or whatever you type, and you can go on from the answer. **Replace** puts an answer in the place of the words, **Insert below** under them. The buttons follow what you asked for: a question only gets an answer, new text (titles, a conclusion, a table) is there to be inserted, a changed passage to be replaced, and “any mistakes?” gets an answer with the corrected passage under it. A whole note is changed place by place: each change is listed with its reason and marked in the note, a click goes there, and you apply or skip it, or apply all (one ⌘Z takes them back). In a passage, click a marked change to leave it out of **Replace**. What changed can be shown word by word. Nothing in the note changes before you press one of these, and one ⌘Z takes it back. It uses the default model, without reasoning, or the model and reasoning effort you choose there, in the same picker as in a conversation; the conversations keep theirs. It shows the tokens it took. The model gets the words (at most 24,000 characters), up to 600 characters before and after them, the title of the note and your last questions about it; it has no tools. This works whether or not conversations may use your notes. The conversation is kept until Prism quits.
- **Links**: `[[Note]]`, `[[Note#Heading]]` and a link to any paragraph, list item or table with `[[Note#^`. Resting on a link shows what it leads to. When a note or folder is renamed or moved, the links to it can go along, and links to a heading follow when you or the AI give it other words.
- **Properties**: tags, aliases and other fields at the top of a note as a form, with links to click, a calendar for dates and the names your other notes use.
- **Pictures**: paste or drop them and they are kept in the folder, so they stay when the original is gone. On a Mac a file from the same disk takes no extra room. Drag a corner to change the width; the text behind a picture stays out of sight until you ask for it with a right click. One from the web loads only when you click it.
- **Finding your way**: a list you can arrange by hand, search in all notes and by tag, an outline, the notes that link to this one or mention its name, and a graph of all of them or of those around this one.
- **With the AI**: type `@` in a conversation or a group to name a note. The model can search and read your notes, and write, edit and move them; it asks first as for files, and each change can be taken back from its card. An answer can be kept as a note. Conversations can be kept away from the notes with a switch.

### Everything else

- **Window layout**: one titlebar band with the macOS window controls, then a sidebar that collapses away entirely: new chat (⌘N) and the other places (images, projects, groups) at the top, the conversations, and Settings at the foot. Search (⌘K) opens from the title bar.
- **Search (⌘K)** finds conversations by title, folder and model, and what was said in them (your messages and the answers): a snippet with the match and the date; choosing one opens the conversation at that message.
- **Conversations**: named by their model after the first answer (can be switched off), or by you (right-click → Rename); pin them to the top of the sidebar, delete several at once in select mode (a running one has to be stopped first), and export one as Markdown or as its JSON record. A conversation that waits for you (an approval, a password, a question) has a bell in its sidebar row.
- **Settings** open as a dialog over the app (⌘,), like Claude's: sections on the left with a search box that finds a setting by name and outlines it, the section on the right. Esc or a click outside closes it.
- **Settings → Providers**: cloud and self-hosted providers side by side with status and model count. Enable models, see and override their context and capabilities, and preview a model sync before applying it. Add providers from a ⌘K palette.
- **Inspector panel**: plan history grouped by run, checkpoints and run details.
- **Projects**: a project has a name, a line about what it is (the AI sees it too) and a work folder. Each is a card with these, git branch, latest conversations, last activity and whether one is running or waiting for you; **New project** at the top right asks for the name first, then the description and the folder; folders you used recently are offered. A project's own page has the full message box to start a conversation in it (files, model, Build / Plan, approvals; what you type stays there per project), what is in progress, its conversations, its instructions and its default SSH hosts. In its conversations the title bar shows the project's name before the title; click it to go back to the project. **New chat** (⌘N) starts outside any project, as does opening Prism; the pencil next to a project's name starts one in it. Pin the ones you use most.
- **Features** (Settings → Features): switch off Images or Groups if you do not use them, and Documents on. They leave the sidebar and the search; nothing is deleted. Groups at work are paused first.
- **Groups**: a room with a lead and up to eleven more members, each on its own model. Ask the room or @ a member; the lead hands out work, writers work side by side in their own copies of the folder, and questions and approvals come to you in the room. The info panel holds the members, work folder, spending limit, who answers and approvals.
- **Group icons**: the lead's face with two members behind it, or a picture of your own: upload one and drag it into place, or have an image model draw one in the room. Type `/icon`, with what you want after it or nothing at all, or ask in words and the lead has it drawn. Four pictures arrive as a message: tap one and it is the icon; the buttons under them draw again, in another style or with another model. The group's own image member's model is used first, else the one you last made pictures with. The picture is kept small in `groups.json`; everything drawn stays in Images, in one entry per group.
- **Images and videos**: pictures and videos from DashScope (Wan, Qwen-Image), OpenRouter and Google Gemini, and pictures from OpenAI, in one library. The page shows only the choices the model has, what a video will cost where that is known, and what it did cost where the provider says. Videos start from text, a first picture or a first and a last one. Video jobs are kept on disk and picked up again after a restart.
- **Pixel companions**: two little animals that sit on the chat box or walk along the bottom of the window, and react when a turn starts and finishes. Settings → Appearance moves them or puts them away.
- **Languages**: English and Traditional Chinese.
- **Notifications**: when a reply that took a while finishes, stops, or needs your approval or answer while you are looking elsewhere, Prism tells you: a system notification when the window is in the background, a small card when you are on another screen or conversation. Clicking either opens the conversation. **Settings › General › Notifications**. While a turn runs, macOS is asked not to slow Prism down in the background (App Nap).
- **Battery**: idle animations slow down or stop, nothing animates while the window is unfocused or hidden, and a Battery saver switch (Settings → Appearance) turns off the decorative motion.
- **Updates**: a card in the sidebar announces a new version; one click downloads it, checks its signature, installs it and reopens Prism. (On Linux this works for the AppImage; reinstall the `.deb` by hand.)

## Terminal front-end

`prism-cli` runs the same engine from a terminal:

```bash
cargo run -p prism-cli                          # interactive REPL
cargo run -p prism-cli -- exec "fix the failing tests"
cargo run -p prism-cli -- map --focus crates/engine   # print the repo map
```

# Configuration

Settings live in `~/.prism/config.toml`. Set the `PRISM_HOME` environment variable to use a different directory. Most of these settings can also be edited in the app under **Settings**.

## Providers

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
kind = "chat"                        # what it is for, when Prism has it wrong: chat, image, video, speech,
                                     #   transcription, music, embedding, rerank, realtime
```

Older configs keep loading: `default_provider`/`default_model`, `models` and `context_windows` are migrated to the shape above on the next save.

### Sampling and extra system prompts

A model's overrides can also set sampling parameters and an extra system prompt (Settings › Provider › Advanced › Overrides › 取樣參數). Every field is optional: a field left out uses the model's or the server's default and is never sent.

```toml
[providers.ollama-lan.model_overrides."qwen3:32b"]
system_prompt = "請用繁體中文回答。"    # added after Prism's own system prompt

[providers.ollama-lan.model_overrides."qwen3:32b".sampling]
temperature = 0.7                    # also: top_p, top_k, min_p, repetition_penalty,
top_k = 20                           #   presence_penalty, frequency_penalty, seed
max_tokens = 4096                    # output per reply (clamped to the model's limit and the context left)

[[system_prompts]]                   # named presets, picked per conversation in its model menu
id = "brief"
name = "精簡回答"
text = "Be brief."
```

Each adapter sends only what its API takes: self-hosted servers and custom OpenAI-compatible endpoints get `top_k`, `min_p` and `repetition_penalty` (`repeat_penalty` on Ollama, LM Studio and llama.cpp); OpenAI's own API only the standard fields (none of temperature, top_p or the penalties for its reasoning models); Anthropic `temperature`, `top_p` and `top_k` (never temperature with top_p on Claude, none while thinking or on adaptive-thinking models); Gemini `temperature`, `topP`, `topK` and `seed`; the Responses API `temperature` and `top_p` for non-reasoning models. A preset's `quirks.sampling` (in `crates/engine/presets.toml`) lists what a cloud endpoint takes beyond the standard fields.

A reply the output limit cuts off while writing text is continued automatically (at most three times, merged into one message); a tool call it cuts off is never run.

## API keys

Store the key in the OS keyring. The key is read from stdin, so it does not end up in your shell history:

```bash
cargo run -p prism-cli -- config set-key deepseek
```

Prism looks for a key in this order:

1. the environment variable named by `api_key_env`
2. the OS keyring
3. a plaintext `api_key` in the config file (not recommended)

## MCP servers

MCP servers use the same `[mcp_servers.<name>]` sections as Codex, so a definition can be copied from a Codex config. Set exactly one of `command` (a local process) or `url` (streamable HTTP):

```toml
[mcp_servers.files]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
enabled_tools = ["read_file", "list_directory"]

[mcp_servers.corp]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "CORP_MCP_TOKEN"
```

In the app, **Settings › MCP › Add server** takes whatever you have: a URL, the command that starts the server, a `claude mcp add …` or `codex mcp add …` line, an `mcpServers` JSON block, or a section like the ones above. It also offers the servers already set up in Claude, Cursor and Codex on this computer.

A bearer token typed there is kept in the OS keyring, not in this file (`token_saved = true` marks it; with the keyring off it is written as `bearer_token`). `bearer_token_env_var` comes first when that variable is set. Environment variables and other headers are stored in this file as they are.

### Signing in in the browser

When a remote server answers that it wants authorization and offers OAuth, **Settings › MCP** shows **Sign in**. Prism follows the MCP authorization specification: it finds the sign-in service from the server's metadata, registers itself there, and opens your browser; the answer comes back to `http://127.0.0.1:14562/callback` (another free port when that one is taken). PKCE is always used, and metadata or answers that belong to another server or issuer are refused.

The tokens are kept in `$PRISM_HOME/auth/mcp.json`, readable only by you, and are sent only to the URL they were made for. They are renewed on their own. **Sign out** in the server's menu revokes and removes them, and so does deleting the server.

Some services don't let apps register themselves (GitHub and Asana, for example). Create a client ID in the service's settings with the callback URL above, and enter it under **Edit › More options**, or here:

```toml
[mcp_servers.work.oauth]
client_id = "…"
# callback_port = 8080   # only if the client ID was made for another port
```

Its secret, if there is one, is typed in the app and goes to `auth/mcp.json`. A `bearer_token_env_var` or an `Authorization` header in the config is used instead of a sign-in.

A server has 10 seconds to start, or 90 when `npx`, `uvx`, `docker` and the like start it, since the first start downloads it. `startup_timeout_sec` changes that.

## SSH hosts

Hosts the agent can work on over SSH live next to the MCP servers. Prism runs
your system `ssh`, so `~/.ssh/config` (aliases, `ProxyJump`, `Include`),
ssh-agent and `known_hosts` work as in a terminal. Nothing secret is stored:
passwords and key passphrases are typed into Prism's dialog when ssh asks.

```toml
[ssh]
idle_close_mins = 15     # close a connection nothing used for this long (0: never)
audit = true             # one line per remote action in ~/.prism/ssh/audit.jsonl

[ssh_hosts.staging]
label = "Staging web"
alias = "staging"        # a Host from ~/.ssh/config (preferred)
access = "ask"           # read_only | ask (default) | trusted
default_dir = "/srv/app"

[ssh_hosts.db1]
hostname = "203.0.113.10" # without an alias: the explicit fields
user = "deploy"
port = 2222
tint = "red"             # production: every change asks, each time
```

A host does nothing until it is attached to a conversation (the composer's
**+** menu › SSH Hosts, or a project's default hosts). The agent then gets
`ssh_exec`, `ssh_read_file`, `ssh_write_file` and `ssh_apply_patch` for the
attached hosts only.

- **Access.** `read_only`: reads and read commands only, everything else is
  refused. `ask`: reads run, every other command and every write asks.
  `trusted`: follows the conversation's approval level; Full auto runs remote
  commands without asking only on trusted hosts, and never on production
  (tinted) ones. In Settings › SSH Hosts the choice is 唯讀, 正式環境 (`ask` with
  a tint), 每次詢問 or 信任; new hosts start at 信任.
- **Rules.** `[ssh] read_allow` lists the commands that run without asking
  (`ls`, `cat`, `grep`, `df`, `ps`, `git status`, `systemctl status`,
  `docker ps`, `nvidia-smi` …; forms that write, such as `find -delete` or
  `git branch -D`, always ask), also joined with `|`, `&&` or `;` when every
  command is one and nothing is written to a file (`2>/dev/null` and `2>&1`
  are fine). `[ssh] deny` lists the ones always refused (`reboot`, `mkfs`,
  `passwd` …). Each host can add `allow` and `deny` entries. The global
  `[shell] deny` applies too.
- **Shell and PATH.** Commands run in bash (`/bin/sh` on a host without
  it) with the `PATH` the user's interactive login shell sets, read once
  when Prism connects, so nvm, pyenv or `~/.local/bin` tools are found.
  `login_shell = true` runs them through `"$SHELL" -l` instead.
- **sudo** asks for approval every time, Full auto included. When the host's
  sudo wants a password, the approval turns into a field for it, in the
  conversation and with the command above it (it waits ten minutes). It goes to sudo on the host over ssh's stdin, never into a command,
  a file, a log or a message to the model, and is kept in memory until it
  hasn't been used for 15 minutes or the host disconnects. The command then
  runs on a terminal of its own, so that sudo counts the password for all of
  it (scripts and subshells too). There is no root shell to stay in: each
  command says `sudo` itself. `su`, `pkexec`, `sudo -S` and `sudo -A` are
  refused.
- **Host keys** are checked against your `~/.ssh/known_hosts`. A new key is
  shown with its fingerprint and needs **Trust and connect**; a changed key is
  refused (fix it in a terminal with `ssh-keygen -R <host>`).
- **Forwarding** of the agent, X11 and ports is always off, and the config's
  `RemoteCommand` / `LocalCommand` are ignored.
- **Writes** keep the old content in `~/.prism/ssh/backups/` (the changes card
  can restore it) and are refused if the file changed on the host since it was
  read.
- Local `ssh`, `scp`, `rsync host:` … through the `shell` tool always ask, even
  in Full auto, so the hosts' rules can't be bypassed.

## Shell commands

The `shell` tool runs commands in your login shell (`$SHELL -lc`) when it is
zsh or bash, else `/bin/sh`. zsh gets `NO_EQUALS` and `NO_NOMATCH`, so it reads
commands the way bash does: `echo ===` and a glob that matches nothing no
longer stop the whole command line.

```toml
[shell]
allow = ["ls", "git status", "rg"]    # simple commands that never ask
deny = ["rm -rf /", "shutdown", "dd if="]   # always refused, at every approval level
timeout_secs = 120
```

A one-word `deny` entry that names a program (`shutdown`, `reboot`, `mkfs`)
refuses running that program — also after `sudo`, inside `sh -c '…'`, `$(…)`,
`if …; then …` or `find -exec` — but not commands that only mention the word
(`grep -n shutdown`, a heredoc that edits code with a `shutdown()` method).
Longer entries (`rm -rf /`, `dd if=`) match anywhere in the command text.
`rm -r` of `/`, `~` and other system folders is refused however it is written.

## Background processes

`shell` with `background: true` leaves a command running (a dev server, a
watcher, a build) and returns at once; `shell_output` reads what it printed
since the last read, `shell_stop` stops it. A foreground command that reaches
its timeout moves to the background rather than being killed (a `sleep` still
times out). Nothing to configure; they stop when you stop them, the
conversation is deleted or Prism quits, and a subagent's stop with the
subagent. Up to eight run at once per conversation, and each keeps its newest
1 MB of output in memory.

## Logs

Warnings and errors go to `~/.prism/logs/prism.log` (Settings › About ›
Logs opens the folder), so a failure can be looked at after its notice is
gone:

- provider and stream errors — conversation id, provider, model, error code,
  HTTP status and the raw error cut short — and retries ("retrying provider
  request", a request resent without an option the server refused);
- warnings shown in a conversation (step limit, compaction, checkpoint and
  save failures);
- tools that failed on Prism's side (a process that couldn't start, a file
  that couldn't be read or written), failed bridge commands, UI script
  errors, updater failures, and panics with a short backtrace.

Commands that exit non-zero and the model's own mistakes (a patch that
doesn't match, a path outside the workspace) are ordinary tool results and
aren't logged. The log is rotated at 5 MB, keeping `prism.log`,
`prism.log.1` and `prism.log.2`. API keys, `Authorization` headers, tokens,
passwords, private keys and credentials in URLs are replaced by
`[redacted]`; message text and tool output are never written. Set
`PRISM_LOG` (e.g. `PRISM_LOG=info` or `PRISM_LOG=prism_engine=debug`) to log
more. Update failures are also kept in `logs/updater.log`.

## Checkpoints

Before each change the agent makes, Prism snapshots the work folder into a hidden git repository under `~/.prism/checkpoints`, so you can restore it. **Settings › General › Checkpoints** turns this off, shows how much space the snapshots use, and frees it: **Free unused** deletes the snapshots of folders no remaining conversation uses, **Clear all** deletes every snapshot (restore points in all conversations are gone).

```toml
[checkpoints]
enabled = false   # take no snapshots (default true); earlier ones can still be restored
```

## Sandbox

On macOS the agent's shell commands and background processes run inside the
system sandbox (Seatbelt, `/usr/bin/sandbox-exec`; the rules follow OpenAI
Codex's). Settings › General › Sandbox has the same two switches:

```toml
[sandbox]
mode = "workspace_write"   # or "off"
network = true             # false: commands can reach only localhost
writable_roots = ["~/.rustup"]   # more folders commands may write in (absolute or ~/…)
outside = ["xcrun simctl"]       # kinds of command that run without the sandbox ("Always allow")
```

The section is left out while it holds these defaults (without
`writable_roots`). With `workspace_write` a command can read any file and
write only in:

- the conversation's folder (a scratch conversation's folder too);
- its git repository — also when the folder is a subfolder or a worktree —
  except `hooks/`, `config` and `config.worktree`, which would run code outside
  the sandbox later; the folder and `.git` can't be removed or renamed;
- `/tmp`, `/var/tmp` and the per-user temp and cache folders (`$TMPDIR`);
- build-tool caches: `~/.cargo/registry`, `~/.cargo/git` and cargo's lock
  files (`$CARGO_HOME`), `~/.npm`, `~/.cache`, `~/Library/Caches` (pip, Go,
  Yarn …), `~/Library/pnpm`, `~/go/pkg/mod`, `~/.m2/repository`,
  `~/.gradle/caches` and `wrapper`, `~/.yarn/berry`, `~/.bun/install/cache`,
  `~/.pnpm-store`;
- `writable_roots`.

`$PRISM_HOME` (`~/.prism`: settings, keys, conversations, checkpoints) stays
read-only even under a writable folder. Installing tools (`~/.cargo/bin`,
`~/.rustup`, Homebrew, `npm -g`) is stopped.

Other system services are closed too (Codex's deny-by-default base policy), so
a command can't, say, ask another app to run something for it. Commands see
`PRISM_SANDBOX=seatbelt` (and `PRISM_SANDBOX_NETWORK_DISABLED=1` with the
network off).

When a command fails the way a sandbox denial does ("Operation not permitted",
and with the network off failed lookups), Prism asks whether to run it again
outside the sandbox — at every approval level, full auto included. "Allow for
this chat" lets later commands with the same prefix (`npm install`,
`cargo install` …) skip the sandbox for the rest of the conversation; "Always
allow" does so in every conversation and group, until you remove it in Settings.
In a chain (`cd app && xcrun simctl list | head`) every part must be allowed or
only look at things. "Always allow" isn't offered for programs that run or
change anything they are given (`bash`, `python`, `rm`, `npm run` …), scripts
given by path, and lines with substitution or output into a file. If you
decline, the model is told what the sandbox allows. The sandbox doesn't change
which commands need approval in the first place.

On Linux and Windows there is no sandbox yet: commands run as before and the
setting is ignored. MCP servers are never sandboxed (you configure them).

## Repo map

The `repo_map` tool gives the model an outline of the project: its source
files and their most-used definitions (types, functions, classes, methods),
ranked like Aider's repo map and cut to a token budget. It is always
available, including in plan mode and to read-only subagents; nothing to
configure. Symbols are read for Rust, Go, Python and JavaScript/TypeScript;
other files appear by name. Files ignored by `.gitignore` (or `.ignore`),
hidden folders, dependencies and build output (`node_modules`, `vendor`,
`target`, `dist`, `build`, …), binary, lock and minified files are left out.
A scan reads at most 20,000 files and stops after 10 seconds; what it learned
is kept in memory per folder and only changed files are read again.

By default a short map also goes into the first message of each new
conversation. It is made once when the conversation starts and never changes
afterwards, so it doesn't break prompt caching; it is skipped for folders with
fewer than three source files with definitions, your home folder and subagents.

```toml
[repo_map]
auto = true          # map in the first message of new conversations (also in Settings)
auto_tokens = 1024   # its size (256–4096)
```

## Conversation titles

A conversation starts out with its first message's first line as its title.
After its first answer Prism asks the conversation's own model for a short
one: one small extra request (the first prompts and the start of the answer),
counted in the conversation's usage. A conversation that has no topic yet, such
as a greeting, is asked about again after its next answers, at most three
times. A name you gave a conversation yourself is never replaced. The CLI
doesn't do this.

```toml
auto_title = true    # at the top of config.toml (also in Settings)
```

## Keep working

A group or a chat can keep working toward a standing order for hours or days
(Keep working in the + menu of the room's or the chat's box, or "Always on" in
a group's panel). Each run has its own limits, money for the whole run and how
long it may go: a chat's are chosen in the Keep working chip's popover as the
run starts (or 無上限, no money limit: neither money nor tokens bound that
run, its time does), a group's are set in its panel. A run whose every model is self-hosted (this
computer, the LAN or a tailnet: a chat's model, or every member of a group)
costs nothing and is bounded by time only; a group with one priced member
keeps its money limits. How long (the deadline, at most 7 days, which "Add
12 hours" extends) is a run's only time limit: the time it spends working
doesn't stop it.
A run checks its own work: early on the agent sets concrete checks (from the
done-when, or from the order when there is none), and when it finishes Prism
runs them itself, under the same approval level and sandbox as the agent's
commands, then an independent read-only review looks at the work. A failure
comes back as repair work; the same failure three times in a row pauses the
run with a summary of what was tried.
These are the app-wide settings; the switches are also in Settings › General.
Creating `$PRISM_HOME/persistent/STOP` pauses every run (Pause all does the
same); `persistent/index.json` lists the runs.
Only one Prism opens at a time (per `$PRISM_HOME`): opening it again, from
another copy of the app too, brings the open one's window forward.
Quitting while a run works asks first (from ⌘Q, the Dock and the menu-bar icon
alike). Logging out, restarting or shutting down doesn't wait for an answer,
and the runs go on at the next launch.

```toml
[persistent]
enabled = true                    # master switch
keep_running_when_closed = true   # closing the window hides Prism to the menu bar while a run is active
launch_at_login = false           # start Prism hidden at login
keep_awake_while_working = false  # macOS: no idle sleep while a run works (never while it rests)
on_battery = "local_models_pause" # "run" | "local_models_pause" | "pause_all"
max_parallel_runs = 2             # runs working at the same time; the rest wait
global_daily_cap_usd = 0.0        # all runs together per local day; 0 (default) = none, each run keeps to its own limits
away_after_secs = 120             # away this long: approvals and questions wait as pending requests
pending_expiry_hours = 24         # unanswered requests then count as denied
resume_on_launch = true           # runs left working resume after a quit or crash
notification_details = true       # false: notifications say only "Group X needs you"
max_cost_usd = 10.0               # a chat's run: money for the whole run, where the popover starts
max_cost_per_day_usd = 0.0        # every run (chats and groups): money per local day; 0 (default) = none
deadline_hours = 24               # a chat's run: hours from its start (renewable up to 7 days), where the popover starts
```

`global_daily_cap_usd` and `max_cost_per_day_usd` are only in this file. Set
`max_cost_per_day_usd` above 0 to give every run, groups and chats alike, a
per-day cap of its own (a group's panel doesn't set one; a value an older Prism
saved with a group is ignored; a chat run started with 無上限 has none). Set
`global_daily_cap_usd` above 0 to pause every run once all of them together
have spent that much in a day, whatever their own limits allow, 無上限 too. Neither applies to a run whose every model is
self-hosted.

## Skills

A skill is a folder with a `SKILL.md`. Prism looks for skills in:

- `~/.prism/skills`
- `~/.agents/skills`
- the project's `.agents/skills` or `.prism/skills`

**Settings › Skills** lists them, switches them on and off, and creates a new one from a template.

## Subagents

The agent can hand a task to a subagent (the `spawn_agent` tool): a separate agent with its own context that returns only its report. It inherits the conversation's provider, model, reasoning effort, approval level and folder, and cannot start subagents itself.

The model decides how many subagents to start (up to 12 in one step). At most four run at the same time; the others wait their turn, so a self-hosted server or a provider's rate limit isn't swamped. The limit is not in the app's settings; change it in `config.toml` if you need to:

```toml
[agents]
enabled = true      # offer spawn_agent to the model (also in Settings)
max_parallel = 4    # subagents at the same time (1–8); more wait their turn
```

Two agent types are built in: `general` (every tool of the conversation) and `explorer` (no tools that change files; it can still read web pages with `web_fetch`, which asks like it always does). In plan mode every subagent is read-only.

### Custom agents

Add a Markdown file to `.prism/agents/` in the project (or a parent folder up to the git root), or to `~/.prism/agents/` for every project. The project's file wins over yours, and a file named like a built-in type replaces it:

```markdown
---
name: reviewer
description: Reviews a change for bugs, security problems and missing tests. Use after code was written.
tools: read_file, grep, list_dir, shell
read_only: true
model: qwen3-coder-flash
---

Review like an owner. Lead with concrete findings, with file paths and line numbers.
Do not edit files.
```

- `name` (defaults to the file name) and `description` (when to use it; the model reads it) are required.
- `tools` limits the tools; Claude Code's names (`Read`, `Grep`, `Glob`, `Bash`, `Edit`, `Write`, `WebFetch`) are understood, so its agent files work as they are.
- `read_only: true` allows only tools that can't change files (reading files and web pages).
- `model` is a model of the conversation's provider. Leave it out, or write `inherit`, for the conversation's model; Claude Code's aliases (`sonnet`, `opus`, `haiku`) also mean the conversation's model.
- The body is added to the subagent's instructions.

**Settings › General › Subagents** switches subagents on and off and lists the types found for the open conversation's folder.

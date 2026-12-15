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
```

Older configs keep loading: `default_provider`/`default_model`, `models` and `context_windows` are migrated to the shape above on the next save.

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

In the app, **Settings › MCP** can also import an `mcpServers` block pasted from Claude Desktop, Cursor or VS Code.

## Background processes

`shell` with `background: true` leaves a command running (a dev server, a
watcher, a build) and returns at once; `shell_output` reads what it printed
since the last read, `shell_stop` stops it. A foreground command that reaches
its timeout moves to the background rather than being killed (a `sleep` still
times out). Nothing to configure; they stop when you stop them, the
conversation is deleted or Prism quits, and a subagent's stop with the
subagent. Up to eight run at once per conversation, and each keeps its newest
1 MB of output in memory.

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

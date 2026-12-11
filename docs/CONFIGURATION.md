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

## Skills

A skill is a folder with a `SKILL.md`. Prism looks for skills in:

- `~/.prism/skills`
- `~/.agents/skills`
- the project's `.agents/skills` or `.prism/skills`

**Settings › Skills** lists them, switches them on and off, and creates a new one from a template.

# Harnesses

Each adapter translates the same portable settings (`model`, `tools`, `allow_bash`, MCP servers, skills) into the harness's native configuration, and normalises the harness's output into one execution log (`report/execution.jsonl`).

| | OpenCode (default) | Codex | Pi | OpenClaw | harn |
|---|---|---|---|---|---|
| package | `@opencode/cli` (OpenCode 2) | `@openai/codex` | `@earendil-works/pi-coding-agent` | `openclaw` | GitHub release binary |
| command | `opencode run --format json --auto` (through its background service) | `codex exec --json -` (prompt on stdin) | `pi --mode json --session-dir …` | `openclaw agent --local --session-id <id> --json --message …` | `harn -m provider/model --json --tools … -- <prompt>` |
| config | `~/.config/opencode/opencode.json` in the isolated home (`providers`, ordered `permissions`, `mcp.servers`) | private `CODEX_HOME/config.toml` | private `PI_CODING_AGENT_DIR` | `~/.openclaw/openclaw.json` in the isolated home | private `HARN_HOME/config.json` |
| `read-only` | `edit`/`shell`/`webfetch`/`websearch` denied | `sandbox_mode = read-only` | `--tools read,grep,find,ls,mcp__*` | `tools.deny`: write, edit, apply_patch, exec, process, web tools | `--tools read` |
| `edit` | `edit` allowed, `shell` per `allow_bash` pattern | `workspace-write`, network off | `+ edit,write` (+ `bash` if `allow_bash`) | + write/edit tools (+ `exec` if `allow_bash`) | `--tools read,edit,write` |
| `full` | everything allowed (questions denied) | `danger-full-access` | `+ bash` | `tools.exec.mode: full` + web tools | `--tools read,edit,write,bash` |
| skills | `~/.agents/skills` + the repo's `.opencode`/`.claude`/`.agents` | `~/.agents/skills` + repo `.agents/skills` | `~/.agents/skills` + repo `.agents`/`.pi` | `skills.load.extraDirs: [~/.agents/skills]` | `~/.agents/skills` and repo `.agents/skills` |
| MCP tool names | `harness_<tool>` | `harness.<tool>` (namespace) | `mcp__harness__<tool>` | `harness__<tool>` | unavailable |
| resume (loop, conversation) | `-s <id>`; `session export` / `session import` | `exec resume <id>`; `CODEX_HOME/sessions` | `--session <id>`; the session dir | `--session-id <id>` (chosen by the action); `~/.openclaw/state` + `agents` | `--resume <id>` with a transcript from `HARN_HOME/sessions` |
| cost | per step | not reported (`budget_usd` refused) | per message | per turn | tokens only in this adapter (`budget_usd` refused; harn 1.1+ estimates cost on its own) |

Skills committed to the repository in **any** of `.agents/`, `.claude/`, `.opencode/`, `.codex/`, `.pi/`, `.openclaw/skills` are copied to the isolated home, so every harness sees them, whatever harness they were written for.

## Quirks the adapters handle (found while building the e2e suite)

- **OpenCode** takes its project directory from `$PWD`, not from the process cwd, so the run sets `PWD` explicitly. Denying a permission removes the tool from the model's tool list. And:
  - `run --standalone` connects the MCP servers but never offers their tools to the model, so the run goes through the background service;
  - the service connects MCP servers asynchronously, and a session only gets the tools of servers already connected when it is created. The adapter starts the service and waits until `opencode mcp list` shows every server connected;
  - the service is found through `$TMPDIR`, so the run gets its own `TMPDIR`. Otherwise a service started by another run, with another config, would be reused;
  - MCP tools are keyed by real directory (`/var` → `/private/var` on macOS), so every path the harness sees is a real path;
  - MCP tools are hidden behind Code Mode's `execute` unless the server sets `codemode: false`, which the adapter does;
  - the service is stopped when the run ends;
  - without `websearch.provider`, the first web search waits for a provider-consent prompt nobody answers in CI, and every call ends "Web search cancelled": with web access (`tools: full`) the adapter sets the keyless `exa` provider;
  - `opencode run` can exit 1 right after a finished turn (seen after failed tool calls): a non-zero exit after a final message, with no error since, keeps the result and is reported as a warning.
- **Codex** blocks MCP tool calls under `approval_policy = never` unless the server sets `default_tools_approval_mode = "approve"`. It emits transient `error` events ("Reconnecting… n/5") before the fatal `turn.failed`; only the latter counts as an error. It waits on stdin when stdin is open.
- **Pi** exits with code **0** on a provider error; the failure is in `message_end.stopReason = "error"`. An explicit `--tools` list drops MCP tools unless it includes `mcp__*`. MCP servers need `exposure: "direct"` to be visible to the model.
- **OpenClaw**:
  - `agent exec` (its "headless" command) cannot resume a session, `agent --local --session-id` can. So the action picks the session id (a UUID) on the first turn and passes it again on every later turn;
  - MCP tools hide behind `tool_search` / `tool_describe` unless `tools.toolSearch: false`, which the adapter sets;
  - `tools.exec.mode` cannot be combined with `security` / `ask`; the config is rejected otherwise;
  - provider keys are referenced as `{ source: "env", provider: "env", id: "<VAR>" }` with a `secrets.providers.env` entry, so the key itself is never written to the config (which goes to the report artifact);
  - it prints one JSON document when the turn ends and exits 1 on failure, with the reason on stderr; `budget_usd` is checked after each turn.

- **harn** ignores MCP servers and puts its final answer in the normal report or reply. Use `loop_until` for loops. Bash allow rules preapprove matching commands. Other commands remain allowed, and a blanket deny wins over specific allows. The adapter omits Bash when an allowlist is requested. It always passes `--tools`, which selects harn's four-tool mode, including from harn 2.0, where the CLI defaults to a bash-only freehand mode. To run freehand, set `allow_bash: all` and add `--freehand` to `harness_args`. [Upstream permissions](https://github.com/maxgfr/harn#permissions) · [Modes](https://github.com/maxgfr/harn#modes)

The harn v1.0.0 Linux binaries require glibc 2.39 or newer (Ubuntu 24.04 runners). From v1.0.1, harn builds against glibc 2.35 (Ubuntu 22.04).

## Providers

A known provider (`model: <provider>/<model>`, see [`src/harness/providers.mjs`](../src/harness/providers.mjs)) goes to the harness's own provider of that name when it has one (OpenCode, Pi, OpenClaw); Codex is given its base URL and talks to `<base>/responses`. A `base_url` always declares a custom provider instead. Codex speaks only the Responses API, so it works with `openai`, `openrouter`, `xai`, `groq`, `ollama`, `opencode`, `opencode-go` and any `base_url` serving `/responses`, not with `deepseek`, `google`, `mistral` or `together` directly (use them through `openrouter`).

- **`opencode`** (OpenCode Console, pay-as-you-go) and **`opencode-go`** (the Go subscription) read `OPENCODE_API_KEY` and work with every harness: `https://opencode.ai/inference/openai/v1` and `https://opencode.ai/inference/go/openai/v1` for Codex, the same endpoints with Chat Completions for harn, and the native provider for Pi and OpenClaw. OpenCode's **free** models are reachable only through the `opencode` harness.

harn uses the native `anthropic`, `openai`, `openrouter` and `ollama` routes. OpenAI uses Responses, and OpenRouter and Ollama use Chat Completions. A `base_url` or a known compatible gateway produces a custom provider entry with `api`, `base_url` and the `api_key_env` name when needed. Ollama can run without a key. For a Responses-only gateway with another name, set `harness_config: '{"providers":{"my-gateway":{"api":"openai-responses"}}}'` alongside `base_url`. Native config, including `permissions` and `hooks`, merges into the generated JSON. The private home contains no subscription login for `chatgpt` or `claude-code`.

## Versions

Pinned in [`src/harness/versions.json`](../src/harness/versions.json), bumped weekly by a workflow that opens a PR. The bump adopts only stable releases published at least 3 days earlier (see [security](security.md)). The keyless e2e matrix validates each bump. Override per run with `harness_version` (a release version for harn, an npm version for the other harnesses).

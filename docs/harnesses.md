# Harnesses

Each adapter translates the same portable settings (`model`, `tools`, `allow_bash`, MCP servers, skills) into the harness's native configuration, and normalises the harness's output into one execution log (`report/execution.jsonl`).

| | OpenCode (default) | Codex | Pi | OpenClaw | OpenClaude |
|---|---|---|---|---|---|
| package | `@opencode/cli` (OpenCode 2) | `@openai/codex` | `@earendil-works/pi-coding-agent` | `openclaw` | `@twigpine/openclaude` |
| command | `opencode run --format json --auto` (through its background service) | `codex exec --json -` (prompt on stdin) | `pi --mode json --session-dir …` | `openclaw agent --local --session-id <id> --json --message …` | `openclaude -p --output-format stream-json --verbose` (prompt on stdin) |
| config | `~/.config/opencode/opencode.json` in the isolated home (`providers`, ordered `permissions`, `mcp.servers`) | private `CODEX_HOME/config.toml` | private `PI_CODING_AGENT_DIR` | `~/.openclaw/openclaw.json` in the isolated home | `~/.openclaude/` in the isolated home (`--settings`, `--mcp-config`) |
| `read-only` | `edit`/`shell`/`webfetch`/`websearch` denied | `sandbox_mode = read-only` | `--tools read,grep,find,ls,mcp__*` | `tools.deny`: write, edit, apply_patch, exec, process, web tools | `dontAsk` mode; Edit, Write, NotebookEdit, Bash, Monitor and web tools denied |
| `edit` (`allow_bash` applies here only) | `edit` allowed, `shell` per `allow_bash` pattern | `workspace-write`, network off | `+ edit,write` (+ `bash` if `allow_bash`) | + write/edit tools (+ `exec` if `allow_bash`) | `acceptEdits` mode, `Bash(<pattern>)` per `allow_bash` pattern |
| `full` | everything allowed (questions denied) | `danger-full-access` | `+ bash` | `tools.exec.mode: full` + web tools | `bypassPermissions` mode |
| skills | `~/.agents/skills` (`full`: + the repo's `.opencode`/`.claude`/`.agents`) | `~/.agents/skills` + repo `.agents/skills` | `~/.agents/skills` + repo `.agents`/`.pi` | `skills.load.extraDirs: [~/.agents/skills]` | `~/.agents/skills` |
| MCP tool names | `harness_<tool>` | `harness.<tool>` (namespace) | `mcp__harness__<tool>` | `harness__<tool>` | `mcp__harness__<tool>` |
| resume (loop, conversation) | `-s <id>`; `session export` / `session import` | `exec resume <id>`; `CODEX_HOME/sessions` | `--session <id>`; the session dir | `--session-id <id>` (chosen by the action); `~/.openclaw/state` + `agents` | `--resume <id>`; `~/.openclaude/projects` |
| cost | per step | not reported (`budget_usd` refused) | per message | per turn | at the end of each turn; `budget_usd` is also given to it (`--max-budget-usd`) and checked between model calls |

Skills committed to the repository in **any** of `.agents/`, `.claude/`, `.opencode/`, `.codex/`, `.pi/`, `.openclaw/`, `.openclaude/skills` are copied to the isolated home, so every harness sees them, whatever harness they were written for.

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
- **OpenClaude**:
  - the `permissions.allow` rules of a repository's `.openclaude/settings.json` apply even in a workspace nobody trusted, so the adapter runs it with `--setting-sources user`: the repository's settings are never read, at any level. Its `AGENTS.md` / `CLAUDE.md` are imported from the isolated home instead;
  - MCP tools hide behind `ToolSearch` unless `ENABLE_TOOL_SEARCH=false`, which the adapter sets;
  - a wrong API key is retried like an outage, 10 times over several minutes by default: the adapter lowers it to 6 (about 35 seconds);
  - some paths (`.git/`, `.vscode/`, `.openclaude/`) always need an approval for its file tools, even with `tools: full`: nobody can give it in CI, so those edits are refused;
  - the cost of a model it has no price for is an estimate, and `budget_usd` then stops on that estimate;
  - the tool calls of a sub-agent count towards `max_steps`; those of a sub-agent started by another sub-agent are not reported, so they do not;
  - it refuses to skip approvals as root: in a container job with `tools: full` the adapter sets `IS_SANDBOX=1`.

## Configuration files of the repository

A repository can carry configuration for the harness itself. Some of it widens what the agent may do (permissions, sandbox mode) or runs code at startup (plugins, hooks, MCP servers), so a pull request could use it to get what `tools` refuses:

| | below `tools: full` | `tools: full` |
|---|---|---|
| OpenCode: `opencode.json`, `.opencode/` | ignored | read |
| Codex: `.codex/config.toml`, hooks, rules | ignored | read |
| Pi: `.pi/` settings and extensions | ignored (project not trusted) | ignored |
| OpenClaw: `.openclaw/openclaw.json` | ignored | ignored |
| OpenClaude: `.openclaude/settings.json`, `.mcp.json` | ignored | ignored |

`AGENTS.md` and the repository's skills still count at every level. To use a file of the repository on purpose, name it: `harness_config: opencode.json` (or `.codex/config.toml`). It is merged on top of the generated configuration, permissions included, so only do that where you trust whoever can change the file.

## Providers

A known provider (`model: <provider>/<model>`, see [`src/harness/providers.mjs`](../src/harness/providers.mjs)) goes to the harness's own provider of that name when it has one (OpenCode, Pi, OpenClaw); Codex is given its base URL and talks to `<base>/responses`, OpenClaude is given its base URL and talks to `<base>/chat/completions` (Anthropic: `/v1/messages`). A `base_url` always declares a custom provider instead. Codex speaks only the Responses API, so it works with `openai`, `openrouter`, `xai`, `groq`, `ollama`, `opencode`, `opencode-go` and any `base_url` serving `/responses`, not with `deepseek`, `google`, `mistral` or `together` directly (use them through `openrouter`).

- **`opencode`** (OpenCode Console, pay-as-you-go) and **`opencode-go`** (the Go subscription) read `OPENCODE_API_KEY` and work with every harness: `https://opencode.ai/inference/openai/v1` and `https://opencode.ai/inference/go/openai/v1` for Codex and OpenClaude, the native provider for the others. OpenCode's **free** models are reachable only through the `opencode` harness.

## OpenClaude licence

OpenClaude's own [`LICENSE`](https://github.com/Twigpine/openclaude/blob/main/LICENSE) says that it contains code derived from Anthropic's proprietary Claude Code, that the project does not have Anthropic's authorization to distribute it, and that users should evaluate their own legal position. This action contains none of that code: it installs the npm package only when you choose `harness: openclaude`. The package could also be withdrawn from npm, which would break that choice.

## Versions

Pinned in [`src/harness/versions.json`](../src/harness/versions.json), bumped daily by [`bump-harnesses.yml`](../.github/workflows/bump-harnesses.yml). The bump adopts only stable releases published at least 3 days earlier (see [security](security.md)), runs the whole CI suite (unit tests and the keyless e2e of every harness) on it, lets the agent of this repository adapt the code when a new version breaks it, then fast-forwards `main` to the tested commit and releases it, with no pull request. A bump that stays red fails the run and leaves `main` untouched. Override per run with `harness_version` (an npm version).

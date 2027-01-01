// OpenClaude adapter (@twigpine/openclaude) — `openclaude -p --output-format stream-json`.
//
// What matters here:
// - the repository's own `.openclaude/settings.json` is NOT read (`--setting-sources user`): its
//   `permissions.allow` rules apply even in an untrusted workspace, so a pull request could give
//   the agent a shell that `tools: edit` refuses. That also turns off the repository's AGENTS.md /
//   CLAUDE.md, which the user-level memory file of the isolated HOME imports instead;
// - the prompt goes to stdin: several options take a list and would swallow a positional prompt;
// - without a terminal, a tool call that needs an approval is refused: the allow / deny rules and
//   the permission mode decide everything;
// - `ENABLE_TOOL_SEARCH=false`: otherwise MCP tools hide behind the ToolSearch tool;
// - tokens and cost are known from the last event only, so the budget is also given to OpenClaude
//   (`--max-budget-usd`), which checks it between two model calls.
import fs from 'node:fs';
import path from 'node:path';
import { npmInstall } from './install.mjs';
import { repositoryInstructions } from './instructions.mjs';
import { deepMerge, isPlainObject } from '../util.mjs';

/** The oldest Node.js OpenClaude runs on (its `engines`). */
const MIN_NODE = [24, 22, 1];

const WRITE_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
// (Monitor runs shell commands too, and allow_bash patterns are about Bash)
const OTHER_SHELL_TOOLS = ['Monitor', 'PowerShell', 'REPL'];
const WEB_TOOLS = ['WebFetch', 'WebSearch'];
// What makes no sense in an unattended job: questions, schedules, and the modes that move the
// work out of the checkout the action commits from.
const UNUSED_TOOLS = ['AskUserQuestion', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree'];

const MODE = { 'read-only': 'dontAsk', edit: 'acceptEdits', full: 'bypassPermissions' };

export function checkNode(version = process.versions.node) {
  const v = version.split('.').map(Number);
  const i = MIN_NODE.findIndex((n, k) => v[k] !== n);
  if (i >= 0 && v[i] < MIN_NODE[i]) throw new Error(`openclaude needs Node.js ${MIN_NODE.join('.')} or newer, and this job runs ${version}. Use setup_node: true, or actions/setup-node with node-version: 24.`);
}

/** The variables that select the provider. Keys are `$env:NAME` references, resolved by the run step. */
export function providerEnv({ model, endpoint }) {
  const key = endpoint.keyEnv ? `$env:${endpoint.keyEnv}` : 'none';
  if (endpoint.protocol === 'anthropic') return { ANTHROPIC_BASE_URL: endpoint.baseUrl, ANTHROPIC_API_KEY: key, ANTHROPIC_MODEL: model.id };
  return { OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: endpoint.baseUrl, OPENAI_API_KEY: key, OPENAI_MODEL: model.id };
}

/** An allow_bash pattern as a permission rule (parentheses delimit the rule, so they are escaped). */
const bashRule = (pattern) => `Bash(${pattern.replace(/[\\()]/g, '\\$&')})`;

export function buildSettings({ perms, mcpServers, harnessConfig }) {
  const deny = [...UNUSED_TOOLS];
  if (!perms.edit) deny.push(...WRITE_TOOLS);
  if (perms.bash === 'none') deny.push('Bash');
  if (perms.bash !== 'all') deny.push(...OTHER_SHELL_TOOLS);
  if (!perms.web) deny.push(...WEB_TOOLS);
  const settings = {
    permissions: {
      // (reading is not limited to the checkout: skills and a very long prompt are files outside it)
      allow: ['Read', 'Glob', 'Grep', 'Skill', ...Object.keys(mcpServers).map((name) => `mcp__${name}`), ...(perms.bash === 'allowlist' ? perms.allowBash.map(bashRule) : [])],
      deny,
    },
  };
  return isPlainObject(harnessConfig) ? deepMerge(settings, harnessConfig) : settings;
}

export function mcpConfig(mcpServers) {
  const servers = {};
  for (const [name, s] of Object.entries(mcpServers)) {
    servers[name] = s.url ? { type: 'http', url: s.url, headers: s.headers ?? {} } : { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {} };
  }
  return { mcpServers: servers };
}

const blocks = (obj) => (Array.isArray(obj.message?.content) ? obj.message.content : []);
const textOf = (content) => (typeof content === 'string' ? content : (Array.isArray(content) ? content : []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));

/** Tokens of the whole run. `usage` is zero when a limit stopped it; `modelUsage` never is. */
function tokens(obj) {
  const models = Object.values(obj.modelUsage ?? {});
  if (models.length) {
    const sum = (k) => models.reduce((n, m) => n + (m[k] ?? 0), 0);
    return { input: sum('inputTokens') + sum('cacheReadInputTokens') + sum('cacheCreationInputTokens'), output: sum('outputTokens') };
  }
  const u = obj.usage ?? {};
  return { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 };
}

export default {
  id: 'openclaude',
  streaming: true,

  validate({ model, endpoint }) {
    if (!model.provider && !endpoint.custom) throw new Error('openclaude needs `model` as provider/model, e.g. anthropic/claude-sonnet-5-5');
    if (!endpoint.baseUrl) throw new Error(`openclaude: unknown provider "${endpoint.provider}". Set base_url (and api_key_env) for it.`);
  },

  install({ version, toolsDir, log, meta }) {
    checkNode();
    return npmInstall({ id: 'openclaude', pkg: meta.package, bin: meta.bin, version, toolsDir, log });
  },

  prepare({ home, workDir, model, endpoint, perms, mcpServers, harnessConfig }) {
    this.validate({ model, endpoint });
    const dir = path.join(home, '.openclaude');
    fs.mkdirSync(dir, { recursive: true });
    const files = {
      'harness-settings.json': JSON.stringify(buildSettings({ perms, mcpServers, harnessConfig }), null, 2),
      'harness-mcp.json': JSON.stringify(mcpConfig(mcpServers), null, 2),
    };
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    const instructions = repositoryInstructions(workDir);
    if (instructions.length) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), `Instructions of the repository you work on:\n\n${instructions.map((f) => `@${f.replace(/ /g, '\\ ')}`).join('\n')}\n`);
    const env = {
      ...providerEnv({ model, endpoint }),
      OPENCLAUDE_CONFIG_DIR: dir,
      OPENCLAUDE_PROVIDER_MANAGED_BY_HOST: '1', // no settings file can send the key to another endpoint
      OPENCLAUDE_DISABLE_AUTO_MEMORY: '1',
      OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      OPENCLAUDE_MAX_RETRIES: '6', // (the default, 10, spends minutes on a wrong API key)
      DISABLE_AUTOUPDATER: '1',
      ENABLE_TOOL_SEARCH: 'false',
    };
    // OpenClaude refuses to skip approvals as root unless told it is in a sandbox: in a container
    // job everything runs as root, and `tools: full` asked for exactly that.
    if (perms.level === 'full' && process.getuid?.() === 0) env.IS_SANDBOX = '1';
    return {
      env,
      args: ['--model', model.id, '--permission-mode', MODE[perms.level], '--setting-sources', 'user', '--settings', path.join(dir, 'harness-settings.json'), '--strict-mcp-config', '--mcp-config', path.join(dir, 'harness-mcp.json')],
      projectsDir: path.join(dir, 'projects'),
      files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name.replace('harness-', 'openclaude-'), content])),
    };
  },

  command({ prepared, prompt, extraArgs, sessionId, budgetUsd }) {
    const budget = budgetUsd ? ['--max-budget-usd', String(budgetUsd)] : [];
    return { args: ['-p', '--output-format', 'stream-json', '--verbose', ...(sessionId ? ['--resume', sessionId] : []), ...prepared.args, ...budget, ...extraArgs], stdin: prompt };
  },

  // Sessions are `projects/<working directory>/<session id>.jsonl`.
  async importSession({ dir, prepared }) {
    const saved = path.join(dir, 'openclaude-projects');
    const meta = path.join(dir, 'meta.json');
    if (!fs.existsSync(saved) || !fs.existsSync(meta)) return null;
    fs.cpSync(saved, prepared.projectsDir, { recursive: true });
    return JSON.parse(fs.readFileSync(meta, 'utf8')).sessionId ?? null;
  },

  async exportSession({ dir, prepared }) {
    if (!fs.existsSync(prepared.projectsDir)) return false;
    fs.rmSync(path.join(dir, 'openclaude-projects'), { recursive: true, force: true });
    fs.cpSync(prepared.projectsDir, path.join(dir, 'openclaude-projects'), { recursive: true });
    return true;
  },

  /** `state` lives as long as one process: a tool result carries the id of its call, not the name. */
  parse(obj, state = {}) {
    switch (obj.type) {
      case 'system':
        if (obj.subtype === 'init') return [{ t: 'session', id: obj.session_id }];
        if (obj.subtype === 'api_retry') return [{ t: 'warning', message: `model call failed (${[obj.error_status, obj.error].filter(Boolean).join(' ')}), retry ${obj.attempt}/${obj.max_retries}` }];
        return [];
      case 'assistant': {
        const out = [];
        for (const b of blocks(obj)) {
          // (the text of a sub-agent is not the answer; the text of a failed call is in `result`)
          if (b.type === 'text' && b.text && !obj.parent_tool_use_id && !obj.error) out.push({ t: 'text', text: b.text });
          if (b.type === 'tool_use') {
            (state.toolNames ??= new Map()).set(b.id, b.name);
            out.push({ t: 'tool', name: b.name, input: b.input });
          }
        }
        return out;
      }
      case 'user':
        return blocks(obj).filter((b) => b.type === 'tool_result').map((b) => {
          const output = textOf(b.content);
          return { t: 'tool_result', name: state.toolNames?.get(b.tool_use_id) ?? 'tool', output, error: b.is_error ? output || 'error' : null };
        });
      case 'result': {
        const out = [{ t: 'usage', ...tokens(obj), cost: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined }];
        if (obj.is_error) out.push({ t: 'error', message: obj.errors?.join('; ') || obj.result || `openclaude stopped: ${obj.subtype}` });
        return out;
      }
      default:
        return [];
    }
  },
};

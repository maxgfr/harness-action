// harn — one native binary, JSONL on stdout, private config and sessions under HARN_HOME.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { binaryInstall } from './install.mjs';
import { PROVIDERS } from './providers.mjs';
import { deepMerge, isPlainObject, readRegular } from '../util.mjs';

const NATIVE = ['anthropic', 'openai', 'openrouter', 'ollama', 'lmstudio'];

function usage(u) {
  return { t: 'usage', input: (u.input ?? 0) + (u.cache_read ?? 0), output: u.output ?? 0, cost: typeof u.cost === 'number' ? u.cost : undefined };
}

function validate({ model, endpoint, harnessConfig, jsonSchema, failOn, loop }) {
  const provider = endpoint.provider;
  if (!provider || !model.id) throw new Error('harn needs `model` as provider/model, e.g. anthropic/claude-sonnet-5-5');
  if (['claude-code', 'chatgpt'].includes(provider)) throw new Error(`The harn action uses native API endpoints. ${provider} needs a separate CLI or interactive login. Use anthropic/<model> or openai/<model> with an API key.`);
  if (harnessConfig != null && !isPlainObject(harnessConfig)) throw new Error('harn needs harness_config as a JSON object');
  if (!endpoint.baseUrl && !NATIVE.includes(provider) && !Object.hasOwn(harnessConfig?.providers ?? {}, provider)) {
    throw new Error(`harn does not know provider "${provider}". Set base_url and api_key_env, or define the provider in harness_config.`);
  }
  if (jsonSchema || failOn) throw new Error(`harn has no MCP support. ${jsonSchema ? 'json_schema' : 'fail_on'} requires the harness MCP server. Choose an MCP-capable harness to use this input.`);
  if (loop?.maxIterations > 1 && !loop.until) throw new Error('harn needs loop_until for multiple iterations because task_complete requires MCP.');
}

export default {
  id: 'harn',
  streaming: true,
  stdinMode: 'ignore', // harn reads piped stdin even with a prompt argument
  reportsCost: false,
  validate,
  install: binaryInstall,

  prepare(opts) {
    validate(opts);
    const { stateDir, model, endpoint, apiKeyEnv, perms, harnessConfig, mcpServers, warn } = opts;
    const provider = endpoint.provider;
    const config = {};
    const native = NATIVE.includes(provider);
    const overrideKey = endpoint.keyEnv && endpoint.keyEnv !== (PROVIDERS[provider]?.keyEnv || '');
    if (endpoint.custom || (native ? overrideKey : endpoint.baseUrl)) {
      const local = provider === 'ollama' || provider === 'lmstudio';
      // resolveEndpoint defaults custom URLs to OPENAI_API_KEY. Local servers can be keyless.
      const implicitKey = local && endpoint.custom && !apiKeyEnv && endpoint.keyEnv === 'OPENAI_API_KEY';
      const keyEnv = implicitKey ? '' : endpoint.keyEnv;
      config.providers = {
        [provider]: {
          api: endpoint.protocol === 'anthropic' ? 'anthropic' : provider === 'openai' ? 'openai-responses' : 'openai-chat',
          base_url: endpoint.baseUrl || 'http://localhost:1234/v1',
          ...(keyEnv ? { api_key_env: keyEnv } : {}),
        },
      };
    }

    const tools = ['read'];
    if (perms.edit) tools.push('edit', 'write');
    if (perms.bash === 'all') tools.push('bash');
    if (perms.bash === 'allowlist') warn?.('harn disables bash for allow_bash: unmatched commands are allowed by default, and a blanket Bash deny overrides every specific allow.');
    const servers = Object.keys(mcpServers ?? {});
    if (servers.length) warn?.(`harn has no MCP support. Ignoring MCP servers: ${servers.join(', ')}.`);

    const home = path.resolve(stateDir, 'harn-home');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const json = JSON.stringify(deepMerge(config, harnessConfig ?? {}), null, 2);
    fs.writeFileSync(path.join(home, 'config.json'), json, { mode: 0o600 });
    return {
      env: { HARN_HOME: home },
      modelArg: `${provider}/${model.id}`,
      tools: tools.join(','),
      sessionDir: path.join(home, 'sessions'),
      files: { 'harn-config.json': json },
    };
  },

  command({ prepared, prompt, extraArgs, sessionId }) {
    return { args: ['-m', prepared.modelArg, '--json', ...(sessionId ? ['--resume', sessionId] : []), '--tools', prepared.tools, ...extraArgs, '--', prompt], stdin: null };
  },

  // v1.0.0 emits provider previews before tool_start and repeats cumulative text and usage
  // in result. Count native tool executions and incremental usage once per model turn.
  parse({ type, data }, state = {}) {
    switch (type) {
      case 'provider': {
        const message = data.type === 'done' && data.data;
        if (message?.stop_reason !== 'tool_use') return [];
        const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
        return text ? [{ t: 'text', text }] : [];
      }
      case 'tool_start':
        (state.toolNames ??= new Map()).set(data.id, data.name);
        return [{ t: 'tool', name: data.name, input: data.args }];
      case 'tool_end': {
        const name = state.toolNames?.get(data.id) ?? data.id;
        state.toolNames?.delete(data.id);
        return [{ t: 'tool_result', name, output: data.output, error: data.is_error ? data.output || 'error' : null }];
      }
      case 'turn_end': {
        state.sawUsage = true;
        return [usage(data.usage)];
      }
      case 'retry':
        return [{ t: 'warning', message: data }];
      case 'error':
        state.error = data;
        return [{ t: 'error', message: data }];
      case 'result': {
        const out = [];
        if (data.session) out.push({ t: 'session', id: data.session });
        if (data.usage && !state.sawUsage) out.push(usage(data.usage));
        if (data.text && !data.is_error) out.push({ t: 'text', text: data.text });
        if (data.is_error && !state.error) out.push({ t: 'error', message: data.text || 'harn failed' });
        return out;
      }
      default:
        return [];
    }
  },

  async exportSession({ dir, prepared, sessionId }) {
    if (!/^[0-9a-f]{8}$/.test(sessionId) || !fs.existsSync(prepared.sessionDir)) return false;
    for (const project of fs.readdirSync(prepared.sessionDir, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const folder = path.join(prepared.sessionDir, project.name);
      const file = fs.readdirSync(folder, { withFileTypes: true }).find((f) => f.isFile() && f.name.endsWith(`_${sessionId}.jsonl`));
      if (file) {
        const tmp = path.join(dir, `.harn-${randomUUID()}.tmp`);
        try {
          fs.copyFileSync(path.join(folder, file.name), tmp, fs.constants.COPYFILE_EXCL);
          fs.renameSync(tmp, path.join(dir, 'harn-session.jsonl'));
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        return true;
      }
    }
    return false;
  },

  async importSession({ dir, prepared, cwd }) {
    const meta = readRegular(path.join(dir, 'meta.json'));
    const transcript = readRegular(path.join(dir, 'harn-session.jsonl'));
    if (!meta || !transcript) return null;
    const { sessionId } = JSON.parse(meta);
    const newline = transcript.indexOf('\n');
    if (!/^[0-9a-f]{8}$/.test(sessionId) || newline < 0) return null;
    const header = JSON.parse(transcript.slice(0, newline));
    if (header.type !== 'session' || header.version !== 1 || header.id !== sessionId) return null;
    // harn resumes in header.cwd, which may belong to a different runner or working_directory.
    header.cwd = cwd;
    const project = path.join(prepared.sessionDir, 'restored');
    fs.mkdirSync(project, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(project, `restored_${sessionId}.jsonl`), JSON.stringify(header) + transcript.slice(newline), { mode: 0o600 });
    return sessionId;
  },
};

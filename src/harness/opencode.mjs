// OpenCode adapter (@opencode/cli 2.x) — `opencode run --format json --auto`.
//
// What matters here:
// - config: `providers` (package/settings/env), ordered `permissions` rules (last match wins),
//   MCP servers under `mcp.servers` with `environment`, written to the isolated HOME;
// - MCP tools are only exposed through the background service: `run --standalone` connects
//   the servers but never offers their tools. So the run uses the service, inside the run's
//   isolated HOME/XDG tree, and stops it afterwards;
// - the service connects MCP servers ASYNCHRONOUSLY, and a session only gets the tools of the
//   servers connected when it is created: the service is started first, and the run waits for
//   `mcp list` to show every server connected;
// - the service is discovered through $TMPDIR, so the run gets its own TMPDIR (otherwise a
//   service started by another run, with another config, would be reused);
// - the service binds a fixed port (49374) unless told otherwise, so the run gets its own port
//   too (otherwise any other OpenCode service on the host makes `service start` fail);
// - the project's opencode.json and .opencode/ override the generated config and can load plugins:
//   below `tools: full` they are ignored, or a pull request could allow itself a shell. That also
//   turns off the repository's AGENTS.md, which is copied to the global one instead;
// - `codemode: false` puts the MCP tools in the model's tool list (`harness_<tool>`) instead
//   of behind the Code Mode `execute` tool.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { npmInstall } from './install.mjs';
import { deepMerge, isPlainObject } from '../util.mjs';
import { capture } from './exec.mjs';
import { repositoryInstructions } from './instructions.mjs';

const rule = (action, resource, effect) => ({ action, resource, effect });

/** A port of 127.0.0.1 that is free right now (the system picks it; `service set port 0` is refused). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** `opencode mcp list` shows every server in a final state (`✓ name  connected`, failed…). */
export function mcpReady(output, names) {
  return names.every((n) => new RegExp(`^\\s*\\S*\\s*${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(connected|failed|error|disabled|needs[_ ]auth)`, 'mi').test(output));
}

export function permissionRules(perms) {
  const rules = [
    rule('*', '*', 'allow'),
    rule('question', '*', 'deny'), // nobody is there to answer
    rule('read', '*.env', 'deny'),
    rule('read', '*.env.*', 'deny'),
    rule('read', '*.env.example', 'allow'),
  ];
  if (!perms.edit) rules.push(rule('edit', '*', 'deny'));
  if (perms.bash === 'none') rules.push(rule('shell', '*', 'deny'));
  if (perms.bash === 'allowlist') rules.push(rule('shell', '*', 'deny'), ...perms.allowBash.map((g) => rule('shell', g, 'allow')));
  if (!perms.web) rules.push(rule('webfetch', '*', 'deny'), rule('websearch', '*', 'deny'));
  return rules;
}

export function buildConfig({ model, endpoint, perms, mcpServers, harnessConfig }) {
  const servers = {};
  for (const [name, s] of Object.entries(mcpServers)) {
    servers[name] = s.url
      ? { type: 'remote', url: s.url, headers: s.headers ?? {}, codemode: false }
      : { type: 'local', command: [s.command, ...(s.args ?? [])], environment: s.env ?? {}, codemode: false };
  }
  const config = {
    $schema: 'https://opencode.ai/config.json',
    update: 'disable',
    share: 'disabled',
    permissions: permissionRules(perms),
    mcp: { servers },
    // Without a provider, OpenCode asks the user to pick one on the first search; nobody can
    // answer in CI, so every call ended "Web search cancelled". Exa needs no key.
    ...(perms.web ? { websearch: { provider: 'exa' } } : {}),
  };
  if (endpoint.custom) {
    config.providers = {
      [endpoint.provider]: {
        name: endpoint.provider,
        package: endpoint.protocol === 'anthropic' ? '@opencode/ai/providers/anthropic' : '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: endpoint.baseUrl },
        ...(endpoint.keyEnv ? { env: [endpoint.keyEnv] } : {}),
        models: { [model.id]: { name: model.id } },
      },
    };
  }
  return isPlainObject(harnessConfig) ? deepMerge(config, harnessConfig) : config;
}

export default {
  id: 'opencode',
  validate({ model, endpoint }) {
    if (!model.provider && !endpoint.custom) throw new Error('opencode needs `model` as provider/model, e.g. anthropic/claude-sonnet-5-5');
  },
  streaming: true,
  install: ({ version, toolsDir, log, meta }) => npmInstall({ id: 'opencode', pkg: meta.package, bin: meta.bin, version, toolsDir, log }),

  prepare(opts) {
    const { model, endpoint, home, workDir, perms } = opts;
    this.validate({ model, endpoint });
    const config = buildConfig(opts);
    const dir = path.join(home, '.config', 'opencode'); // XDG_CONFIG_HOME of the run
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify(config, null, 2));
    const tmp = path.join(home, '.tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const env = { TMPDIR: tmp };
    if (perms.level !== 'full') {
      env.OPENCODE_CONFIG_PROJECT_DISABLE = '1';
      const instructions = repositoryInstructions(workDir).map((f) => fs.readFileSync(f, 'utf8'));
      if (instructions.length) fs.writeFileSync(path.join(dir, 'AGENTS.md'), instructions.join('\n\n'));
    }
    return {
      env,
      modelArg: `${endpoint.custom ? endpoint.provider : model.provider}/${model.id}`,
      mcpNames: Object.keys(config.mcp.servers),
      files: { 'opencode.json': JSON.stringify(config, null, 2) },
    };
  },

  /** Start the service on a port of its own and wait until every MCP server has connected (or failed). */
  async beforeRun({ bin, env, cwd, prepared, log = () => {} }) {
    // Its own port, written to service.json in the isolated HOME. The port is free when picked,
    // not reserved: if something takes it before the service binds it, once more on another.
    for (let attempt = 0; attempt < 2; attempt++) {
      await capture(bin, ['service', 'set', 'port', String(await freePort())], { env, cwd, timeoutMs: 30_000 });
      const r = await capture(bin, ['service', 'start'], { env, cwd, timeoutMs: 60_000 });
      if (r.code === 0 || !/in use/i.test(r.stdout + r.stderr)) break;
    }
    const names = prepared.mcpNames ?? [];
    const deadline = Date.now() + 60_000;
    let last = '';
    while (Date.now() < deadline) {
      last = (await capture(bin, ['mcp', 'list'], { env, cwd, timeoutMs: 30_000 })).stdout;
      if (mcpReady(last, names)) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    log(`OpenCode: MCP servers not all connected after 60s:\n${last.trim()}`);
    return false;
  },

  command({ prepared, prompt, extraArgs, sessionId }) {
    return { args: ['run', '--format', 'json', '--auto', '-m', prepared.modelArg, ...(sessionId ? ['-s', sessionId] : []), ...extraArgs, prompt], stdin: null };
  },

  parse(obj) {
    const p = obj.part ?? {};
    switch (obj.type) {
      case 'step_start':
        return obj.sessionID ? [{ t: 'session', id: obj.sessionID }] : [];
      case 'text':
        return p.text ? [{ t: 'text', text: p.text }] : [];
      case 'tool_use': {
        const st = p.state ?? {};
        const out = [{ t: 'tool', name: p.tool, input: st.input }];
        if (st.status === 'completed' || st.status === 'error') out.push({ t: 'tool_result', name: p.tool, output: st.output ?? '', error: st.status === 'error' ? st.error ?? 'error' : null });
        return out;
      }
      case 'step_finish': {
        const tk = p.tokens ?? {};
        return [{ t: 'usage', input: (tk.input ?? 0) + (tk.cache?.read ?? 0), output: (tk.output ?? 0) + (tk.reasoning ?? 0), cost: typeof p.cost === 'number' ? p.cost : undefined }];
      }
      case 'error':
        return [{ t: 'error', message: obj.error?.data?.message ?? obj.error?.message ?? obj.error?.name ?? 'opencode error' }];
      default:
        return [];
    }
  },

  async importSession({ bin, env, cwd, dir }) {
    const file = path.join(dir, 'opencode-session.json');
    const meta = path.join(dir, 'meta.json');
    if (!fs.existsSync(file) || !fs.existsSync(meta)) return null;
    const { sessionId } = JSON.parse(fs.readFileSync(meta, 'utf8'));
    const r = await capture(bin, ['session', 'import', file], { env, cwd });
    return r.code === 0 ? sessionId : null;
  },

  async exportSession({ bin, env, cwd, dir, sessionId }) {
    const r = await capture(bin, ['session', 'export', sessionId], { env, cwd });
    const start = r.stdout.indexOf('{');
    if (r.code !== 0 || start < 0) return false;
    fs.writeFileSync(path.join(dir, 'opencode-session.json'), r.stdout.slice(start));
    return true;
  },

  async cleanup({ bin, env, cwd }) {
    await capture(bin, ['service', 'stop'], { env, cwd, timeoutMs: 30_000 });
  },
};

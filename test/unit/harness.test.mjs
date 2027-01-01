import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createClient } from '../../src/github/api.mjs';
import { runHarness, describe } from '../../src/runner.mjs';
import { capture } from '../../src/harness/exec.mjs';
import { runCheck } from '../../src/stages/run.mjs';
import { lockFile, manifestOf } from '../../src/harness/install.mjs';
import { sandboxDecision, dropLinks, takeEnv, safePath, modesToRestore } from '../../src/sandbox.mjs';
import { readRegular } from '../../src/util.mjs';
import { collect } from '../../src/contract.mjs';
import { buildConfig as opencodeConfig } from '../../src/harness/opencode.mjs';
import { fileURLToPath } from 'node:url';
import { getAdapter, createAccumulator, permissionProfile, splitArgs, HARNESS_IDS } from '../../src/harness/index.mjs';
import { buildConfig as codexConfig, withUserToml } from '../../src/harness/codex.mjs';
import { readInputs } from '../../src/inputs.mjs';
import { toolList } from '../../src/harness/pi.mjs';
import { buildConfig as openclawConfig } from '../../src/harness/openclaw.mjs';
import { mcpConfig as openclaudeMcp } from '../../src/harness/openclaude.mjs';
import { resolveEndpoint } from '../../src/harness/providers.mjs';
import { redactMcpSecrets, validateRun, checkSkillAvailable } from '../../src/stages/prepare.mjs';
import { toToml } from '../../src/util.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'events');

function replay(id, file) {
  const adapter = getAdapter(id);
  const acc = createAccumulator();
  const text = fs.readFileSync(path.join(FIX, file), 'utf8');
  const state = {};
  const events = adapter.streaming
    ? text.split('\n').filter(Boolean).flatMap((l) => adapter.parse(JSON.parse(l), state))
    : adapter.parseAll(text);
  for (const ev of events) acc.push(ev);
  return { acc, events };
}

const ext = (id) => (id === 'openclaw' ? 'json' : 'jsonl'); // OpenClaw prints one JSON document

for (const id of HARNESS_IDS) {
  test(`${id}: tool run is parsed into the normalised model`, () => {
    const { acc, events } = replay(id, `${id}-tools.${ext(id)}`);
    assert.match(acc.finalText, /ECHO_DONE/);
    assert.equal(acc.tools, 2, `${id} tool calls: ${acc.toolCalls}`);
    assert.ok(acc.toolCalls.some((n) => /report_finding/.test(n)));
    assert.ok(acc.inputTokens > 0);
    assert.equal(acc.errors.length, 0);
    assert.ok(acc.sessionId);
    assert.ok(events.some((e) => e.t === 'tool_result'));
  });

  test(`${id}: provider failure surfaces as an error`, () => {
    const { acc } = replay(id, `${id}-error.${ext(id)}`);
    assert.ok(acc.errors.length >= 1, `${id} errors`);
    assert.match(acc.errors.at(-1), /401|auth|Unauthorized|sign in/i);
  });
}

test('codex transient reconnect errors are warnings, turn.failed is the error', () => {
  const { acc, events } = replay('codex', 'codex-error.jsonl');
  assert.equal(acc.errors.length, 1);
  assert.ok(events.filter((e) => e.t === 'warning').length >= 1);
});

test('permission profiles', () => {
  assert.deepEqual(permissionProfile('read-only'), { level: 'read-only', edit: false, bash: 'none', allowBash: [], web: false });
  // allow_bash is for `edit`: a pattern such as `npm test*` runs code that can write anywhere
  assert.deepEqual(permissionProfile('read-only', ['npm test*']), permissionProfile('read-only'));
  assert.equal(permissionProfile('edit', ['npm test*']).bash, 'allowlist');
  assert.equal(permissionProfile('edit', ['npm test*']).bash, 'allowlist');
  assert.equal(permissionProfile('full').bash, 'all');
});

test('openclaw config: tool search off, permissions as deny lists, env-referenced key, skills dir', () => {
  const base = { model: { provider: 'mock', id: 'm1' }, mcpServers: { harness: { command: 'node', args: ['s.mjs'], env: { A: '1' } } }, workDir: '/w', skillsDir: '/h/.agents/skills' };
  const ro = openclawConfig({ ...base, endpoint: resolveEndpoint({ provider: 'mock', baseUrl: 'http://x/v1', apiKeyEnv: 'K' }), perms: permissionProfile('read-only') });
  assert.equal(ro.tools.toolSearch, false);
  for (const t of ['write', 'edit', 'apply_patch', 'exec', 'web_fetch', 'ask_user']) assert.ok(ro.tools.deny.includes(t), t);
  assert.equal(ro.tools.exec.mode, 'deny');
  assert.deepEqual(ro.models.providers.mock.apiKey, { source: 'env', provider: 'env', id: 'K' }); // never the key itself
  assert.deepEqual(ro.secrets.providers.env, { source: 'env' });
  assert.deepEqual(ro.skills.load.extraDirs, ['/h/.agents/skills']);
  assert.equal(ro.agents.defaults.workspace, '/w');
  assert.equal(ro.agents.defaults.skipBootstrap, true); // no AGENTS.md / SOUL.md / … seeded into the checkout
  assert.equal(openclawConfig({ ...base, endpoint: resolveEndpoint({ provider: 'mock', baseUrl: 'http://x/v1' }), perms: permissionProfile('read-only'), harnessConfig: { agents: { defaults: { skipBootstrap: false } } } }).agents.defaults.skipBootstrap, false); // harness_config can bring it back
  assert.deepEqual(ro.mcp.servers.harness, { command: 'node', args: ['s.mjs'], env: { A: '1' } });
  const full = openclawConfig({ ...base, model: { provider: 'anthropic', id: 'claude-haiku-5-5' }, endpoint: resolveEndpoint({ provider: 'anthropic' }), perms: permissionProfile('full') });
  assert.ok(!full.tools.deny.includes('exec'));
  assert.equal(full.tools.exec.mode, 'full');
  assert.equal(full.models, undefined); // a built-in provider needs no provider block
  assert.equal(full.agents.defaults.model, 'anthropic/claude-haiku-5-5');
});

test('codex config: sandbox, providers, MCP auto-approval', () => {
  const base = { model: { provider: 'openrouter', id: 'qwen/qwen3-coder' }, perms: permissionProfile('read-only'), mcpServers: { harness: { command: 'node', args: ['s'] } }, workDir: '/w' };
  const cfg = codexConfig({ ...base, endpoint: resolveEndpoint({ provider: 'openrouter' }) });
  assert.equal(cfg.sandbox_mode, 'read-only');
  assert.equal(cfg.model_provider, 'openrouter');
  assert.equal(cfg.model_providers.openrouter.env_key, 'OPENROUTER_API_KEY');
  assert.equal(cfg.mcp_servers.harness.default_tools_approval_mode, 'approve');
  const openai = codexConfig({ ...base, model: { provider: 'openai', id: 'gpt-5.1' }, endpoint: resolveEndpoint({ provider: 'openai' }) });
  assert.equal(openai.model_provider, undefined);
  assert.throws(() => codexConfig({ ...base, model: { provider: 'anthropic', id: 'x' }, endpoint: resolveEndpoint({ provider: 'anthropic' }) }), /OpenAI-compatible/);
});

test('codex: TOML harness_config keeps its top-level keys at the top level', () => {
  const base = { model: { provider: 'openai', id: 'gpt-5.1' }, endpoint: resolveEndpoint({ provider: 'openai' }), perms: permissionProfile('edit'), mcpServers: { harness: { command: 'node', args: ['s'] } }, workDir: '/w' };
  const generated = toToml(codexConfig(base), { inline: [/^mcp_servers\.[^.]+\.(env|http_headers)$/] });
  const user = 'model_reasoning_effort = "high"\nmodel = "gpt-5.1-codex" # mine\n\n[profiles.ci]\napproval_policy = "never"\n';
  const merged = withUserToml(generated, user);
  const firstTable = merged.search(/^\[/m);
  assert.ok(merged.indexOf('model_reasoning_effort = "high"') < firstTable, merged); // not inside [projects."/w"]
  assert.deepEqual(merged.match(/^model = .*$/gm), ['model = "gpt-5.1-codex" # mine']); // the user's value, once
  assert.match(merged, /^approval_policy = "never"$/m); // generated keys the user did not set stay
  assert.ok(merged.indexOf('[profiles.ci]') > merged.indexOf('[projects."/w"]'));
  assert.equal(merged.match(/^approval_policy/gm).length, 2); // top level + the user's profile
  // tables only, or keys only
  assert.ok(withUserToml(generated, '[profiles.ci]\na = 1\n').startsWith('model = "gpt-5.1"'));
  assert.ok(withUserToml(generated, 'x = [\n  1,\n]\n').indexOf('x = [') < withUserToml(generated, 'x = [\n  1,\n]\n').search(/^\[/m));

  // a .toml path is read, like a .json path is
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-toml-')), 'codex.toml');
  fs.writeFileSync(file, user);
  const read = (over) => readInputs({ INPUT_MODEL: 'a/b', INPUT_HARNESS_CONFIG: over }).harnessConfig;
  assert.equal(read(file), user);
  assert.equal(read('a = "b.toml"'), 'a = "b.toml"'); // inline TOML is kept as it is
});

test('mistakes the inputs alone show are reported before anything is posted or installed', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-validate-'));
  const v = (harness, over = {}) => {
    const i = readInputs(Object.fromEntries(Object.entries({ model: 'anthropic/m', harness, ...over }).map(([k, x]) => [`INPUT_${k.toUpperCase()}`, x])));
    const model = { provider: i.model.split('/')[0], id: i.model.split('/').slice(1).join('/') };
    if (!i.model.includes('/')) Object.assign(model, { provider: '', id: i.model });
    return () => { validateRun({ adapter: getAdapter(harness), model, endpoint: resolveEndpoint({ provider: model.provider, baseUrl: i.baseUrl, apiKeyEnv: i.apiKeyEnv }), budgetUsd: i.budgetUsd }); checkSkillAvailable({ inputs: i, workDir: work }); };
  };
  assert.throws(v('codex'), /only speaks OpenAI-compatible/);
  assert.throws(v('codex', { model: 'acme/m' }), /does not know provider "acme"/);
  v('codex', { model: 'openrouter/anthropic/m' })();
  // codex speaks only the Responses API, which some known providers do not serve
  assert.throws(v('codex', { model: 'deepseek/deepseek-chat' }), /Responses API/);
  assert.throws(v('codex', { model: 'google/x' }), /Responses API/);
  v('codex', { model: 'openrouter/deepseek/deepseek-chat' })();
  // codex reports no cost: a budget it cannot enforce is refused
  assert.throws(v('codex', { model: 'openai/gpt-5.1', budget_usd: '1' }), /budget_usd cannot be enforced/);
  v('opencode', { model: 'openai/gpt-5.1', budget_usd: '1' })();
  assert.throws(v('opencode', { model: 'bare-model' }), /needs `model` as provider\/model/);
  assert.throws(v('openclaw', { model: 'bare-model' }), /needs `model` as provider\/model/);
  assert.throws(v('openclaude', { model: 'bare-model' }), /needs `model` as provider\/model/);
  assert.throws(v('openclaude', { model: 'acme/m' }), /unknown provider "acme"/);
  v('openclaude', { model: 'acme/m', base_url: 'https://llm.acme.dev/v1', budget_usd: '1' })();
  v('pi', { model: 'bare-model' })(); // pi has a default provider
  // a skill to use that nothing provides
  assert.throws(v('pi', { skill: 'lint' }), /skill "lint" is not installed/);
  fs.mkdirSync(path.join(work, '.claude', 'skills', 'lint'), { recursive: true });
  fs.writeFileSync(path.join(work, '.claude', 'skills', 'lint', 'SKILL.md'), '---\nname: lint\n---\n');
  v('pi', { skill: 'lint' })();
  v('pi', { skill: 'remote-one', skills: 'acme/skills' })(); // known only after the clone
});

test('every pinned harness version has a lockfile of its whole dependency tree', () => {
  const versions = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'harness', 'versions.json'), 'utf8'));
  for (const [id, meta] of Object.entries(versions)) {
    const file = lockFile(id, meta.version);
    assert.ok(fs.existsSync(file), `${file} is missing: run node scripts/bump-harnesses.mjs --lock`);
    const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(manifestOf(lock).dependencies, { [meta.package]: meta.version }, id); // exact, the pinned one
    const top = lock.packages[`node_modules/${meta.package}`];
    assert.equal(top.version, meta.version, id);
    // (a bundled package ships inside its parent's tarball, which has the hash)
    for (const [where, p] of Object.entries(lock.packages)) if (where && !p.link && !p.inBundle) assert.ok(p.integrity, `${id}: ${where} has no integrity hash`);
  }
});

test('the agent gets its own user whenever it can run code, if the runner allows it', () => {
  const yes = () => ({ ok: true, reason: '' });
  const no = () => ({ ok: false, reason: 'darwin runner' });
  const shell = permissionProfile('full');
  const noShell = permissionProfile('edit');
  assert.equal(sandboxDecision({ mode: 'auto', perms: shell, support: yes }).enabled, true);
  assert.equal(sandboxDecision({ mode: 'auto', perms: noShell, loopUntil: 'npm test', support: yes }).enabled, true); // the check runs code the agent wrote
  assert.equal(sandboxDecision({ mode: 'auto', perms: noShell, support: yes }).enabled, false);
  assert.equal(sandboxDecision({ mode: 'auto', perms: permissionProfile('edit', ['npm test*']), support: yes }).enabled, true);
  const fallback = sandboxDecision({ mode: 'auto', perms: shell, support: no });
  assert.deepEqual([fallback.enabled, fallback.warn], [false, true]);
  assert.throws(() => sandboxDecision({ mode: 'on', perms: noShell, support: no }), /cannot run the agent as its own user \(darwin runner\)/);
  assert.equal(sandboxDecision({ mode: 'on', perms: noShell, support: yes }).enabled, true);
  assert.equal(sandboxDecision({ mode: 'off', perms: shell, support: yes }).enabled, false);
  // the agent's environment comes from its private file, once, and replaces what sudo left
  const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-env-')), 'agent-env.json');
  fs.writeFileSync(envFile, JSON.stringify({ ANTHROPIC_API_KEY: 'k', HARNESS_STATE_DIR: '/s', PATH: '/ignored' }));
  const target = { HARNESS_ENV_FILE: envFile, PATH: '/usr/bin', HOME: '/h', SUDO_USER: 'runner', SUDO_COMMAND: 'x' };
  takeEnv(target);
  assert.deepEqual(target, { ANTHROPIC_API_KEY: 'k', HARNESS_STATE_DIR: '/s', PATH: '/usr/bin', HOME: '/h' });
  assert.ok(!fs.existsSync(envFile));
  // what is uploaded holds no link
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-links-'));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a', 'kept.txt'), 'k');
  fs.symlinkSync('/etc/hosts', path.join(dir, 'a', 'out'));
  fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'loop'));
  assert.equal(dropLinks(dir).length, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'a')), ['kept.txt']);
});

test('what the agent leaves cannot reach the runner: log lines, links, PATH', () => {
  // a message cannot start a workflow command on a line of its own
  for (const ev of [{ t: 'error', message: 'boom\n::error title=fake::x' }, { t: 'warning', message: 'a\r\n::add-mask::y' }, { t: 'tool_result', name: 'shell', error: 'e\n::stop-commands::z' }, { t: 'tool', name: 'x\n::error::n', input: {} }]) {
    assert.ok(!describe(ev).includes('\n'), JSON.stringify(ev));
  }
  // results are read from regular files only
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-regular-'));
  fs.writeFileSync(path.join(dir, 'secret'), 'SECRET');
  fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'structured_output.json'));
  fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'outbox.jsonl'));
  assert.equal(readRegular(path.join(dir, 'structured_output.json')), null);
  assert.equal(readRegular(path.join(dir, 'secret')), 'SECRET');
  assert.deepEqual(collect(dir), { findings: [], inline: [], progress: '', structured: null });
  // PATH without the directories the agent could write
  assert.equal(safePath(['/w/repo/.venv/bin', '/usr/bin', '/w/repo', '/w/repository/bin', '/bin'].join(path.delimiter), ['/w/repo']), ['/usr/bin', '/w/repository/bin', '/bin'].join(path.delimiter));
});

test('modes are given back only to paths that are still plain files or directories', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-modes-'));
  const file = path.join(dir, 'kept.txt');
  const sub = path.join(dir, 'sub');
  const now = path.join(dir, 'was-a-file');
  fs.writeFileSync(file, 'k');
  fs.mkdirSync(sub);
  fs.symlinkSync('/etc/hosts', now); // a file the agent turned into a link
  const listed = [`600 ${file}`, `755 ${sub}`, `644 ${now}`, `644 ${path.join(dir, 'gone.txt')}`].join('\0') + '\0';
  const byMode = modesToRestore(listed);
  assert.deepEqual(Object.fromEntries([...byMode].map(([m, ps]) => [m, ps])), { 600: [file], 755: [sub] });
});

test('the executable bit stays as the agent left it when the modes are given back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-modes-x-'));
  // name: mode before the run → mode the run leaves (`a+rwX` first) → mode given back
  const cases = {
    'script.sh': [0o755, 0o777, '755'], // untouched
    'plain.txt': [0o644, 0o666, '644'],
    'private.sh': [0o700, 0o777, '700'],
    'lost.sh': [0o755, 0o666, '644'], // chmod -x
    'gained.sh': [0o644, 0o777, '755'], // chmod +x
    'gained-private.sh': [0o600, 0o777, '700'],
  };
  const listed = Object.entries(cases).map(([name, [before, after]]) => {
    fs.writeFileSync(path.join(dir, name), '');
    fs.chmodSync(path.join(dir, name), after);
    return `${before.toString(8)} ${path.join(dir, name)}\0`;
  }).join('');
  const back = Object.fromEntries([...modesToRestore(listed)].flatMap(([mode, files]) => files.map((f) => [path.basename(f), mode])));
  assert.deepEqual(back, Object.fromEntries(Object.entries(cases).map(([name, [, , mode]]) => [name, mode])));
});

test('pi tool list keeps MCP tools', () => {
  assert.deepEqual(toolList(permissionProfile('read-only')), ['read', 'grep', 'find', 'ls', 'mcp__*']);
  assert.ok(toolList(permissionProfile('full')).includes('bash'));
});

test('openclaw command: the action picks the session id, then reuses it', () => {
  const a = getAdapter('openclaw');
  const first = a.command({ prepared: { newSessionId: 'new-id' }, prompt: 'hi', extraArgs: [], sessionId: null, timeoutMinutes: 2 });
  assert.equal(first.sessionId, 'new-id');
  assert.deepEqual(first.args.slice(0, 4), ['agent', '--local', '--session-id', 'new-id']);
  assert.ok(first.args.includes('--json'));
  assert.equal(first.args[first.args.indexOf('--timeout') + 1], '120');
  assert.equal(a.command({ prepared: { newSessionId: 'new-id' }, prompt: 'hi', extraArgs: [], sessionId: 'old-id' }).sessionId, 'old-id');
});

test('runner: exit 1 after a finished turn keeps the result; exit 1 without one fails', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-runner-'));
  const fake = (lines, code) => {
    const script = path.join(tmp, `fake-${code}-${lines.length}.mjs`);
    fs.writeFileSync(script, `${lines.map((l) => `console.log(${JSON.stringify(JSON.stringify(l))});`).join('\n')}\nprocess.exit(${code});\n`);
    return script;
  };
  const run = (script) => runHarness({ adapter: getAdapter('opencode'), bin: process.execPath, args: [script], stdin: null, cwd: tmp, env: process.env, executionFile: path.join(tmp, `exec-${path.basename(script)}.jsonl`), limits: { maxSteps: 50, timeoutMinutes: 1, budgetUsd: 0 }, log: () => {} });
  const finished = [
    { type: 'tool_use', part: { tool: 'websearch', state: { status: 'error', input: {}, error: 'Web search cancelled' } } },
    { type: 'text', sessionID: 's', part: { text: 'REPORT DONE' } },
    { type: 'step_finish', part: { reason: 'stop', tokens: { input: 1, output: 1 }, cost: 0 } },
  ];
  const ok = await run(fake(finished, 1));
  assert.equal(ok.status, 'success');
  assert.match(ok.acc.finalText, /REPORT DONE/);
  const bad = await run(fake([{ type: 'step_start', sessionID: 's', part: {} }], 1));
  assert.equal(bad.status, 'error');
  assert.match(bad.acc.errors.at(-1), /exited with code 1/);

  // a remark followed by more work is not a finished turn: the harness died in the middle
  const midTask = [
    { type: 'text', sessionID: 's', part: { text: 'I will start by reading the code.' } },
    { type: 'tool_use', part: { tool: 'edit', state: { status: 'completed', input: {}, output: 'ok' } } },
  ];
  const crashed = await run(fake(midTask, 2));
  assert.equal(crashed.status, 'error');
  assert.match(crashed.acc.errors.at(-1), /exited with code 2/);
  // … and neither is a process killed by a signal, whatever it printed last
  const script = path.join(tmp, 'killed.mjs');
  fs.writeFileSync(script, `console.log(${JSON.stringify(JSON.stringify(finished[1]))});\nsetTimeout(() => process.kill(process.pid, 'SIGKILL'), 50);\nsetTimeout(() => {}, 5000);\n`);
  const killed = await run(script);
  assert.equal(killed.status, 'error');
});

test('runner: a harness that exits without reading its stdin is an error, not a crash', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-runner-stdin-'));
  // codex gets its prompt on stdin; a prompt larger than the pipe buffer is still being written
  // when the process is already gone
  const result = await runHarness({ adapter: getAdapter('codex'), bin: process.execPath, args: ['-e', 'process.exit(3)'], stdin: 'x'.repeat(2_000_000), cwd: tmp, env: process.env, executionFile: path.join(tmp, 'exec.jsonl'), limits: { maxSteps: 50, timeoutMinutes: 1, budgetUsd: 0 }, log: () => {} });
  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 3);
  const helper = await capture(process.execPath, ['-e', 'process.exit(4)'], { env: process.env, cwd: tmp, stdin: 'x'.repeat(2_000_000) });
  assert.equal(helper.code, 4);
});

test('openclaw: output that is JSON but not a result document is an error, and the run still ends', async () => {
  const a = getAdapter('openclaw');
  for (const out of ['null', '42', '"oops"']) assert.match(a.parseAll(out)[0].message, /printed no result/, out);
  assert.deepEqual(a.parseAll(''), []);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-runner-openclaw-'));
  const result = await runHarness({ adapter: a, bin: process.execPath, args: ['-e', 'console.log("null")'], stdin: null, cwd: tmp, env: process.env, executionFile: path.join(tmp, 'exec.jsonl'), limits: { maxSteps: 50, timeoutMinutes: 1, budgetUsd: 0 }, log: () => {} });
  assert.equal(result.status, 'error');
});

test('GitHub client: a dropped connection is retried for a read, never for a write', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method);
    // the first request of each method is cut before any answer
    if (seen.filter((m) => m === req.method).length === 1) return req.socket.destroy();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const github = createClient({ token: 't', apiUrl: `http://127.0.0.1:${port}`, retryDelayMs: 1 });
  try {
    assert.deepEqual(await github.get('/x'), { ok: true });
    assert.deepEqual(seen, ['GET', 'GET']);
    await assert.rejects(github.post('/x', { a: 1 }));
    assert.deepEqual(seen, ['GET', 'GET', 'POST']); // not sent twice
  } finally {
    server.close();
  }
});

test('GitHub client: a long list gives its newest items when its length is known; a stalled request ends', async () => {
  const pages = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/stall') return; // never answers
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    const items = Array.from({ length: 730 }, (_, i) => ({ id: i })).slice((page - 1) * 100, page * 100);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(items));
  });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  const github = createClient({ token: 't', apiUrl: `http://127.0.0.1:${port}`, retryDelayMs: 1 });
  const impatient = createClient({ token: 't', apiUrl: `http://127.0.0.1:${port}`, retryDelayMs: 1, timeoutMs: 100 });
  try {
    const newest = await github.paginate('/comments', { max: 200, total: 730 });
    assert.deepEqual([newest.length, newest[0].id, newest.at(-1).id], [200, 530, 729]);
    assert.deepEqual(pages, [6, 7, 8]); // the five pages before them are not requested
    pages.length = 0;
    const oldest = await github.paginate('/comments', { max: 200 }); // length unknown: as before
    assert.deepEqual([oldest.length, oldest[0].id, oldest.at(-1).id], [200, 0, 199]);
    assert.deepEqual(pages, [1, 2]);
    assert.equal((await github.paginate('/comments', { max: 1000, total: 730 })).length, 730); // everything fits
    await assert.rejects(impatient.post('/stall', { a: 1 }), /timeout|aborted/i);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('runner: raw output cannot issue workflow commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-runner-raw-'));
  const lines = [];
  const script = 'console.log("::add-mask::hello"); console.log("::error::made up by the agent");';
  await runHarness({ adapter: getAdapter('opencode'), bin: process.execPath, args: ['-e', script], stdin: null, cwd: tmp, env: process.env, executionFile: path.join(tmp, 'exec.jsonl'), limits: { maxSteps: 50, timeoutMinutes: 1, budgetUsd: 0 }, log: (l) => lines.push(l), showFullOutput: true });
  const token = /^::stop-commands::([0-9a-f]{32})$/.exec(lines[0])?.[1];
  assert.ok(token, lines[0]);
  assert.deepEqual(lines.slice(1), ['::add-mask::hello', '::error::made up by the agent', `::${token}::`]); // commands are off in between
  // without show_full_output nothing raw is printed, so nothing needs suspending
  const quiet = [];
  await runHarness({ adapter: getAdapter('opencode'), bin: process.execPath, args: ['-e', script], stdin: null, cwd: tmp, env: process.env, executionFile: path.join(tmp, 'exec2.jsonl'), limits: { maxSteps: 50, timeoutMinutes: 1, budgetUsd: 0 }, log: (l) => quiet.push(l) });
  assert.ok(!quiet.some((l) => l.startsWith('::')), quiet.join('\n'));
});

test('opencode: web search gets a keyless provider only when web access is allowed', () => {
  const base = { model: { provider: 'anthropic', id: 'm' }, endpoint: resolveEndpoint({ provider: 'anthropic' }), mcpServers: {} };
  assert.deepEqual(opencodeConfig({ ...base, perms: permissionProfile('full') }).websearch, { provider: 'exa' });
  assert.equal(opencodeConfig({ ...base, perms: permissionProfile('read-only') }).websearch, undefined);
});

test('MCP header and env values are redacted from the configs kept in the report', () => {
  const mcpConfig = {
    docs: { url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer docs-token-123' } },
    db: { command: 'npx', args: ['-y', 'db-mcp'], env: { DATABASE_URL: 'postgres://u:p"w@host/db', MODE: 'ro' } },
  };
  const mcpServers = { ...mcpConfig, harness: { command: 'node', args: ['s.mjs'], env: { HARNESS_STATE: '/tmp/state' } } };
  const base = { model: { provider: 'openai', id: 'm' }, endpoint: resolveEndpoint({ provider: 'openai' }), perms: permissionProfile('read-only'), mcpServers, workDir: '/w', skillsDir: '/s' };
  const configs = [
    JSON.stringify(opencodeConfig(base), null, 2),
    toToml(codexConfig(base), { inline: [/^mcp_servers\.[^.]+\.(env|http_headers)$/] }),
    JSON.stringify(openclawConfig(base), null, 2),
    JSON.stringify(openclaudeMcp(mcpServers), null, 2),
  ];
  for (const text of configs) {
    assert.match(text, /docs-token-123/); // the live config needs them
    const shown = redactMcpSecrets(text, mcpConfig);
    assert.doesNotMatch(shown, /docs-token-123|postgres:|p\\"w/);
    assert.match(shown, /"\*\*\*"/);
    assert.match(shown, /docs\.example\/mcp/); // not a secret
    assert.match(shown, /\/tmp\/state/); // the action's own server is left alone
  }
  assert.equal(redactMcpSecrets('{"a":"b"}', null), '{"a":"b"}');
});

test('splitArgs honours quotes', () => {
  assert.deepEqual(splitArgs(`--a 1 --b "two words" --c ''`), ['--a', '1', '--b', 'two words', '--c', '']);
});

test('runner: a harness that exits 0 without an answer or a tool call did nothing: an error', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-runner-empty-'));
  const run = (id, lines) => runHarness({ adapter: getAdapter(id), bin: process.execPath, args: ['-e', lines.map((l) => `console.log(${JSON.stringify(JSON.stringify(l))})`).join(';')], stdin: null, cwd: tmp, env: process.env, executionFile: path.join(tmp, `${id}.jsonl`), limits: { maxSteps: 50, timeoutMinutes: 1, budgetUsd: 0 }, log: () => {} });
  for (const id of HARNESS_IDS) {
    const r = await run(id, []);
    assert.equal(r.status, 'error', id);
    assert.match(r.acc.errors.at(-1), new RegExp(`^${id} exited with code 0, without an answer`));
  }
  // a turn that says nothing is not an answer either
  assert.equal((await run('codex', [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 0 } }])).status, 'error');
  assert.equal((await run('openclaw', [{ payloads: [], meta: {} }])).status, 'error');
  // a run whose result is what its tools did is a success without a last message
  assert.equal((await run('pi', [{ type: 'tool_execution_start', toolName: 'mcp__harness__submit_structured_output', args: {} }])).status, 'success');
});

test('the allow_bash check of the e2e workflow needs a refusal, not only the absence of a result', async () => {
  const { shellCalls, missingEvidence } = await import('../e2e/check-allow-bash.mjs');
  const call = (command, result) => [{ t: 'tool', name: 'bash', input: { command } }, { t: 'tool_result', name: 'bash', output: '', error: null, ...result }];
  const check = (...calls) => missingEvidence(shellCalls(calls.flat().map((e) => JSON.stringify(e)).join('\n')), 'runner-1');
  const echo = call('echo allowed > A.txt');
  assert.deepEqual(check(echo, call('hostname > DENIED.txt', { error: 'denied by a rule' })), []);
  assert.match(check(echo).join(), /never tried/);
  assert.match(check(echo, call('hostname > DENIED.txt')).join(), /not allowed ran/);
  assert.match(check(echo, call('hostname', { error: 'x' }), call('uname -n', { output: 'runner-1\n' })).join(), /has the hostname/);
  assert.match(check(call('hostname', { error: 'denied' })).join(), /no allowed echo/);
});

test('a character cut between two reads of the output of a helper is kept (a saved conversation)', async () => {
  // "é" is two bytes: they arrive apart, as they do at the edge of a pipe buffer
  const script = `const b = Buffer.from('{"text":"é"}'); const at = b.indexOf(0xc3) + 1; process.stdout.write(b.subarray(0, at)); setTimeout(() => process.stdout.write(b.subarray(at)), 200);`;
  assert.equal((await capture(process.execPath, ['-e', script], { env: process.env, cwd: process.cwd() })).stdout, '{"text":"é"}');
  // … and in the output of the completion check, which the agent reads
  assert.equal((await runCheck(`printf 'caf\\303'; sleep 0.2; printf '\\251'`, { env: process.env, cwd: process.cwd() })).output, 'café');
});

test('runner: the timeout stops what the harness started too', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-runner-timeout-'));
  // (an MCP server or a tool that keeps the output open: the run would wait for it)
  const script = "require('node:child_process').spawn('sleep', ['8'], { stdio: 'inherit' }); setTimeout(() => {}, 8000);";
  const result = await runHarness({ adapter: getAdapter('opencode'), bin: process.execPath, args: ['-e', script], stdin: null, cwd: tmp, env: process.env, executionFile: path.join(tmp, 'exec.jsonl'), limits: { maxSteps: 50, timeoutMinutes: 0.01, budgetUsd: 0 }, log: () => {} });
  assert.equal(result.status, 'timeout');
  assert.ok(result.durationMs < 5000, `took ${result.durationMs} ms`);
});

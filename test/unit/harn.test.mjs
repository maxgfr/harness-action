import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getAdapter, resolveHarness, permissionProfile, createAccumulator } from '../../src/harness/index.mjs';
import { binaryInstall, HARN_ASSETS, harnChecksums } from '../../src/harness/install.mjs';
import { resolveEndpoint } from '../../src/harness/providers.mjs';
import { validateRun } from '../../src/stages/prepare.mjs';
import { buildPrompt, buildFollowupPrompt } from '../../src/prompt.mjs';
import { tmpDir } from './helpers.mjs';

const harn = getAdapter('harn');

function setup(t, provider, opts = {}) {
  const stateDir = tmpDir('harn');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const endpoint = resolveEndpoint({ provider, baseUrl: opts.baseUrl, apiKeyEnv: opts.apiKeyEnv });
  const warnings = [];
  const prepared = harn.prepare({
    model: { provider, id: 'vendor/model' }, endpoint, perms: permissionProfile('read-only'),
    stateDir, warn: (s) => warnings.push(s), ...opts,
  });
  const file = path.join(prepared.env.HARN_HOME, 'config.json');
  return { prepared, warnings, file, config: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('harn builds a private config and preserves native provider routing', (t) => {
  for (const provider of ['anthropic', 'openai', 'openrouter', 'ollama']) {
    const { prepared, file, config } = setup(t, provider);
    assert.equal(prepared.modelArg, `${provider}/vendor/model`);
    assert.equal(config.providers, undefined); // preserves native base-URL env overrides
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(prepared.env.HARN_HOME).mode & 0o777, 0o700);
  }
  for (const [provider, api] of [['anthropic', 'anthropic'], ['openai', 'openai-responses'], ['openrouter', 'openai-chat'], ['gateway', 'openai-chat']]) {
    const { config } = setup(t, provider, { baseUrl: 'http://mock/v1', apiKeyEnv: 'MY_KEY' });
    assert.deepEqual(config.providers[provider], { base_url: 'http://mock/v1', api, api_key_env: 'MY_KEY' });
  }
  assert.equal(setup(t, 'deepseek').config.providers.deepseek.api_key_env, 'DEEPSEEK_API_KEY');
  assert.equal(setup(t, 'openai', { apiKeyEnv: 'OTHER' }).config.providers.openai.api_key_env, 'OTHER');
  assert.deepEqual(setup(t, 'ollama', { baseUrl: 'http://local/v1' }).config.providers.ollama, { api: 'openai-chat', base_url: 'http://local/v1' });
  assert.equal(setup(t, 'ollama', { baseUrl: 'http://local/v1', apiKeyEnv: 'LOCAL_KEY' }).config.providers.ollama.api_key_env, 'LOCAL_KEY');
});

test('harn merges native config and warns about ignored MCP servers', (t) => {
  const { config, warnings } = setup(t, 'gateway', {
    baseUrl: 'http://mock/v1',
    mcpServers: { harness: { command: 'node' }, search: { url: 'https://mcp.invalid' } },
    harnessConfig: { providers: { gateway: { api: 'openai-responses' } }, permissions: { deny: ['Read(.env)'] }, max_tokens: 500 },
  });
  assert.deepEqual(config, { providers: { gateway: { api: 'openai-responses', base_url: 'http://mock/v1', api_key_env: 'OPENAI_API_KEY' } }, permissions: { deny: ['Read(.env)'] }, max_tokens: 500 });
  assert.match(warnings.join('\n'), /MCP.*harness, search/);
});

test('harn exposes only the permitted tools, including with an unrepresentable allowlist', (t) => {
  for (const [level, patterns, tools] of [
    ['read-only', [], 'read'], ['read-only', ['npm test*'], 'read'],
    ['edit', [], 'read,edit,write'], ['edit', ['npm test*'], 'read,edit,write'],
    ['full', [], 'read,edit,write,bash'],
  ]) {
    const { prepared, warnings } = setup(t, 'openai', { perms: permissionProfile(level, patterns) });
    assert.equal(prepared.tools, tools);
    assert.equal(warnings.some((m) => /disables bash/.test(m)), patterns.length > 0);
    const cmd = harn.command({ prepared, sessionId: '0123abcd', extraArgs: ['--reasoning', 'low'], prompt: '-a request' });
    assert.deepEqual(cmd, { args: ['-m', 'openai/vendor/model', '--json', '--resume', '0123abcd', '--tools', tools, '--reasoning', 'low', '--', '-a request'], stdin: null });
    assert.ok(!harn.command({ prepared, extraArgs: [], prompt: 'first' }).args.includes('--resume'));
  }
});

test('harn rejects incompatible inputs before installation', () => {
  const validate = (provider, more) => validateRun({ adapter: harn, model: { provider, id: 'm' }, endpoint: resolveEndpoint({ provider }), ...more });
  assert.throws(() => validate(''), /provider\/model/);
  assert.throws(() => validate('unknown'), /base_url/);
  validate('configured', { harnessConfig: { providers: { configured: { api: 'openai-chat', base_url: 'http://localhost' } } } });
  for (const name of ['chatgpt', 'claude-code']) assert.throws(() => validate(name), /CLI or interactive login/);
  assert.throws(() => validate('openai', { harnessConfig: 'a = 1' }), /JSON object/);
  assert.throws(() => validate('openai', { budgetUsd: 1 }), /budget_usd/);
  assert.throws(() => validate('openai', { jsonSchema: {} }), /json_schema/);
  assert.throws(() => validate('openai', { failOn: 'warning' }), /fail_on/);
  assert.throws(() => validate('openai', { loop: { maxIterations: 2 } }), /loop_until/);
  validate('openai', { loop: { maxIterations: 2, until: 'npm test' } });
  assert.throws(() => resolveHarness('harn', '../../other'), /release version/);
});

test('harn prompts use available context files and tools', () => {
  const opts = { harness: 'harn', stateDir: '/state', ctx: {}, mode: 'automation', perms: permissionProfile('edit', ['npm test*']), pr: {}, prCode: false, ciStatus: true, request: 'review' };
  const prompt = buildPrompt(opts);
  assert.match(prompt, /\/state\/pr.diff/);
  assert.match(prompt, /\/state\/ci.json/);
  assert.doesNotMatch(prompt, /mcp__|report_finding|get_pr_diff/);
  for (const text of [prompt, buildFollowupPrompt(opts)]) assert.match(text, /bash tool is disabled/);
});

// Recorded with harn v1.0.0 --json --tools read against test/mock-llm (Responses and HTTP 401).
test('harn JSONL normalizes complete messages, tool IDs, errors and incremental usage', () => {
  function replay(name) {
    const lines = fs.readFileSync(new URL(`../fixtures/events/harn-${name}.jsonl`, import.meta.url), 'utf8').trimEnd().split('\n');
    const state = {};
    return lines.flatMap((line) => harn.parse(JSON.parse(line), state));
  }
  const events = replay('tools');
  const acc = createAccumulator();
  for (const event of events) acc.push(event);
  assert.deepEqual(acc.texts, ['ECHO_DONE']);
  assert.match(acc.sessionId, /^[0-9a-f]{8}$/);
  assert.deepEqual(acc.toolCalls, ['read', 'read']);
  assert.deepEqual(events.filter((e) => e.t === 'tool').map((e) => e.input.path), ['HELLO.txt', 'missing.txt']);
  const results = events.filter((e) => e.t === 'tool_result');
  assert.deepEqual(results.map((e) => e.name), acc.toolCalls);
  assert.match(results[0].output, /hello/);
  assert.equal(results[0].error, null);
  assert.match(results[1].error, /No such file/);
  assert.deepEqual([acc.inputTokens, acc.outputTokens, acc.costKnown, acc.errors], [300, 30, false, []]);
  const errors = replay('error').filter((e) => e.t === 'error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /401/);
  assert.deepEqual(harn.parse({ type: 'turn_end', data: { usage: { input: 5, cache_read: 3, cache_write: 7, output: 1, cost: 0.02 } } }), [{ t: 'usage', input: 8, output: 1, cost: 0.02 }]);
  assert.equal(harn.parse({ type: 'result', data: { is_error: true, text: 'failed' } })[0].t, 'error');
});

test('harn restores only the selected transcript and resumes in the current checkout', async (t) => {
  const { prepared } = setup(t, 'openai');
  const dir = tmpDir('harn-saved');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = 'c0ffee01';
  const project = path.join(prepared.sessionDir, 'old-workspace');
  fs.mkdirSync(project, { recursive: true });
  const line = JSON.stringify({ type: 'session', id: sessionId, version: 1, cwd: '/old', model: 'openai/m' });
  const messages = '\n{"type":"message","message":{"role":"user","content":[]}}\n';
  fs.writeFileSync(path.join(project, `date_${sessionId}.jsonl`), line + messages);
  fs.writeFileSync(path.join(project, 'date_c0ffee02.jsonl'), 'another session');
  assert.equal(await harn.exportSession({ prepared, sessionId, dir }), true);
  assert.deepEqual(fs.readdirSync(dir), ['harn-session.jsonl']);
  const next = setup(t, 'openai').prepared;
  const opts = { prepared: next, cwd: '/new', dir };
  assert.equal(await harn.importSession(opts), null);
  for (const bad of ['c0ffee02', '../c0ffee01']) {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: bad }));
    assert.equal(await harn.importSession(opts), null);
  }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId }));
  assert.equal(await harn.importSession(opts), sessionId);
  const restored = fs.readFileSync(path.join(next.sessionDir, 'restored', `restored_${sessionId}.jsonl`), 'utf8');
  assert.equal(restored, line.replace('/old', '/new') + messages);
});

test('harn binary install verifies release and pinned hashes, including cache hits', async (t) => {
  const { meta } = resolveHarness('harn');
  assert.deepEqual(Object.keys(meta.sha256).sort(), [...HARN_ASSETS].sort());
  for (const sha of Object.values(meta.sha256)) assert.match(sha, /^[a-f0-9]{64}$/);
  const toolsDir = tmpDir('harn-install');
  t.after(() => fs.rmSync(toolsDir, { recursive: true, force: true }));
  const bytes = Buffer.from('fake harn binary');
  const sha = createHash('sha256').update(bytes).digest('hex');
  let manifest = HARN_ASSETS.map((asset) => `${sha}  ${asset}\n`).join('');
  let binary = bytes;
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    urls.push(url);
    assert.equal(opts?.headers?.Authorization, undefined);
    return new Response(url.endsWith('/checksums.txt') ? manifest : binary);
  });
  const logs = [];
  const opts = { version: meta.version, toolsDir, meta: { ...meta, sha256: Object.fromEntries(HARN_ASSETS.map((a) => [a, sha])) }, log: (msg) => logs.push(msg) };
  const bin = await binaryInstall(opts);
  assert.deepEqual(fs.readFileSync(bin), bytes);
  assert.equal(fs.statSync(bin).mode & 0o777, 0o755);
  assert.ok(urls.every((url) => url.startsWith(`https://github.com/maxgfr/harn/releases/download/v${meta.version}/`)));
  assert.equal(await binaryInstall(opts), bin);
  assert.equal(urls.length, 3); // cache hit still verified against the upstream manifest
  fs.writeFileSync(bin, 'broken cache');
  await assert.rejects(binaryInstall(opts), /SHA-256 mismatch/);
  fs.unlinkSync(bin);
  binary = Buffer.from('corrupt download');
  await assert.rejects(binaryInstall(opts), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(bin), false);
  binary = bytes;
  await assert.rejects(binaryInstall({ ...opts, meta }), /Pinned SHA-256 mismatch/);
  await assert.rejects(binaryInstall({ ...opts, meta: { version: meta.version, sha256: {} } }), /Pinned SHA-256 mismatch/);
  const unpinned = { ...opts, meta, version: '99.0.0' };
  await binaryInstall(unpinned);
  assert.match(logs.at(-2), /[Uu]npinned.*checksums.txt only/);
  manifest = manifest.replaceAll(sha, '0'.repeat(64));
  await assert.rejects(binaryInstall(unpinned), /SHA-256 mismatch/);
  manifest = `${sha}  harn-linux-x64\n`;
  await assert.rejects(harnChecksums('99.0.0'), /Expected one SHA-256/); // incomplete bump
  manifest += manifest;
  await assert.rejects(harnChecksums('99.0.0', ['harn-linux-x64']), /Expected one SHA-256/);
});

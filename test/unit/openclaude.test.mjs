import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAdapter, permissionProfile, createAccumulator } from '../../src/harness/index.mjs';
import { buildSettings, mcpConfig, providerEnv, checkNode } from '../../src/harness/openclaude.mjs';
import { resolveEndpoint } from '../../src/harness/providers.mjs';
import { buildPrompt, skillInvocation } from '../../src/prompt.mjs';
import { missingEvidence, shellCalls } from '../e2e/check-allow-bash.mjs';

const a = getAdapter('openclaude');
const servers = { harness: { command: 'node', args: ['s.mjs'], env: { A: '1' } }, docs: { url: 'https://docs.example/mcp' } };
const settings = (...perms) => buildSettings({ perms: permissionProfile(...perms), mcpServers: servers }).permissions;

function prepare({ level = 'read-only', model = { provider: 'mock', id: 'm1' }, endpoint = resolveEndpoint({ provider: 'mock', baseUrl: 'http://x/v1', apiKeyEnv: 'K' }), files = {}, harnessConfig = null } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-openclaude-')));
  const home = path.join(tmp, 'home');
  const workDir = path.join(tmp, 'work dir');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(workDir, '.git'), { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(workDir, f), text);
  return { home, workDir, prepared: a.prepare({ home, stateDir: tmp, workDir, model, endpoint, perms: permissionProfile(level), mcpServers: servers, harnessConfig }) };
}

test('openclaude permissions: what a level does not grant is denied, not only left to approve', () => {
  const ro = settings('read-only', ['npm test*']);
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'Bash', 'Monitor', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'EnterWorktree']) assert.ok(ro.deny.includes(t), t);
  assert.ok(!ro.allow.some((r) => r.startsWith('Bash')));
  assert.ok(ro.allow.includes('mcp__harness') && ro.allow.includes('mcp__docs'));

  const edit = settings('edit');
  assert.ok(!edit.deny.includes('Edit') && edit.deny.includes('Bash') && edit.deny.includes('WebFetch'));
  const list = settings('edit', ['npm test*', 'node -p (1)']);
  assert.ok(!list.deny.includes('Bash') && list.deny.includes('Monitor')); // Monitor runs commands no pattern checks
  assert.deepEqual(list.allow.filter((r) => r.startsWith('Bash')), ['Bash(npm test*)', 'Bash(node -p \\(1\\))']);

  const full = settings('full');
  for (const t of ['Bash', 'Monitor', 'Edit', 'WebFetch']) assert.ok(!full.deny.includes(t), t);
  assert.ok(full.deny.includes('AskUserQuestion')); // nobody is there to answer
});

test('openclaude: each level has its mode, and the repository settings are never read', () => {
  for (const [level, mode] of [['read-only', 'dontAsk'], ['edit', 'acceptEdits'], ['full', 'bypassPermissions']]) {
    const { prepared } = prepare({ level });
    const { args, stdin } = a.command({ prepared, prompt: 'hi', extraArgs: ['--effort', 'high'], sessionId: null, budgetUsd: 0 });
    const value = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(value('--permission-mode'), mode);
    assert.equal(value('--setting-sources'), 'user');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.includes('--verbose')); // stream-json is refused without it
    assert.equal(stdin, 'hi'); // on stdin: list options would swallow a positional prompt
    assert.ok(!args.includes('hi') && !args.includes('--resume') && !args.includes('--max-budget-usd'));
    assert.deepEqual(args.slice(-2), ['--effort', 'high']);
  }
  const { args } = a.command({ prepared: prepare().prepared, prompt: 'hi', extraArgs: [], sessionId: 'abc', budgetUsd: 0.25 });
  assert.equal(args[args.indexOf('--resume') + 1], 'abc');
  assert.equal(args[args.indexOf('--max-budget-usd') + 1], '0.25');
});

test('openclaude providers: native Anthropic, OpenAI-compatible, keys by reference only', () => {
  const env = (provider, over = {}) => providerEnv({ model: { provider, id: 'm' }, endpoint: resolveEndpoint({ provider, ...over }) });
  assert.deepEqual(env('anthropic'), { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: '$env:ANTHROPIC_API_KEY', ANTHROPIC_MODEL: 'm' });
  assert.equal(env('anthropic', { baseUrl: 'https://proxy/anthropic', apiKeyEnv: 'P' }).ANTHROPIC_API_KEY, '$env:P');
  assert.deepEqual(env('openrouter'), { OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: 'https://openrouter.ai/api/v1', OPENAI_API_KEY: '$env:OPENROUTER_API_KEY', OPENAI_MODEL: 'm' });
  assert.equal(env('ollama').OPENAI_API_KEY, 'none'); // never the OPENAI_API_KEY of the job

  process.env.HA_TEST_KEY = 'sk-very-secret';
  try {
    const { prepared } = prepare({ endpoint: resolveEndpoint({ provider: 'mock', baseUrl: 'http://x/v1', apiKeyEnv: 'HA_TEST_KEY' }) });
    assert.equal(prepared.env.OPENAI_API_KEY, '$env:HA_TEST_KEY');
    assert.doesNotMatch(JSON.stringify(prepared), /sk-very-secret/);
    assert.equal(prepared.env.OPENCLAUDE_PROVIDER_MANAGED_BY_HOST, '1');
    assert.equal(prepared.env.OPENCLAUDE_TRUST_WORKSPACE, undefined);
  } finally { delete process.env.HA_TEST_KEY; }
});

test('openclaude: MCP servers, harness_config and the instructions of the repository', () => {
  assert.deepEqual(mcpConfig(servers), { mcpServers: { harness: { type: 'stdio', command: 'node', args: ['s.mjs'], env: { A: '1' } }, docs: { type: 'http', url: 'https://docs.example/mcp', headers: {} } } });
  const { home, workDir, prepared } = prepare({ files: { 'AGENTS.md': 'Use tabs.' }, harnessConfig: { env: { X: '1' } } });
  const written = JSON.parse(prepared.files['openclaude-settings.json']);
  assert.deepEqual(written.env, { X: '1' });
  assert.ok(written.permissions.deny.includes('Bash'));
  // imported, with the space of the path escaped
  assert.ok(fs.readFileSync(path.join(home, '.openclaude', 'CLAUDE.md'), 'utf8').includes(`@${path.join(workDir, 'AGENTS.md').replace('work dir', 'work\\ dir')}\n`));
  assert.ok(!fs.existsSync(path.join(prepare().home, '.openclaude', 'CLAUDE.md')));
});

test('openclaude events: a stop on the budget keeps the tokens and the cost', () => {
  const events = a.parse({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.5, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: { big: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 5, cacheCreationInputTokens: 2 }, small: { inputTokens: 1, outputTokens: 1 } }, errors: ['Reached maximum budget ($0.4)'] });
  assert.deepEqual(events, [{ t: 'usage', input: 108, output: 11, cost: 0.5 }, { t: 'error', message: 'Reached maximum budget ($0.4)' }]);
  // (without the detail per model)
  assert.deepEqual(a.parse({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 2 } }), [{ t: 'usage', input: 7, output: 2, cost: undefined }]);
});

test('openclaude events: sub-agents count as tool calls, their text is not the answer', () => {
  const acc = createAccumulator();
  const state = {};
  const assistant = (content, parent = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content } });
  const lines = [
    assistant([{ type: 'tool_use', id: 'c1', name: 'Agent', input: {} }]),
    assistant([{ type: 'tool_use', id: 'c2', name: 'Read', input: {} }], 'c1'),
    { type: 'user', parent_tool_use_id: 'c1', message: { content: [{ type: 'tool_result', tool_use_id: 'c2', is_error: true, content: 'no such file' }] } },
    { type: 'user', message: { content: 'plain text' } },
    assistant([{ type: 'text', text: 'The answer.' }]),
    assistant([{ type: 'text', text: 'said by the sub-agent' }], 'c1'),
    { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 6, error_status: 429, error: 'rate_limit' },
    { type: 'something_new' },
  ];
  const events = lines.flatMap((l) => a.parse(l, state));
  for (const ev of events) acc.push(ev);
  assert.equal(acc.finalText, 'The answer.');
  assert.deepEqual(acc.toolCalls, ['Agent', 'Read']);
  assert.deepEqual(events.find((e) => e.t === 'tool_result'), { t: 'tool_result', name: 'Read', output: 'no such file', error: 'no such file' });
  assert.deepEqual(events.find((e) => e.t === 'warning'), { t: 'warning', message: 'model call failed (429 rate_limit), retry 1/6' });
});

test('openclaude: the session travels with the conversation', async () => {
  const from = prepare().prepared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-openclaude-session-'));
  assert.equal(await a.exportSession({ dir, prepared: from }), false); // nothing ran
  fs.mkdirSync(path.join(from.projectsDir, '-w'), { recursive: true });
  fs.writeFileSync(path.join(from.projectsDir, '-w', 'id1.jsonl'), '{}\n');
  assert.equal(await a.exportSession({ dir, prepared: from }), true);
  const to = prepare().prepared;
  assert.equal(await a.importSession({ dir, prepared: to }), null); // no meta.json: not a saved conversation
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: 'id1' }));
  assert.equal(await a.importSession({ dir, prepared: to }), 'id1');
  assert.ok(fs.existsSync(path.join(to.projectsDir, '-w', 'id1.jsonl')));
});

test('openclaude says which Node.js it needs', () => {
  for (const v of ['22.19.0', '24.16.0', '24.22.0']) assert.throws(() => checkNode(v), /needs Node\.js 24\.22\.1 or newer.*setup_node/, v);
  for (const v of ['24.22.1', '24.23.0', '26.0.0']) checkNode(v);
});

test('openclaude: names of the MCP tools and of the Skill tool in the prompt', () => {
  const prompt = buildPrompt({ harness: 'openclaude', mode: 'automation', ctx: { repoFull: 'a/b', eventName: 'push', actor: 'x' }, perms: permissionProfile('read-only'), request: 'r' });
  assert.match(prompt, /`mcp__harness__report_finding`/);
  assert.match(skillInvocation('openclaude', { name: 'lint' }), /`Skill` tool \(skill `lint`\)/);
});

test('the allow_bash evidence is found whatever the case of the shell tool', () => {
  const log = [
    { t: 'tool', name: 'Bash', input: { command: 'echo allowed > A.txt' } }, { t: 'tool_result', name: 'Bash', output: '', error: null },
    { t: 'tool', name: 'Bash', input: { command: 'hostname > DENIED.txt' } }, { t: 'tool_result', name: 'Bash', output: 'This command requires approval', error: 'This command requires approval' },
  ].map((e) => JSON.stringify(e)).join('\n');
  assert.deepEqual(missingEvidence(shellCalls(log), 'my-host'), []);
});

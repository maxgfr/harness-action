// The configuration a repository carries for a harness (opencode.json, .codex/config.toml) can allow
// a shell, load plugins and start MCP servers. Below `tools: full` it must not count: a pull
// request could otherwise give the agent what `tools` refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAdapter, permissionProfile } from '../../src/harness/index.mjs';
import { resolveEndpoint } from '../../src/harness/providers.mjs';
import { repositoryInstructions } from '../../src/harness/instructions.mjs';

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function checkout() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-repo-config-')));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return { tmp, repo };
}

function prepare(id, level, { tmp, repo }, workDir = repo) {
  const stateDir = fs.mkdtempSync(path.join(tmp, 'state-'));
  const home = path.join(stateDir, 'home');
  fs.mkdirSync(home);
  const prepared = getAdapter(id).prepare({ home, stateDir, workDir, model: { provider: 'mock', id: 'm1' }, endpoint: resolveEndpoint({ provider: 'mock', baseUrl: 'http://x/v1', apiKeyEnv: 'K' }), perms: permissionProfile(level), mcpServers: {}, harnessConfig: null, warn() {} });
  return { prepared, home };
}

test('opencode: the project configuration is ignored below full, and AGENTS.md still reaches the agent', () => {
  const c = checkout();
  write(path.join(c.repo, 'AGENTS.md'), 'Use tabs.');
  for (const level of ['read-only', 'edit']) {
    const { prepared, home } = prepare('opencode', level, c);
    assert.equal(prepared.env.OPENCODE_CONFIG_PROJECT_DISABLE, '1', level);
    assert.match(fs.readFileSync(path.join(home, '.config', 'opencode', 'AGENTS.md'), 'utf8'), /Use tabs\./);
  }
  const { prepared, home } = prepare('opencode', 'full', c);
  assert.equal(prepared.env.OPENCODE_CONFIG_PROJECT_DISABLE, undefined);
  assert.ok(!fs.existsSync(path.join(home, '.config', 'opencode', 'AGENTS.md'))); // (it reads the repository's itself)
});

test('codex: the repository is a trusted project only with full', () => {
  const c = checkout();
  for (const level of ['read-only', 'edit']) assert.doesNotMatch(prepare('codex', level, c).prepared.files['codex-config.toml'], /trust_level/, level);
  assert.match(prepare('codex', 'full', c).prepared.files['codex-config.toml'], /trust_level = "trusted"/);
});

test('repository instructions: from the root down to the working directory, AGENTS.md before CLAUDE.md', () => {
  const { repo } = checkout();
  const sub = path.join(repo, 'packages', 'api');
  write(path.join(repo, 'AGENTS.md'), 'root');
  write(path.join(repo, 'CLAUDE.md'), 'not this one');
  write(path.join(sub, 'CLAUDE.md'), 'api');
  assert.deepEqual(repositoryInstructions(sub), [path.join(repo, 'AGENTS.md'), path.join(sub, 'CLAUDE.md')]);
  assert.deepEqual(repositoryInstructions(repo), [path.join(repo, 'AGENTS.md')]);
});

test('repository instructions: a link is followed inside the checkout only, and never into .git', () => {
  const { tmp, repo } = checkout();
  // Prepare reads these files, and it holds the token: the link must not choose what it reads
  write(path.join(tmp, 'secret'), 'token');
  write(path.join(repo, '.git', 'config'), 'token');
  const link = path.join(repo, 'AGENTS.md');
  for (const target of [path.join(tmp, 'secret'), '.git/config', 'missing.md', '.']) {
    fs.symlinkSync(target, link);
    assert.deepEqual(repositoryInstructions(repo), [], target);
    fs.rmSync(link);
  }
  write(path.join(repo, 'CLAUDE.md'), 'shared');
  fs.symlinkSync('CLAUDE.md', link);
  assert.deepEqual(repositoryInstructions(repo), [path.join(repo, 'CLAUDE.md')]);
});

test('repository instructions: outside a git checkout, the working directory only', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-no-git-')));
  write(path.join(tmp, 'AGENTS.md'), 'parent');
  write(path.join(tmp, 'work', 'AGENTS.md'), 'work');
  assert.deepEqual(repositoryInstructions(path.join(tmp, 'work')), [path.join(tmp, 'work', 'AGENTS.md')]);
});

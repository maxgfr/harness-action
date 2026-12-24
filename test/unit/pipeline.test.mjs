// The four steps of action.yml (resolve → prepare → run → publish) as separate processes, in a
// real git repository, with a mock GitHub API and a stand-in for the harness binary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGitHubMock } from '../mock-github/server.mjs';
import { VERSIONS } from '../../src/harness/index.mjs';
import { g, commitAll, tmpDir } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));

/** `pi`, reduced to: write its arguments down, run $AGENT_DOES, print $AGENT_SAYS, exit with $AGENT_EXIT. */
const FAKE_PI = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.AGENT_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.AGENT_DOES) require('node:child_process').execFileSync('sh', ['-c', process.env.AGENT_DOES], { stdio: 'ignore' });
if (process.env.AGENT_SAYS) console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: process.env.AGENT_SAYS }] } }));
process.exit(Number(process.env.AGENT_EXIT || 0));
`;

/** docs/ and src/, with an executable script. */
function makeWorkspace() {
  const tmp = tmpDir('pipeline');
  const repo = path.join(tmp, 'workspace');
  for (const d of ['docs', 'src']) fs.mkdirSync(path.join(repo, d), { recursive: true });
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), 'guide\n');
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(repo, 'src', `m${i}.js`), `export default ${i};\n`);
  fs.writeFileSync(path.join(repo, 'src', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  return { tmp, repo, sha: commitAll(repo, 'init') };
}

async function runAction({ tmp, repo, sha }, { inputs = {}, comment = '', does = '', says = 'DONE', exit = 0, env: extraEnv = {} } = {}) {
  const issue = { number: 7, title: 'Slow build', body: 'It is slow', html_url: 'https://github.com/acme/demo/issues/7', user: { login: 'alice' }, state: 'open' };
  const gh = createGitHubMock({ issue });
  await new Promise((r) => gh.server.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${gh.server.address().port}`;
  const sender = { login: 'alice', id: 1, type: 'User' };
  const repository = { default_branch: 'main' };
  fs.writeFileSync(path.join(tmp, 'event.json'), JSON.stringify(comment ? { action: 'created', issue, comment: { id: 5, body: comment, user: { login: 'alice' } }, sender, repository } : { sender, repository }));
  const toolsDir = path.join(tmp, 'tools');
  const bin = path.join(toolsDir, `${VERSIONS.pi.bin}-${VERSIONS.pi.version}`, 'node_modules', '.bin', VERSIONS.pi.bin);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, FAKE_PI, { mode: 0o755 });
  const outputFile = path.join(tmp, 'output.txt');
  const argsFile = path.join(tmp, 'args.jsonl');
  fs.rmSync(argsFile, { force: true });
  const given = JSON.stringify({ harness: 'pi', model: 'mock/m', base_url: 'http://127.0.0.1:9/v1', api_key_env: 'MOCK_API_KEY', github_token: 'mock-token', sandbox: 'off', ...inputs });
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.GIT_CONFIG_GLOBAL ? { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL } : {}),
    GITHUB_EVENT_NAME: comment ? 'issue_comment' : 'workflow_dispatch', GITHUB_EVENT_PATH: path.join(tmp, 'event.json'), GITHUB_REPOSITORY: 'acme/demo',
    GITHUB_API_URL: api, GITHUB_GRAPHQL_URL: `${api}/graphql`, GITHUB_SERVER_URL: 'https://github.com', GITHUB_WORKSPACE: repo, GITHUB_RUN_ID: '42', GITHUB_ACTOR: 'alice', GITHUB_SHA: sha,
    RUNNER_TEMP: tmp, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: path.join(tmp, 'summary.md'), HARNESS_TOOLS_DIR: toolsDir,
    MOCK_API_KEY: 'mock', AGENT_ARGS: argsFile, AGENT_DOES: does, AGENT_SAYS: says, AGENT_EXIT: String(exit), ...extraEnv,
  };
  const step = (name, extra) => new Promise((resolve) => {
    fs.writeFileSync(outputFile, '');
    const child = spawn(process.execPath, [CLI, name], { env: { ...env, ...extra }, cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (c) => (log += c));
    child.on('close', (code) => {
      const outputs = {};
      for (const m of fs.readFileSync(outputFile, 'utf8').matchAll(/^([\w-]+)<<(ghadelim_[\w-]+)\n([\s\S]*?)\n\2$/gm)) outputs[m[1]] = m[3];
      resolve({ code, log, outputs });
    });
  });
  try {
    const { outputs: { state_dir: stateDir } } = await step('resolve', { HARNESS_INPUTS: given });
    const prepared = await step('prepare', { HARNESS_INPUTS: given, HARNESS_STATE_DIR: stateDir });
    assert.equal(prepared.outputs.run, 'true', prepared.log);
    const ran = await step('run', { HARNESS_STATE_DIR: stateDir });
    const published = await step('publish', { HARNESS_INPUTS: given, HARNESS_STATE_DIR: stateDir });
    const patchFile = path.join(stateDir, 'report', 'changes.patch');
    return {
      stateDir,
      code: published.code,
      conclusion: published.outputs.conclusion,
      log: [prepared.log, ran.log, published.log].join('\n'),
      run: JSON.parse(fs.readFileSync(path.join(stateDir, 'run.json'), 'utf8')),
      patch: fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : null,
      commits: gh.calls.filter((c) => c.path === '/graphql').map((c) => c.body.variables.input.fileChanges),
      branches: gh.calls.filter((c) => c.path.endsWith('/git/refs')).length,
      pulls: gh.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/pulls')).length,
      args: fs.readFileSync(argsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    };
  } finally {
    gh.server.close();
  }
}

const EDIT = { prompt: 'improve the guide', tools: 'edit', open_pr: 'true' };
const paths = (changes) => changes.map((c) => c.path).sort();

test('sparse checkout: the files it leaves out are not deletions of the agent', async () => {
  const w = makeWorkspace();
  g(w.repo, 'sparse-checkout', 'set', 'docs');
  assert.ok(!fs.existsSync(path.join(w.repo, 'src', 'm0.js')));
  const idle = await runAction(w, { inputs: EDIT });
  assert.equal(idle.conclusion, 'success', idle.log);
  assert.deepEqual([idle.commits, idle.branches, idle.pulls, idle.patch], [[], 0, 0, null]);

  const busy = await runAction(w, { inputs: EDIT, does: 'echo more >> docs/guide.md; rm README.md; mkdir -p src; echo new > src/new.js; echo "export default 9;" > src/m1.js' });
  assert.equal(busy.commits.length, 1, busy.log);
  assert.deepEqual(paths(busy.commits[0].additions), ['docs/guide.md', 'src/m1.js', 'src/new.js']);
  assert.deepEqual(paths(busy.commits[0].deletions), ['README.md']);
  assert.doesNotMatch(busy.patch, /m0\.js|m2\.js|run\.sh/);
});

test('what was already in the working tree before the run is not published', async () => {
  const w = makeWorkspace();
  fs.writeFileSync(path.join(w.repo, 'draft.txt'), 'private notes\n'); // untracked
  fs.writeFileSync(path.join(w.repo, 'README.md'), '# demo, edited before\n');
  fs.rmSync(path.join(w.repo, 'src', 'm0.js'));
  const question = await runAction(w, { inputs: { prompt: 'review the code' } }); // read-only
  assert.equal(question.conclusion, 'success', question.log);
  assert.equal(question.patch, null);

  const edit = await runAction(w, { inputs: EDIT, does: 'echo more >> docs/guide.md' });
  assert.deepEqual(edit.commits, [{ additions: [{ path: 'docs/guide.md', contents: Buffer.from('guide\nmore\n').toString('base64') }], deletions: [] }]);
  assert.doesNotMatch(edit.patch, /private notes|edited before|m0\.js/);
  assert.equal(fs.readFileSync(path.join(w.repo, 'draft.txt'), 'utf8'), 'private notes\n'); // still there

  // … unless the agent changed those very files
  const touched = await runAction(w, { inputs: EDIT, does: 'echo more >> draft.txt; rm README.md' });
  assert.deepEqual(paths(touched.commits[0].additions), ['draft.txt']); // (docs/guide.md is what the previous run left)
  assert.deepEqual(paths(touched.commits[0].deletions), ['README.md']);
});

test('a failed run publishes nothing, unless commit_on_agent_error asks for it', async () => {
  const failing = { does: 'echo half done >> docs/guide.md', says: '', exit: 3 };
  const w = makeWorkspace();
  const failed = await runAction(w, { ...failing, inputs: { ...EDIT, on_agent_error: 'fail' } });
  assert.equal(failed.code, 1);
  assert.equal(failed.conclusion, 'failure');
  assert.deepEqual([failed.branches, failed.commits, failed.pulls], [0, [], 0]);
  assert.match(failed.patch, /half done/); // not lost
  assert.match(failed.log, /1 changed file\(s\) not committed, because the run failed/);

  const second = makeWorkspace();
  const asked = await runAction(second, { ...failing, inputs: { ...EDIT, commit_on_agent_error: 'true' } });
  assert.equal(asked.conclusion, 'failure');
  assert.deepEqual([asked.branches, asked.commits.length, asked.pulls], [1, 1, 1]);
});

test('a loop whose check never passes, or an invalid structured output, is a failed run too', async () => {
  const does = 'echo half done >> docs/guide.md';
  const loop = await runAction(makeWorkspace(), { does, inputs: { ...EDIT, loop_until: 'false', max_iterations: '2' } });
  assert.deepEqual([loop.args.length, loop.branches, loop.commits], [2, 0, []], loop.log);
  assert.match(loop.patch, /half done/);
  const schema = await runAction(makeWorkspace(), { does, inputs: { ...EDIT, json_schema: '{"type":"object"}' } });
  assert.deepEqual([schema.branches, schema.commits], [0, []], schema.log);
});

test('loop_until is checked after the only turn of max_iterations: 1', async () => {
  const passes = await runAction(makeWorkspace(), { inputs: { ...EDIT, loop_until: 'true', max_iterations: '1' } });
  assert.equal(passes.run.loopResult, 'passed', passes.log);
  assert.deepEqual(passes.run.iterations[0].check, { code: 0 });
  assert.equal(passes.conclusion, 'success');
  const fails = await runAction(makeWorkspace(), { inputs: { ...EDIT, loop_until: 'exit 4', max_iterations: '1' } });
  assert.deepEqual([fails.run.loopResult, fails.run.iterations[0].check, fails.args.length, fails.conclusion], ['exhausted', { code: 4 }, 1, 'failure']);
});

test('loop_until stops with the time of the run', async () => {
  const slow = await runAction(makeWorkspace(), { inputs: { ...EDIT, loop_until: 'sleep 20', timeout_minutes: '0.05' } });
  assert.deepEqual([slow.run.status, slow.run.loopResult, slow.args.length, slow.conclusion], ['timeout', 'stopped', 1, 'failure'], slow.log);
  assert.ok(slow.run.durationMs < 15_000, `${slow.run.durationMs} ms`);
  assert.match(slow.run.killedReason, /timeout_minutes/);
});

test('a question gets no shell, whatever allow_bash says', async () => {
  const w = makeWorkspace();
  const tools = (r) => r.args[0][r.args[0].indexOf('--tools') + 1].split(',');
  const question = await runAction(w, { comment: '@harness why is the build slow?', inputs: { allow_bash: 'npm test*' } });
  assert.deepEqual(tools(question), ['read', 'grep', 'find', 'ls', 'mcp__*'], question.log);
  assert.doesNotMatch(fs.readFileSync(path.join(question.stateDir, 'prompt.md'), 'utf8'), /npm test/);
  const change = await runAction(w, { comment: '@harness fix the build', inputs: { allow_bash: 'npm test*' } });
  assert.ok(tools(change).includes('bash'));
});

test('a file that was ignored before the run is not published because the agent changed .gitignore', async () => {
  const w = makeWorkspace();
  fs.writeFileSync(path.join(w.repo, '.gitignore'), '.env\nbuild/\n');
  w.sha = commitAll(w.repo, 'ignore');
  fs.writeFileSync(path.join(w.repo, '.env'), 'SECRET=1\n');
  fs.mkdirSync(path.join(w.repo, 'build', 'sub'), { recursive: true });
  for (const f of ['old.js', 'sub/deep.js', 'edited.js']) fs.writeFileSync(path.join(w.repo, 'build', f), 'built before\n');
  const r = await runAction(w, { inputs: EDIT, does: 'echo "*.log" > .gitignore; echo new > build/new.js; echo more >> build/edited.js' });
  assert.deepEqual(paths(r.commits[0].additions), ['.gitignore', 'build/edited.js', 'build/new.js'], r.log);
  assert.doesNotMatch(r.patch, /SECRET|old\.js|deep\.js/);
});

test('a question in an issue conversation is answered on the branch of the conversation', async () => {
  const w = makeWorkspace();
  const origin = path.join(w.tmp, 'origin.git');
  g(w.tmp, 'clone', '-q', '--bare', w.repo, origin);
  g(w.repo, 'remote', 'add', 'origin', origin);
  // an earlier turn committed there
  g(w.repo, 'checkout', '-q', '-b', 'harness/issue-7-1');
  fs.writeFileSync(path.join(w.repo, 'docs', 'guide.md'), 'faster guide\n');
  commitAll(w.repo, 'earlier turn');
  g(w.repo, 'push', '-q', 'origin', 'harness/issue-7-1');
  g(w.repo, 'checkout', '-q', 'main');
  const session = path.join(w.tmp, 'harness-action-session');
  const ask = async (branch) => {
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(path.join(session, 'meta.json'), JSON.stringify({ harness: 'pi', branch }));
    const seen = path.join(w.tmp, 'seen.md');
    const r = await runAction(w, { comment: '@harness why is the guide faster?', does: `cat docs/guide.md > ${seen}`, env: { HARNESS_SESSION_KEEP: '1' } });
    assert.deepEqual([r.conclusion, r.commits, r.branches], ['success', [], 0], r.log);
    return fs.readFileSync(seen, 'utf8');
  };
  assert.equal(await ask('harness/issue-7-1'), 'faster guide\n');
  // the branch is gone (merged): the checkout as it is
  g(w.repo, 'checkout', '-q', 'main');
  assert.equal(await ask('harness/issue-7-0'), 'guide\n');
});

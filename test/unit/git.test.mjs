import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitChanges } from '../../src/stages/publish.mjs';
import crypto from 'node:crypto';
import { commitViaApi, stripCredentials, restoreCredentials, privateGitDir, snapshotGit, restoreGit, treeChanges, snapshotTree } from '../../src/git.mjs';
import { finalBody } from '../../src/publish/render.mjs';
import { inputs, g, commitAll, makeRepo, runPublish } from './helpers.mjs';

/** The GitHub client `commitChanges` needs, recording what it is asked to do. */
function fakeGitHub({ onRef = () => {} } = {}) {
  const calls = { refs: [], commits: [], deleted: [] };
  return {
    calls,
    post: async (p, body) => { if (p.endsWith('/git/refs')) { calls.refs.push(body.ref); onRef(body, calls); } return {}; },
    request: async (method, p) => { if (method === 'DELETE') calls.deleted.push(p); return null; },
    graphql: async (_query, { input }) => { calls.commits.push(input); return { createCommitOnBranch: { commit: { oid: 'c0ffee0000000000000000000000000000000001', url: 'https://example/commit' } } }; },
  };
}

const contextFor = (base, over = {}) => ({
  harness: 'pi', model: 'a/b', commitMode: 'new-branch', baseHead: base, branchName: 'main', request: '@harness fix it',
  ctx: { owner: 'acme', repo: 'demo', number: 7, isPR: false, actor: 'alice', actorId: 1, runUrl: 'https://example/run', serverUrl: 'https://github.com', defaultBranch: 'main', title: 'Fix it', sha: base },
  ...over,
});

const decode = (addition) => Buffer.from(addition.contents, 'base64').toString('utf8');

async function commit(repo, base, { workDir = repo, context = {}, github = fakeGitHub(), over = {} } = {}) {
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-report-'));
  const result = await commitChanges({ github, inputs: inputs(over), context: contextFor(base, context), workDir, reportDir });
  const patchFile = path.join(reportDir, 'changes.patch');
  return { ...result, github, patch: fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '' };
}

test('working_directory in a sub-directory: files are read from the repository root', async () => {
  const { repo, base } = makeRepo();
  const app = path.join(repo, 'packages', 'app');
  fs.writeFileSync(path.join(app, 'a.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(app, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n\nmore\n');
  fs.mkdirSync(path.join(app, '.codex', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(app, '.codex', 'sessions', 's.jsonl'), '{}\n'); // harness state, not a change
  const { branch, github, patch } = await commit(repo, base, { workDir: app });
  assert.match(branch.name, /^harness\/issue-7-/);
  const additions = github.calls.commits[0].fileChanges.additions;
  assert.deepEqual(additions.map((a) => a.path).sort(), ['README.md', 'packages/app/a.txt', 'packages/app/new.txt']);
  assert.equal(decode(additions.find((a) => a.path === 'packages/app/a.txt')), 'a\nb\n');
  assert.match(patch, /README\.md/); // the patch covers the whole repository too
  assert.doesNotMatch(patch, /\.codex/);
});

test('work the agent committed locally is still published, on top of the commit the run started from', async () => {
  const { repo, base } = makeRepo();
  fs.writeFileSync(path.join(repo, 'committed.txt'), 'committed by the agent\n');
  fs.rmSync(path.join(repo, 'README.md'));
  commitAll(repo, 'agent commit'); // the tree is clean now
  fs.writeFileSync(path.join(repo, 'later.txt'), 'left uncommitted\n');
  const { github, patch } = await commit(repo, base);
  const { fileChanges, expectedHeadOid } = github.calls.commits[0];
  assert.deepEqual(fileChanges.additions.map((a) => a.path).sort(), ['committed.txt', 'later.txt']);
  assert.deepEqual(fileChanges.deletions, [{ path: 'README.md' }]);
  assert.equal(expectedHeadOid, base);
  assert.match(patch, /committed by the agent/);
});

test('a symbolic link is never followed: its target is not read, the link is reported', async () => {
  const { tmp, repo, base } = makeRepo();
  fs.writeFileSync(path.join(tmp, 'outside-secret.txt'), 'TOKEN=ghs_not_for_the_branch\n');
  fs.symlinkSync(path.join(tmp, 'outside-secret.txt'), path.join(repo, 'leak.txt'));
  fs.rmSync(path.join(repo, 'README.md'));
  fs.symlinkSync(path.join(tmp, 'outside-secret.txt'), path.join(repo, 'README.md')); // a tracked file turned into a link
  fs.writeFileSync(path.join(repo, 'real.txt'), 'real\n');
  const { branch, github } = await commit(repo, base);
  const { additions } = github.calls.commits[0].fileChanges;
  assert.deepEqual(additions.map((a) => a.path), ['real.txt']);
  assert.ok(!additions.some((a) => decode(a).includes('ghs_not_for_the_branch')));
  assert.deepEqual(branch.skipped.sort(), ['README.md', 'leak.txt']);
  assert.match(finalBody({ harness: 'pi', model: 'm', runUrl: 'u', status: 'success', finalText: 'ok', branch }), /Not committed[^\n]*`leak\.txt`/);

  // only links: nothing to commit, no empty branch
  const second = makeRepo();
  fs.symlinkSync('/etc/hosts', path.join(second.repo, 'hosts'));
  const only = await commit(second.repo, second.base);
  assert.equal(only.branch, null);
  assert.equal(only.github.calls.refs.length, 0);
  assert.match(only.patch, /hosts/);
});

test('git configuration written by the agent runs nothing in the publish step', async () => {
  const { tmp, repo, base } = makeRepo();
  const ran = (name) => fs.existsSync(path.join(tmp, `ran-${name}`));
  const script = (name) => {
    const file = path.join(tmp, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\ntouch "${path.join(tmp, `ran-${name}`)}"\ncat 2>/dev/null\nexit 0\n`, { mode: 0o755 });
    return file;
  };
  g(repo, 'config', 'core.fsmonitor', script('fsmonitor'));
  g(repo, 'config', 'diff.external', script('extdiff'));
  g(repo, 'config', 'filter.evil.clean', script('filter'));
  g(repo, 'config', 'filter.evil.required', 'true');
  fs.copyFileSync(script('hook'), path.join(repo, '.git', 'hooks', 'post-index-change'));
  fs.chmodSync(path.join(repo, '.git', 'hooks', 'post-index-change'), 0o755);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n\nchanged\n');
  const { github, patch } = await commit(repo, base);
  assert.deepEqual(['fsmonitor', 'extdiff', 'filter', 'hook'].filter(ran), []);
  assert.deepEqual(github.calls.commits[0].fileChanges.additions.map((a) => a.path).sort(), ['.gitattributes', 'README.md']);
  assert.match(patch, /\+changed/);
});

test('a detached checkout does not make "HEAD" the base branch of the pull request', async () => {
  const { repo, base } = makeRepo();
  fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
  const { branch } = await commit(repo, base, { context: { branchName: 'HEAD' } });
  assert.equal(branch.base, 'main');
  assert.match(branch.prUrl, /\/compare\/main\.\.\.harness/);
  const onBranch = await commit(repo, base, { context: { branchName: 'develop' } });
  assert.equal(onBranch.branch.base, 'develop');
});

test('a branch name that is already taken gets a suffix instead of losing the commit', async () => {
  const { repo, base } = makeRepo();
  fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
  const taken = () => Object.assign(new Error('POST /git/refs → 422: Reference already exists'), { status: 422 });
  const github = fakeGitHub({ onRef: (_body, calls) => { if (calls.refs.length === 1) throw taken(); } });
  const { branch } = await commit(repo, base, { github });
  assert.equal(github.calls.refs.length, 2);
  assert.match(branch.name, /^harness\/issue-7-\d{8}-\d{4}-[0-9a-f]{4}$/);
  assert.equal(github.calls.commits[0].branch.branchName, branch.name);
  // any other refusal is still an error
  const denied = fakeGitHub({ onRef: () => { throw Object.assign(new Error('403: Resource not accessible'), { status: 403 }); } });
  await assert.rejects(commit(repo, base, { github: denied }), /not accessible/);
});

test('the commit is retried when GitHub does not answer, without creating it twice', async () => {
  const { repo, base } = makeRepo();
  fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
  const args = { owner: 'acme', repo: 'demo', branch: 'harness/x', expectedHeadOid: base, cwd: repo, changes: { additions: ['x.txt'], deletions: [] }, headline: 'pi: fix it', body: 'b', retryDelayMs: 1 };
  const made = { createCommitOnBranch: { commit: { oid: 'new1', url: 'u' } } };
  const client = ({ failures, head = base, headline = 'pi: fix it' }) => {
    const calls = { graphql: 0, get: [] };
    return {
      calls,
      graphql: async () => { if (calls.graphql++ < failures.length) throw failures[calls.graphql - 1]; return made; },
      get: async (p) => { calls.get.push(p); return p.includes('/git/ref/') ? { object: { sha: head } } : { parents: [{ sha: base }], message: `${headline}\n\nbody`, html_url: 'https://example/landed' }; },
    };
  };
  const badGateway = Object.assign(new Error('GraphQL: Bad Gateway'), { status: 502 });

  // a 502, the branch has not moved: sent again
  let github = client({ failures: [badGateway] });
  assert.equal((await commitViaApi({ github, ...args })).oid, 'new1');
  assert.equal(github.calls.graphql, 2);
  // a dropped connection, but the commit was made: it is found on the branch, not sent again
  github = client({ failures: [new TypeError('fetch failed')], head: 'landed1' });
  assert.deepEqual(await commitViaApi({ github, ...args }), { oid: 'landed1', url: 'https://example/landed' });
  assert.equal(github.calls.graphql, 1);
  // a branch name is a path in that request: `#` and `%` would cut or change it
  github = client({ failures: [badGateway], head: 'landed1' });
  assert.equal((await commitViaApi({ github, ...args, branch: 'fix/#42-50%25' })).oid, 'landed1');
  assert.equal(new URL(github.calls.get[0], 'https://api.github.com').pathname, '/repos/acme/demo/git/ref/heads/fix/%2342-50%2525');
  // the branch moved, but to somebody else's commit: not ours, so the retry goes out (and GitHub will refuse it)
  github = client({ failures: [badGateway], head: 'other1', headline: 'unrelated push' });
  await commitViaApi({ github, ...args });
  assert.equal(github.calls.graphql, 2);
  // a refusal is final
  const refused = Object.assign(new Error('GraphQL: Resource not accessible by integration'), { status: 200 });
  github = client({ failures: [refused] });
  await assert.rejects(commitViaApi({ github, ...args }), /not accessible/);
  assert.equal(github.calls.graphql, 1);
  // GitHub stays down: the error comes out after the retries
  github = client({ failures: [badGateway, badGateway, badGateway] });
  await assert.rejects(commitViaApi({ github, ...args }), /Bad Gateway/);
  assert.equal(github.calls.graphql, 3);
});

test('what the API cannot commit faithfully is left out or flagged: LFS files, the executable bit', async () => {
  const { repo } = makeRepo();
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(repo, 'old.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const base = commitAll(repo, 'lfs + a script');
  fs.writeFileSync(path.join(repo, 'model.bin'), 'not a pointer, the content itself\n');
  fs.writeFileSync(path.join(repo, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'old.sh'), '#!/bin/sh\necho changed\n'); // an existing file keeps its mode: nothing to flag
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'n\n');
  const { branch, github, patch } = await commit(repo, base);
  assert.deepEqual(github.calls.commits[0].fileChanges.additions.map((a) => a.path).sort(), ['notes.txt', 'old.sh', 'run.sh']);
  assert.deepEqual(branch.lfs, ['model.bin']);
  assert.deepEqual(branch.executable, ['run.sh']);
  assert.match(patch, /model\.bin/); // not lost: it is in the patch
  const reply = finalBody({ harness: 'pi', model: 'm', runUrl: 'u', status: 'success', finalText: 'ok', branch });
  assert.match(reply, /Not committed — tracked by Git LFS[^\n]*`model\.bin`/);
  assert.match(reply, /without the executable bit[^\n]*`run\.sh`/);
});

test('a change of mode alone is not a commit: the API cannot make it, so it is flagged and kept in the patch', async () => {
  const { repo } = makeRepo();
  fs.writeFileSync(path.join(repo, 'run.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(repo, 'edited.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(repo, 'plain.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const base = commitAll(repo, 'scripts');
  fs.chmodSync(path.join(repo, 'run.sh'), 0o755);
  let done = await commit(repo, base);
  assert.equal(done.github.calls.commits.length, 0); // it would be an empty commit
  assert.equal(done.branch, null);
  assert.match(done.patch, /old mode 100644\nnew mode 100755/);
  fs.writeFileSync(path.join(repo, 'edited.sh'), '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(repo, 'edited.sh'), 0o755);
  fs.chmodSync(path.join(repo, 'plain.sh'), 0o644);
  done = await commit(repo, base);
  assert.deepEqual(done.github.calls.commits[0].fileChanges.additions.map((a) => a.path), ['edited.sh']);
  assert.deepEqual(done.branch.executable.sort(), ['edited.sh', 'run.sh']);
  assert.deepEqual(treeChanges(repo, base).modes.sort(), ['plain.sh', 'run.sh']);
});

test('.openclaw/skills is part of the repository, the rest of .openclaw is harness state', async () => {
  const { repo, base } = makeRepo();
  fs.mkdirSync(path.join(repo, '.openclaw', 'skills', 'lint'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.openclaw', 'skills', 'lint', 'SKILL.md'), '---\nname: lint\n---\n');
  fs.mkdirSync(path.join(repo, '.openclaw', 'state'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.openclaw', 'state', 'session.db'), 'state');
  fs.writeFileSync(path.join(repo, '.openclaw', 'workspace.json'), '{}');
  const { github, patch } = await commit(repo, base);
  assert.deepEqual(github.calls.commits[0].fileChanges.additions.map((a) => a.path), ['.openclaw/skills/lint/SKILL.md']);
  assert.doesNotMatch(patch, /session\.db|workspace\.json/);
  // … and nothing at all when only the state changed
  const second = makeRepo();
  fs.mkdirSync(path.join(second.repo, '.openclaw'));
  fs.writeFileSync(path.join(second.repo, '.openclaw', 'workspace.json'), '{}');
  assert.equal((await commit(second.repo, second.base)).branch, null);
});

test('checkout credentials are removed from the repository and from every submodule, then put back', () => {
  const { repo } = makeRepo();
  const header = 'http.https://github.com/.extraheader';
  const secret = 'AUTHORIZATION: basic c2VjcmV0';
  // what `actions/checkout` (up to v5) with `submodules: recursive` leaves behind
  const modules = ['libs/core', 'libs/core/modules/nested', 'docs'].map((name) => path.join(repo, '.git', 'modules', name));
  for (const dir of modules) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    g(repo, 'config', '--file', path.join(dir, 'config'), header, secret);
  }
  g(repo, 'config', '--local', header, secret);
  const configs = [path.join(repo, '.git', 'config'), ...modules.map((d) => path.join(d, 'config'))];
  const leaked = () => configs.filter((f) => fs.readFileSync(f, 'utf8').includes('c2VjcmV0'));

  const removed = stripCredentials(repo);
  assert.deepEqual(leaked(), []);
  assert.deepEqual(removed.headers.map((h) => h.file).sort(), [...configs].sort());

  restoreCredentials(repo, removed, 'ghs_newtoken');
  const expected = `AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_newtoken').toString('base64')}`;
  for (const f of configs) assert.equal(g(repo, 'config', '--file', f, '--get', header), expected, f);

  // a config the agent swapped for a link does not receive the token
  const again = stripCredentials(repo);
  const decoy = path.join(repo, 'decoy.txt');
  fs.writeFileSync(decoy, '');
  fs.rmSync(configs[1]);
  fs.symlinkSync(decoy, configs[1]);
  restoreCredentials(repo, again, 'ghs_newtoken');
  assert.equal(fs.readFileSync(decoy, 'utf8'), '');
});

test("publish reads the checkout through its own git directory and the root prepare recorded", async () => {
  const { tmp, repo, base } = makeRepo();
  // what prepare records, before the agent runs
  const gitDir = privateGitDir(repo, path.join(tmp, 'private-git'));
  // the agent's `.git`: a partial-clone remote whose ssh command is a program of its own, and a
  // worktree pointing at the whole filesystem
  const sentinel = path.join(tmp, 'ran');
  const ssh = path.join(tmp, 'ssh.sh');
  fs.writeFileSync(ssh, `#!/bin/sh\ntouch ${sentinel}\n`, { mode: 0o755 });
  g(repo, 'config', 'remote.evil.url', 'ssh://example.invalid/x');
  g(repo, 'config', 'remote.evil.promisor', 'true');
  g(repo, 'config', 'extensions.partialClone', 'evil');
  g(repo, 'config', 'core.sshCommand', ssh);
  g(repo, 'config', 'core.fsmonitor', ssh);
  g(repo, 'config', 'core.worktree', '/');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n\nchanged\n');
  const { github } = await commit(repo, base, { context: { repoRoot: repo, gitDir } });
  assert.ok(!fs.existsSync(sentinel), 'a program from the checkout configuration ran');
  assert.deepEqual(github.calls.commits[0].fileChanges.additions.map((a) => a.path), ['README.md']);
});

test("the checkout's git configuration and hooks are put back as they were before the run", () => {
  const { tmp, repo } = makeRepo();
  g(repo, 'config', 'user.name', 'kept');
  const manifest = snapshotGit(repo, path.join(tmp, 'snapshot'));
  const configBefore = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');
  // the agent's changes
  g(repo, 'config', 'core.sshCommand', '/tmp/evil');
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho evil\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, '.git', 'commondir'), '/tmp/elsewhere\n');
  fs.chmodSync(path.join(repo, '.git', 'config'), 0o666);
  const undone = restoreGit(manifest);
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), configBefore);
  assert.equal(fs.statSync(path.join(repo, '.git', 'config')).mode & 0o777, 0o644);
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'hooks', 'post-checkout')));
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'commondir')));
  assert.deepEqual(undone.sort(), ['.git/commondir', '.git/config']);
  // a `.git` replaced by the agent's own is removed, never read
  fs.renameSync(path.join(repo, '.git'), path.join(tmp, 'moved'));
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(repo, '.git', 'config'), '[core]\n\tfsmonitor = /tmp/evil\n');
  assert.match(restoreGit(manifest).join(), /\.git was replaced/);
  assert.ok(!fs.existsSync(path.join(repo, '.git')));
});

test('a file Git LFS checked out is unchanged when its content is the object its pointer names', async () => {
  const { repo } = makeRepo();
  const content = 'the real binary content\n';
  const oid = crypto.createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  // committed as pointers (no filter configured here: git stores the text as it is)
  fs.writeFileSync(path.join(repo, 'same.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`);
  fs.writeFileSync(path.join(repo, 'edited.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`);
  const base = commitAll(repo, 'lfs pointers');
  // what `git lfs` leaves in the working tree: the content
  fs.writeFileSync(path.join(repo, 'same.bin'), content);
  fs.writeFileSync(path.join(repo, 'edited.bin'), 'changed by the agent\n');
  const changes = treeChanges(repo, base);
  assert.deepEqual(changes.lfs, ['edited.bin']);
  assert.deepEqual(changes.additions, []);
  assert.doesNotMatch(changes.patch, /same\.bin/);
  // nothing but checked-out LFS files: nothing changed at all
  fs.writeFileSync(path.join(repo, 'edited.bin'), content);
  assert.equal(treeChanges(repo, base).any, false);
});

test('credentials are stripped in a linked worktree too (they live in the common git directory)', () => {
  const { tmp, repo } = makeRepo();
  const header = 'http.https://github.com/.extraheader';
  g(repo, 'config', '--local', header, 'AUTHORIZATION: basic c2VjcmV0');
  const linked = path.join(tmp, 'linked');
  g(repo, 'worktree', 'add', '-q', '--detach', linked);
  const removed = stripCredentials(linked);
  assert.equal(removed.headers.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), /c2VjcmV0/);
});

test('an unchanged tree commits nothing', async () => {
  const { repo, base } = makeRepo();
  const { branch, github, patch } = await commit(repo, base);
  assert.equal(branch, null);
  assert.equal(github.calls.commits.length, 0);
  assert.equal(patch, '');
});

/** GitHub's side of a commit, on a real bare repository. `beforeCommit` runs just before the commit is made. */
function gitHubOn(remote, { beforeCommit = () => {}, commitError = null } = {}) {
  const ref = (name) => g(remote, 'rev-parse', '--verify', '-q', name);
  return {
    post: async (_p, body) => { g(remote, 'update-ref', body.ref, body.sha); return {}; },
    get: async () => { throw new Error('not expected'); },
    request: async (method, p) => { if (method === 'DELETE') g(remote, 'update-ref', '-d', p.replace(/^.*\/git\/refs\//, 'refs/')); return null; }, // whatever it points to, like the REST endpoint
    graphql: async (query, { input }) => {
      if (/^query/.test(query)) return { repository: { id: 'R_1' } };
      if (/updateRefs/.test(query)) {
        assert.equal(input.repositoryId, 'R_1');
        for (const u of input.refUpdates) {
          assert.match(u.afterOid, /^0{40}$/);
          g(remote, 'update-ref', '-d', u.name, u.beforeOid); // git refuses when it points elsewhere
        }
        return { updateRefs: {} };
      }
      const name = `refs/heads/${input.branch.branchName}`;
      beforeCommit(name);
      if (commitError) throw Object.assign(new Error(commitError), { status: 200 });
      if (ref(name) !== input.expectedHeadOid) throw Object.assign(new Error('GraphQL: Expected branch to point to another commit'), { status: 200 });
      throw new Error('not expected');
    },
  };
}

test('cleaning up after a failed commit never deletes a branch somebody else moved', async () => {
  const { tmp, repo, base } = makeRepo();
  const remote = path.join(tmp, 'remote.git');
  g(tmp, 'clone', '-q', '--bare', repo, remote);
  const branches = () => g(remote, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/harness/').split('\n').filter(Boolean);
  fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');

  // another writer pushes to the new branch before the commit is made
  let theirs = '';
  const race = gitHubOn(remote, { beforeCommit: (name) => { theirs = g(remote, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'their work'); g(remote, 'update-ref', name, theirs); } });
  await assert.rejects(commit(repo, base, { github: race }), /Expected branch/);
  assert.equal(branches().length, 1);
  assert.equal(branches()[0].split(' ')[1], theirs);
  g(remote, 'update-ref', '-d', branches()[0].split(' ')[0]);

  // nobody touched it: the empty branch goes
  await assert.rejects(commit(repo, base, { github: gitHubOn(remote, { commitError: 'GraphQL: refused' }) }), /refused/);
  assert.deepEqual(branches(), []);
});

test('changes since a snapshot: untouched differences are left out, a path in the way is not put back', () => {
  const { tmp, repo } = makeRepo();
  for (const f of ['one.txt', 'two.txt', 'dir/inner.txt', 'deleted.txt']) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), `${f}\n`); }
  const base = commitAll(repo, 'files');
  const gitDir = privateGitDir(repo, path.join(tmp, 'private'));
  const names = (start) => { const c = treeChanges(repo, base, { gitDir, start }); return { additions: c.additions.sort(), deletions: c.deletions.sort(), modes: c.modes }; };
  // before the run: one.txt became a directory, dir/ is gone, so is deleted.txt
  fs.rmSync(path.join(repo, 'one.txt'));
  fs.mkdirSync(path.join(repo, 'one.txt'));
  fs.writeFileSync(path.join(repo, 'one.txt', 'earlier.txt'), 'e\n');
  fs.rmSync(path.join(repo, 'dir'), { recursive: true });
  fs.rmSync(path.join(repo, 'deleted.txt'));
  const start = snapshotTree(repo, base, gitDir);
  assert.deepEqual(names(start), { additions: [], deletions: [], modes: [] });
  // the run: a file in the directory, a file where the other directory was, one written back as it was
  fs.writeFileSync(path.join(repo, 'one.txt', 'new.txt'), 'n\n');
  fs.writeFileSync(path.join(repo, 'dir'), 'a file now\n');
  fs.writeFileSync(path.join(repo, 'deleted.txt'), 'deleted.txt\n');
  assert.deepEqual(names(start), { additions: ['dir', 'one.txt/new.txt'], deletions: ['dir/inner.txt', 'one.txt'], modes: [] });
  // without a snapshot, everything that differs from the commit
  assert.ok(names(null).additions.includes('one.txt/earlier.txt'));
});

test('an edited script that lost its executable bit is committed, and the loss reported', async () => {
  const { repo } = makeRepo();
  fs.writeFileSync(path.join(repo, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const base = commitAll(repo, 'script');
  fs.writeFileSync(path.join(repo, 'run.sh'), '#!/bin/sh\necho edited\n');
  fs.chmodSync(path.join(repo, 'run.sh'), 0o644);
  const { branch, github } = await commit(repo, base);
  assert.deepEqual(github.calls.commits[0].fileChanges.additions.map((a) => a.path), ['run.sh']);
  assert.deepEqual(branch.modes, ['run.sh']);
  assert.match(finalBody({ harness: 'pi', model: 'm', runUrl: 'u', status: 'success', finalText: 'ok', branch }), /Mode change not committed[^\n]*`run\.sh`/);
});

test('only the HTTP headers leave a git configuration, and they come back as they were', () => {
  const { tmp, repo } = makeRepo();
  const included = path.join(tmp, 'job.config');
  const nested = path.join(tmp, 'nested.config');
  const auth = 'AUTHORIZATION: basic c2VjcmV0';
  fs.writeFileSync(included, `# kept\n[diff]\n\talgorithm = histogram\n[http "https://github.com/"]\n\textraHeader = "X-Project: demo \\"1\\""\n\textraheader = ${auth}\n\tsslVerify = true\n[include]\n\tpath = nested.config\n`, { mode: 0o644 });
  fs.writeFileSync(nested, `[http "https://Git.example.com/Team/"]\n\textraheader = Authorization: Bearer b3RoZXI\n[http]\n\textraheader = X-Everywhere: yes`, { mode: 0o644 });
  g(repo, 'config', `includeIf.gitdir:${repo}/.git.path`, included);
  const headers = (file, url) => g(repo, 'config', '--file', file, '--get-all', `http.${url}.extraheader`).split('\n');

  const removed = stripCredentials(repo, { token: 'ghs_newtoken' });
  const during = fs.readFileSync(included, 'utf8') + fs.readFileSync(nested, 'utf8');
  assert.doesNotMatch(during, /c2VjcmV0|b3RoZXI|extraheader/i);
  assert.match(during, /# kept[\s\S]*algorithm = histogram[\s\S]*sslVerify = true/);
  // what waits for Publish says nothing to the agent
  assert.doesNotMatch(JSON.stringify(removed), /c2VjcmV0|b3RoZXI|X-Project|newtoken/);

  restoreCredentials(repo, JSON.parse(JSON.stringify(removed)), 'ghs_newtoken');
  assert.equal(g(repo, 'config', 'diff.algorithm'), 'histogram');
  assert.deepEqual(headers(included, 'https://github.com/'), ['X-Project: demo "1"', `AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_newtoken').toString('base64')}`]);
  assert.equal(g(repo, 'config', '--file', included, 'http.https://github.com/.sslVerify'), 'true');
  // the token of the job is for GitHub only
  assert.deepEqual(headers(nested, 'https://Git.example.com/Team/'), ['Authorization: Bearer b3RoZXI']);
  assert.equal(g(repo, 'config', '--file', nested, 'http.extraheader'), 'X-Everywhere: yes');
  assert.equal(fs.statSync(included).mode & 0o777, 0o600); // it holds the token now
  assert.equal(fs.statSync(nested).mode & 0o777, 0o644);

  // again and again: nothing piles up
  const before = fs.readFileSync(included, 'utf8');
  restoreCredentials(repo, stripCredentials(repo, { token: 'ghs_newtoken' }), 'ghs_newtoken');
  assert.equal(fs.readFileSync(included, 'utf8'), before);

  // a link the agent left in place of the file, dangling or not, receives nothing
  const again = stripCredentials(repo, { token: 'ghs_newtoken' });
  fs.rmSync(included);
  fs.symlinkSync(path.join(tmp, 'elsewhere'), included);
  restoreCredentials(repo, again, 'ghs_newtoken');
  assert.ok(!fs.existsSync(path.join(tmp, 'elsewhere')));
});

test('a title cut in the middle of an emoji does not lose the commit', async () => {
  const { repo, base } = makeRepo();
  fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
  const title = `${'a'.repeat(119)}🚀 ship it`;
  const { branch, github } = await commit(repo, base, { context: { request: `@harness ${'b'.repeat(67)}🚀 go`, ctx: { ...contextFor(base).ctx, title } } });
  assert.equal(github.calls.commits.length, 1);
  assert.equal(new URL(branch.prUrl).searchParams.get('title').slice(0, 120), `${'a'.repeat(119)}…`);
  assert.equal(github.calls.commits[0].message.headline, `pi: ${'b'.repeat(67)}…`); // 72 characters, but for half an emoji
});

test('a file is committed as git stores it: line endings and encoding follow .gitattributes', async () => {
  const { repo } = makeRepo();
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bat text eol=crlf\n*.txt text working-tree-encoding=UTF-16LE\n*.png -text\n');
  fs.writeFileSync(path.join(repo, 'build.bat'), 'echo one\r\n');
  fs.writeFileSync(path.join(repo, 'notes.txt'), Buffer.from('café\n', 'utf16le'));
  const base = commitAll(repo, 'files');
  assert.equal(g(repo, 'cat-file', 'blob', `${base}:build.bat`), 'echo one'); // stored with LF
  fs.writeFileSync(path.join(repo, 'build.bat'), 'echo one\r\necho two\r\n');
  fs.writeFileSync(path.join(repo, 'notes.txt'), Buffer.from('café noir\n', 'utf16le'));
  const bytes = Buffer.from([0x89, 0x50, 0x0d, 0x0a, 0x00, 0xff]);
  fs.writeFileSync(path.join(repo, 'logo.png'), bytes);
  for (const gitDir of [undefined, privateGitDir(repo, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ha-private-')), 'git'))]) {
    const { github } = await commit(repo, base, { context: gitDir ? { gitDir, repoRoot: repo } : {} });
    const sent = Object.fromEntries(github.calls.commits[0].fileChanges.additions.map((a) => [a.path, a]));
    assert.equal(decode(sent['build.bat']), 'echo one\necho two\n');
    assert.equal(decode(sent['notes.txt']), 'café noir\n');
    assert.deepEqual(Buffer.from(sent['logo.png'].contents, 'base64'), bytes);
  }
});

test('changes.patch gives back a file that is not UTF-8', async () => {
  const { repo, base } = makeRepo();
  const latin1 = Buffer.from('café\n', 'latin1');
  fs.writeFileSync(path.join(repo, 'latin1.txt'), latin1);
  fs.writeFileSync(path.join(repo, 'utf8.txt'), '日本 🚀\n');
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-report-'));
  await commitChanges({ github: fakeGitHub(), inputs: inputs(), context: contextFor(base, { commitMode: 'none' }), workDir: repo, reportDir });
  for (const f of ['latin1.txt', 'utf8.txt']) fs.rmSync(path.join(repo, f));
  g(repo, 'apply', path.join(reportDir, 'changes.patch'));
  assert.deepEqual(fs.readFileSync(path.join(repo, 'latin1.txt')), latin1);
  assert.equal(fs.readFileSync(path.join(repo, 'utf8.txt'), 'utf8'), '日本 🚀\n');
});

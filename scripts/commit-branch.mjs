#!/usr/bin/env node
// Commit the working tree's changes against HEAD as ONE signed commit on a scratch branch that
// starts at HEAD, through the GitHub API (createCommitOnBranch: GitHub signs it). The branch is
// created, or reset to HEAD if it exists. Used by bump-harnesses.yml, which tests that commit and
// then fast-forwards the default branch to it.
//   node scripts/commit-branch.mjs --branch bump-harnesses --message "chore: …" [--body "…"]
// Needs GITHUB_TOKEN (contents: write) and GITHUB_REPOSITORY. Prints the commit's sha, and
// writes it as the `sha` output when GITHUB_OUTPUT is set. Nothing to commit: no output.
import fs from 'node:fs';
import { createClient } from '../src/github/api.mjs';
import { headSha, repoRoot, treeChanges, commitViaApi, createBranch } from '../src/git.mjs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
};
const branch = arg('branch');
const message = arg('message');
const body = arg('body', '');
const token = process.env.GITHUB_TOKEN;
const [owner, repo] = String(process.env.GITHUB_REPOSITORY ?? '').split('/');
if (!branch || !message || !token || !owner || !repo) {
  console.error('usage: GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/repo node scripts/commit-branch.mjs --branch <name> --message <headline> [--body <text>]');
  process.exit(2);
}

const cwd = repoRoot(process.cwd());
const base = headSha(cwd);
const changes = treeChanges(cwd, 'HEAD');
const left = [...changes.skipped, ...changes.lfs];
if (left.length) throw new Error(`Cannot commit through the API: ${left.join(', ')} (symbolic links, submodules or Git LFS files).`);
if (!changes.additions.length && !changes.deletions.length) {
  console.log('Nothing to commit.');
  process.exit(0);
}

const github = createClient({ token });
const ref = `/repos/${owner}/${repo}/git/refs/heads/${branch}`;
const exists = await github.get(ref).then(() => true, (err) => (err.status === 404 ? false : Promise.reject(err)));
if (exists) await github.patch(ref, { sha: base, force: true });
else await createBranch({ github, owner, repo, branch, sha: base });

const commit = await commitViaApi({ github, owner, repo, branch, expectedHeadOid: base, cwd, changes, headline: message, body });
console.log(`${branch}: ${commit.oid} (${changes.additions.length} changed, ${changes.deletions.length} deleted, on ${base})`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `sha=${commit.oid}\n`);

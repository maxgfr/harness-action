// Git helpers: working-tree changes, credential hygiene, signed commits through the API.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { sanitizedEnv, diffPath } from './util.mjs';

// (git never gets the action's inputs, the token among them, through its environment: a program
// a repository's configuration names would inherit it)
export const git = (args, cwd, opts = {}) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, env: sanitizedEnv(process.env), ...opts });

const tryGit = (args, cwd) => { try { return git(args, cwd); } catch { return null; } };

export function isRepo(cwd) {
  return tryGit(['rev-parse', '--is-inside-work-tree'], cwd)?.trim() === 'true';
}

export function headSha(cwd) {
  return tryGit(['rev-parse', 'HEAD'], cwd)?.trim() ?? '';
}

/**
 * Top of the working tree. `git status` reports paths relative to it, whatever the directory it
 * runs in, so files must be read from here and not from `working_directory`.
 */
export function repoRoot(cwd) {
  return tryGit(['rev-parse', '--show-toplevel'], cwd)?.trim() || cwd;
}

/**
 * Files harnesses write into their working directory for themselves: never part of the agent's
 * changes. That directory can be anywhere in the repository (`working_directory`).
 */
const ARTIFACT_DIRS = ['.codex/sessions', '.pi/sessions', '.openclaw'];
const ARTIFACT_PATHSPECS = ARTIFACT_DIRS.map((d) => `:(exclude,glob)**/${d}/**`);
// (`.openclaw/skills` is one of the repository's skills directories, not OpenClaw's own state)
const OPENCLAW_SKILLS = ':(glob)**/.openclaw/skills/**';
export const HARNESS_ARTIFACTS = [/(?:^|\/)\.codex\/sessions\//, /(?:^|\/)\.pi\/sessions\//, /(?:^|\/)\.openclaw\/(?!skills\/)/];
const isArtifact = (file) => HARNESS_ARTIFACTS.some((re) => re.test(file));

// ---------------------------------------------------------------------------------------------
// git in a checkout the agent had its hands on. The repository's own configuration can make
// plain `git add` / `git diff` run programs: `core.fsmonitor`, a `post-index-change` hook,
// clean / smudge filters, `diff.external`, textconv. They would run in the publish step, which
// holds the GitHub token, so they are all switched off for these calls, and the calls get the
// scrubbed environment.
// ---------------------------------------------------------------------------------------------
const NO_HOOKS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never'];
const NO_DIFF_PROGRAMS = ['--no-ext-diff', '--no-textconv'];

/** `-c` overrides that turn hooks, the fsmonitor and every configured filter driver into no-ops. */
function inertConfig(cwd, gitArgs = []) {
  const drivers = new Set();
  for (const key of (tryGit([...gitArgs, ...NO_HOOKS, 'config', '--name-only', '--get-regexp', '^filter\\.'], cwd) ?? '').split('\n')) {
    const m = /^filter\.(.+)\.[^.]+$/.exec(key);
    if (m) drivers.add(m[1]);
  }
  // (an empty command is a pass-through; `required` would turn that into an error)
  const off = [...drivers].flatMap((d) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((kv) => ['-c', `filter.${d}.${kv}`]));
  return [...NO_HOOKS, ...off];
}

/**
 * Only regular files can be committed: the API takes a path and its contents. A symbolic link is
 * never followed (its target may be any file of the runner: the environment of this process,
 * the checkout credentials…), and a directory is a nested repository.
 */
function lstat(file) {
  try { return fs.lstatSync(file); } catch { return null; }
}

/** The paths among `files` that `.gitattributes` hands to Git LFS (`filter=lfs`). */
function lfsTracked(run, files) {
  // `-z`: path NUL attribute NUL value NUL …
  const out = run(['check-attr', '-z', '--stdin', 'filter'], { input: files.join('\0'), stdio: ['pipe', 'pipe', 'pipe'] }).split('\0');
  const tracked = [];
  for (let i = 0; i + 2 < out.length; i += 3) if (out[i + 2] === 'lfs') tracked.push(out[i]);
  return tracked;
}

/**
 * A git directory of the runner's own, for Publish to compare the working tree with: the
 * checkout's `.git` is something the agent could rewrite (configuration that runs programs, a
 * partial-clone remote, hooks…). It borrows the checkout's objects (alternates) and copies its
 * shallow boundary and local excludes, as they were before the run.
 */
export function privateGitDir(root, dir) {
  const common = path.resolve(root, git(['rev-parse', '--git-common-dir'], root).trim());
  fs.rmSync(dir, { recursive: true, force: true });
  git(['init', '-q', '--bare', dir], root);
  git(['--git-dir', dir, 'config', 'core.bare', 'false'], root);
  fs.writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${path.join(common, 'objects')}\n`);
  for (const f of ['shallow', path.join('info', 'exclude')]) {
    if (fs.existsSync(path.join(common, f))) fs.copyFileSync(path.join(common, f), path.join(dir, f));
  }
  return dir;
}

/** The sha256 of a file, read in chunks. */
function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/**
 * git commands on a scratch index of the working tree `cwd`, which starts as the commit `base`
 * with everything the tree holds now added to it. `use` gets the runner; the index goes afterwards.
 */
function withTreeIndex(cwd, base, gitDir, use) {
  const gitArgs = gitDir ? ['--git-dir', gitDir, '--work-tree', cwd] : [];
  const tmpIndex = path.join(gitDir ?? git(['rev-parse', '--git-dir'], cwd).trim(), 'harness-index');
  // (no lazy fetch from a partial-clone remote: a missing object is an error, not a download)
  const env = sanitizedEnv(process.env, { GIT_INDEX_FILE: path.isAbsolute(tmpIndex) ? tmpIndex : path.join(cwd, tmpIndex), GIT_NO_LAZY_FETCH: '1' });
  const inert = inertConfig(cwd, gitArgs);
  const run = (args, opts = {}) => git([...gitArgs, ...inert, ...args], cwd, { env, ...opts });
  try {
    run(['read-tree', base]);
    run(['add', '-A', '--', '.', ...ARTIFACT_PATHSPECS]);
    if (run(['ls-files', '--others', '--modified', '--deleted', '--exclude-standard', '-z', '--', OPENCLAW_SKILLS])) run(['add', '-A', '--', OPENCLAW_SKILLS]);
    return use(run);
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

/**
 * The working tree as it is now, as a tree object of `gitDir`. Taken before the agent runs, it
 * tells its changes from what was already different from the commit: files an earlier step wrote,
 * files a sparse checkout leaves out.
 */
export function snapshotTree(cwd, base, gitDir) {
  return withTreeIndex(cwd, base, gitDir, (run) => {
    recordIgnored(run, cwd, gitDir);
    // (`--missing-ok`: a partial clone does not hold every object the tree names)
    return run(['write-tree', '--missing-ok']).trim();
  });
}

/** What tells that a file was not written since: its size and the time of its last change. */
const stampOf = (file) => { const st = lstat(file); return st ? `${st.size} ${st.mtimeMs}` : null; };
const ignoredFile = (gitDir) => path.join(gitDir, 'harness-ignored.json');

/**
 * The files `.gitignore` leaves out of the tree of `snapshotTree` (secrets, dependencies, builds):
 * they would look like new files of the run if it changed `.gitignore`. By name and stamp only,
 * there can be a great many of them.
 */
function recordIgnored(run, cwd, gitDir) {
  // (a nested repository ends with a `/`)
  const files = run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z']).split('\0').filter(Boolean).map((f) => f.replace(/\/$/, ''));
  fs.writeFileSync(ignoredFile(gitDir), JSON.stringify(files.map((f) => [f, stampOf(path.join(cwd, f))])));
}

/** Whether a path was ignored when the run started, and is still as it was. */
function ignoredBefore(cwd, gitDir) {
  // (no list: a snapshot without a git directory of its own, or made by an older version)
  if (!gitDir || !fs.existsSync(ignoredFile(gitDir))) return () => false;
  const stamps = new Map(JSON.parse(fs.readFileSync(ignoredFile(gitDir), 'utf8')));
  return (file) => stamps.has(file) && stamps.get(file) === stampOf(path.join(cwd, file));
}

/** `git diff --raw -z` as [{ file, oldMode, newMode, oldObject, newObject, status }]. */
function rawDiff(run, tree) {
  // `:old-mode new-mode old-object new-object status` NUL path NUL …
  const fields = run(['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', ...NO_DIFF_PROGRAMS, tree]).split('\0');
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldObject, newObject, status] = fields[i].slice(1).split(' ');
    entries.push({ file: fields[i + 1], oldMode, newMode, oldObject, newObject, status });
  }
  return entries;
}

const parents = (file) => { const out = []; for (let i = file.indexOf('/'); i > 0; i = file.indexOf('/', i + 1)) out.push(file.slice(0, i)); return out; };

/**
 * Puts back, in the scratch index, every path that differs from `base` but that the run did not
 * touch (it is the same as in the tree `start`, or was ignored then and `wasIgnored` says it is
 * the same): what is left are the changes of the run.
 */
function dropUntouched(run, base, start, wasIgnored) {
  const touched = new Set(rawDiff(run, start).filter((e) => !(e.status === 'A' && wasIgnored(e.file))).map((e) => e.file));
  // A path cannot be put back where the run left a directory, or under a file it left: there,
  // removing it is part of the change.
  const taken = new Set([...touched].flatMap(parents));
  const untouched = rawDiff(run, base).filter((e) => !touched.has(e.file) && !(e.status === 'D' && (taken.has(e.file) || parents(e.file).some((p) => touched.has(p)))));
  if (!untouched.length) return;
  // (an entry of mode 0 removes the path; removals first, so that nothing is in the way)
  const lines = untouched.sort((a, b) => Number(b.status === 'A') - Number(a.status === 'A')).map((e) => (e.status === 'A' ? `0 ${'0'.repeat(e.oldObject.length)}\t${e.file}\0` : `${e.oldMode} ${e.oldObject}\t${e.file}\0`));
  run(['update-index', '-z', '--index-info'], { input: lines.join(''), stdio: ['pipe', 'pipe', 'pipe'] });
}

/**
 * What the working tree changes compared with the commit `base` (untracked files included), as
 * { additions, deletions, skipped, lfs, executable, modes, any, patch, blobs } (lists of paths).
 *   skipped    — cannot be committed through the API (symbolic links, nested repositories);
 *   lfs        — tracked by Git LFS: not committed either (see below);
 *   executable — files that end up without the executable bit they were given;
 *   modes      — the mode changed and the API cannot record it: either nothing else did, or the
 *                file is committed (it is in `additions` too) and keeps the bit it lost.
 *   blobs      — path → the git object of its new content, for `blobReader`.
 * Everything is in the patch, one character per byte (`latin1`): a file can be in any encoding.
 *
 * `base` is the commit the run started from, not the current HEAD: an agent that ran `git commit`
 * leaves a clean tree, and its work would otherwise be lost. The comparison goes through a
 * scratch index, so neither the index nor HEAD of the checkout is touched.
 *
 * Paths are relative to the repository root: pass `repoRoot(dir)` as `cwd` to read them back.
 * `gitDir`: compare through that git directory (`privateGitDir`) instead of the checkout's.
 * `start`: the tree the run started from (`snapshotTree`); what it did not change is left out.
 */
export function treeChanges(cwd, base = 'HEAD', { gitDir = null, start = null } = {}) {
  return withTreeIndex(cwd, base, gitDir, (run) => {
    if (start) dropUntouched(run, base, start, ignoredBefore(cwd, gitDir));
    const additions = [];
    const deletions = [];
    const skipped = [];
    const executable = [];
    const modes = [];
    const blobs = new Map();
    for (const { file, oldMode, newMode, oldObject, newObject, status } of rawDiff(run, base)) {
      if (isArtifact(file)) continue;
      if (status === 'D') { deletions.push(file); continue; }
      const stat = lstat(path.join(cwd, file));
      if (!stat?.isFile()) { skipped.push(file); continue; }
      // (the API creates every new file as 100644, and an existing file keeps the mode it had)
      if (newMode === '100755' && oldMode !== '100755') executable.push(file);
      if (status === 'M' && oldObject === newObject) { modes.push(file); continue; }
      if (oldMode === '100755' && newMode !== '100755') modes.push(file);
      additions.push(file);
      blobs.set(file, newObject);
    }
    // A file tracked by Git LFS must be committed as a pointer, with its content uploaded to the
    // LFS store. The API would commit the content itself into the repository: left out instead.
    // Filters are off here, so a file Git LFS checked out reads as its content, not its pointer:
    // it is unchanged when that content is the object its pointer names.
    const lfsAll = additions.length ? lfsTracked(run, additions) : [];
    const unchanged = lfsAll.filter((f) => {
      let pointer = '';
      try { pointer = run(['cat-file', 'blob', `${base}:${f}`]); } catch { return false; }
      const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(pointer)?.[1];
      return Boolean(oid) && sha256(path.join(cwd, f)) === oid;
    });
    if (unchanged.length) run(['reset', '-q', base, '--', ...unchanged]);
    const lfs = lfsAll.filter((f) => !unchanged.includes(f));
    const kept = additions.filter((f) => !lfsAll.includes(f));
    const any = kept.length + deletions.length + skipped.length + lfs.length + modes.length > 0;
    return { additions: kept, deletions, skipped, lfs, executable: executable.filter((f) => !lfsAll.includes(f)), modes: modes.filter((f) => !lfsAll.includes(f)), any, patch: any ? run(['diff', '--cached', '--binary', ...NO_DIFF_PROGRAMS, base], { encoding: 'latin1' }) : '', blobs };
  });
}

/**
 * Reads a file of `treeChanges` as git stores it: `.gitattributes` can ask for other line endings
 * or another encoding in the working tree (`eol=crlf`, `working-tree-encoding`), and the API
 * commits the bytes it is given.
 */
export const blobReader = (cwd, { blobs }, gitDir = null) => (file) =>
  git([...(gitDir ? ['--git-dir', gitDir] : []), ...NO_HOOKS, 'cat-file', 'blob', blobs.get(file)], cwd, { encoding: 'buffer' });

// ---------------------------------------------------------------------------------------------
// Credentials. actions/checkout persists the job token in the local git config (or, in newer
// versions, in a file pulled in with includeIf), as an HTTP header. The agent must not be able to
// read it, so every `extraheader` is taken out for the run and put back afterwards: the
// Authorization header of the GitHub server with the action's own token, any other header (of
// another host, or without credentials) as it was. Nothing else in those files is touched.
// ---------------------------------------------------------------------------------------------
const HEADER_KEY_RE = /^http\.(?:(.+)\.)?extraheader$/i;
const INCLUDE_KEY_RE = /^include(?:if\..*)?\.path$/i;

/**
 * The configuration file of the repository and of every submodule under its git directory
 * (`.git/modules/…`, nested ones included): `actions/checkout` up to v5 writes the token into
 * each of them when it checks submodules out.
 */
export function configFiles(cwd) {
  const gitDir = tryGit(['rev-parse', '--absolute-git-dir'], cwd)?.trim();
  if (!gitDir) return [];
  // (a linked worktree's own git directory has no config: it is in the common one)
  const common = path.resolve(cwd, tryGit(['rev-parse', '--git-common-dir'], cwd)?.trim() || gitDir);
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const isGitDir = entries.some((e) => e.isFile() && e.name === 'HEAD');
    if (isGitDir && entries.some((e) => e.isFile() && e.name === 'config')) files.push(path.join(dir, 'config'));
    if (depth >= 8) return;
    // inside a git directory only `modules` holds more of them; above one (a submodule named
    // `libs/foo` lives in modules/libs/foo), any directory may
    for (const e of entries) if (e.isDirectory() && (!isGitDir || e.name === 'modules')) walk(path.join(dir, e.name), depth + 1);
  };
  walk(gitDir, 0);
  if (common !== gitDir) walk(common, 0);
  return [...new Set(files)];
}

/** The files of `configFiles` and, recursively, the ones they include. */
function configFilesWithIncludes(cwd) {
  const files = configFiles(cwd).map((file) => ({ file, included: false }));
  const seen = new Set(files.map((f) => f.file));
  for (const { file } of files) { // (the list grows while it is read)
    for (const line of (tryGit(['config', '--file', file, '--null', '--get-regexp', '^include(if\\..*)?\\.path$'], cwd) ?? '').split('\0')) {
      const at = line.indexOf('\n'); // `key LF value NUL`
      if (at < 0 || !INCLUDE_KEY_RE.test(line.slice(0, at))) continue;
      const value = line.slice(at + 1).replace(/^~(?=\/)/, process.env.HOME ?? '~');
      const target = path.resolve(path.dirname(file), value);
      if (seen.has(target) || !fs.existsSync(target)) continue;
      seen.add(target);
      files.push({ file: target, included: true });
    }
  }
  return files;
}

// The original values wait for Publish in a file the agent can read: encrypted with a key made
// from the GitHub token, which Prepare and Publish hold and the agent does not.
const sealKey = (token, salt) => Buffer.from(crypto.hkdfSync('sha256', token, salt, 'harness-action git headers', 32));

function seal(data, token) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealKey(token, salt), iv);
  const text = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return [salt, iv, cipher.getAuthTag(), text].map((b) => b.toString('base64')).join('.');
}

function unseal(sealed, token) {
  try {
    const [salt, iv, tag, text] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey(token, salt), iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(text), decipher.final()]).toString('utf8'));
  } catch { return null; }
}

/**
 * Takes every HTTP header out of the checkout's git configuration. `token`: the GitHub token, to
 * keep the values for `restoreCredentials` (without it, only the GitHub credentials come back).
 * @returns {{ headers: { file, key }[], includes: { file, key }[], sealed: string }}
 */
export function stripCredentials(cwd, { token = '' } = {}) {
  const removed = { headers: [], includes: [], sealed: '' };
  const values = { headers: [], includes: [] };
  for (const { file, included } of configFilesWithIncludes(cwd)) {
    const cfg = (args) => tryGit(['config', '--file', file, ...args], cwd);
    for (const key of new Set((cfg(['--null', '--list', '--name-only']) ?? '').split('\0'))) {
      if (!HEADER_KEY_RE.test(key)) continue;
      const list = included ? 'includes' : 'headers';
      const original = (cfg(['--null', '--get-all', key]) ?? '').split('\0').slice(0, -1);
      if (cfg(['--unset-all', key]) === null) {
        // (a read-only directory…: the agent must not run next to the token)
        restoreValues(removed, values, (_key, value) => value);
        throw new Error(`cannot remove the git credentials from ${file} for the agent run: is the file writable?`);
      }
      values[list].push(original);
      removed[list].push({ file, key });
    }
  }
  if (token) removed.sealed = seal(values, token);
  return removed;
}

/** A value, or the name of a subsection, as a git configuration file writes it between quotes. */
const quoted = (s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`;

/** Adds the headers back to their files. `valueFor(key, original)`: what to write, or null. Returns the files it could not write. */
function restoreValues(removed, values, valueFor, onToken = () => {}) {
  const failed = [];
  for (const list of ['headers', 'includes']) {
    (removed[list] ?? []).forEach(({ file, key }, i) => {
      const url = HEADER_KEY_RE.exec(key)?.[1];
      const lines = (values?.[list]?.[i] ?? [undefined]).map((v) => valueFor(key, v)).filter((v) => v !== null).map((v) => `\textraheader = ${quoted(v)}\n`);
      if (!lines.length) return;
      // The agent had the checkout: a config file it replaced with a link would make the token
      // land wherever the link points. Only regular files get it back (and an included file that
      // is gone, like the one actions/checkout keeps, is written again).
      const st = lstat(file);
      if (st ? !st.isFile() : list === 'headers' || !fs.existsSync(path.dirname(file))) return;
      const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
      let fd = null;
      try {
        fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
        if (list === 'includes') onToken(fd, lines);
        const end = st?.size ? fs.readFileSync(file).at(-1) : 0x0a;
        fs.writeSync(fd, `${end === 0x0a ? '' : '\n'}[http${url === undefined ? '' : ` ${quoted(url)}`}]\n${lines.join('')}`);
      } catch { failed.push(file); } finally { if (fd !== null) fs.closeSync(fd); }
    });
  }
  return failed;
}

/** Returns the files that could not be given their headers back. */
export function restoreCredentials(cwd, removed, token, serverUrl = 'https://github.com') {
  if (!removed || !token) return [];
  const value = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  const origin = (url) => { try { return new URL(url).origin; } catch { return null; } };
  // (the token never goes to a header sent to another host)
  const atServer = (key) => { const url = HEADER_KEY_RE.exec(key)?.[1]; return url !== undefined && origin(url) === origin(serverUrl); };
  return restoreValues(removed, removed.sealed ? unseal(removed.sealed, token) : null, (key, original) => {
    if (original !== undefined && !(atServer(key) && /^\s*authorization\s*:/i.test(original))) return original;
    return atServer(key) ? value : null;
  }, (fd, lines) => {
    // (readable by the job's user only: nothing else on the machine needs the token)
    if (lines.some((l) => l.includes(value))) fs.fchmodSync(fd, 0o600);
  });
}

// ---------------------------------------------------------------------------------------------
// Signed commits: createCommitOnBranch commits as the token's identity and GitHub signs it.
// ---------------------------------------------------------------------------------------------
const CREATE_COMMIT = `mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid url } }
}`;

export async function commitViaApi({ github, owner, repo, branch, expectedHeadOid, cwd, changes, read = (p) => fs.readFileSync(path.join(cwd, p)), headline, body, retries = 2, retryDelayMs = 2000 }) {
  const additions = changes.additions.map((p) => ({ path: p, contents: read(p).toString('base64') }));
  const deletions = changes.deletions.map((p) => ({ path: p }));
  const input = {
    branch: { repositoryNameWithOwner: `${owner}/${repo}`, branchName: branch },
    message: { headline, body },
    fileChanges: { additions, deletions },
    expectedHeadOid,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return (await github.graphql(CREATE_COMMIT, { input })).createCommitOnBranch.commit;
    } catch (err) {
      // No answer at all, or a server-side failure: the only cases worth another try. A refusal
      // (an error GitHub answered with) is final.
      const transient = !err.status || err.status >= 500 || err.status === 429;
      if (!transient || attempt >= retries) throw err;
      // The commit may have been made all the same. Sending it again would then fail on
      // `expectedHeadOid` and report a commit that exists as lost: look at the branch first.
      const landed = await landedCommit({ github, owner, repo, branch, expectedHeadOid, headline }).catch(() => null);
      if (landed) return landed;
      await new Promise((r) => setTimeout(r, retryDelayMs * 2 ** attempt));
    }
  }
}

/** The commit this run was creating, if the branch already carries it: our headline, on top of the expected head. */
async function landedCommit({ github, owner, repo, branch, expectedHeadOid, headline }) {
  const ref = branch.split('/').map(encodeURIComponent).join('/'); // (`#` is allowed in a branch name)
  const head = (await github.get(`/repos/${owner}/${repo}/git/ref/heads/${ref}`))?.object?.sha;
  if (!head || head === expectedHeadOid) return null;
  const commit = await github.get(`/repos/${owner}/${repo}/git/commits/${head}`);
  const ours = commit?.parents?.[0]?.sha === expectedHeadOid && String(commit.message ?? '').split('\n')[0] === headline;
  return ours ? { oid: head, url: commit.html_url } : null;
}

export async function createBranch({ github, owner, repo, branch, sha }) {
  await github.post(`/repos/${owner}/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
}

const REPOSITORY_ID = 'query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { id } }';
const UPDATE_REFS = 'mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }';

/**
 * Deletes a branch only if it still points to `sha`; throws otherwise. GitHub does both in one
 * operation, so a commit somebody pushes in the meantime is never deleted with the branch (the
 * REST endpoint deletes whatever the branch has become).
 */
export async function deleteBranchAt({ github, owner, repo, branch, sha }) {
  const { repository } = await github.graphql(REPOSITORY_ID, { owner, repo });
  await github.graphql(UPDATE_REFS, { input: { repositoryId: repository.id, refUpdates: [{ name: `refs/heads/${branch}`, beforeOid: sha, afterOid: '0'.repeat(40) }] } });
}

// ---------------------------------------------------------------------------------------------
// Unified diff → commentable lines (RIGHT side) per file.
// ---------------------------------------------------------------------------------------------
export function commentableLines(diff) {
  const files = new Map();
  let current = null;
  let line = 0;
  // Lines the current hunk still has to give, from its header. Inside a hunk every line is
  // content, whatever it looks like: an added line `++ x` reads `+++ x`, like a file header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
      if (raw.startsWith('-')) { oldLeft--; continue; }
      if (!raw.startsWith('+')) oldLeft--; // context
      newLeft--;
      files.get(current)?.add(line);
      line++;
      continue;
    }
    if (raw.startsWith('+++ ')) {
      current = diffPath(raw.slice(4));
      if (current && !files.has(current)) files.set(current, new Set());
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (h) {
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      line = Number(h[2]);
      newLeft = h[3] === undefined ? 1 : Number(h[3]);
    }
  }
  return files;
}

// ---------------------------------------------------------------------------------------------
// The checkout's git configuration and hooks, as they were before the agent ran. When the agent
// runs as its own user it can write the working tree, `.git` included: whatever it put there
// (configuration that runs programs, hooks, a `commondir` pointing elsewhere) is undone before
// any git command of the job's user runs there again, the next use of the action in the same
// job included.
// ---------------------------------------------------------------------------------------------
const REDIRECTS = ['commondir', 'gitdir', 'config.worktree'];

export function snapshotGit(root, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dotGit = path.join(root, '.git');
  const st = lstat(dotGit);
  const manifest = {
    root,
    dotGit: st ? { ino: st.ino, dir: st.isDirectory(), content: st.isFile() ? fs.readFileSync(dotGit, 'utf8') : null } : null,
    configs: [],
    gitDirs: [],
  };
  configFiles(root).forEach((file, i) => {
    const copy = path.join(dir, `config-${i}`);
    fs.copyFileSync(file, copy);
    manifest.configs.push({ file, copy, mode: fs.statSync(file).mode & 0o777 });
    const gitDir = path.dirname(file);
    const hooks = path.join(gitDir, 'hooks');
    const hooksCopy = path.join(dir, `hooks-${i}`);
    const hasHooks = lstat(hooks)?.isDirectory() ?? false;
    if (hasHooks) fs.cpSync(hooks, hooksCopy, { recursive: true, verbatimSymlinks: true });
    manifest.gitDirs.push({ gitDir, hooks: hasHooks ? hooksCopy : null, present: REDIRECTS.filter((f) => fs.existsSync(path.join(gitDir, f))) });
  });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return path.join(dir, 'manifest.json');
}

/** Puts back what `snapshotGit` saved. Returns what had to be undone, for the log. */
export function restoreGit(manifestFile) {
  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const undone = [];
  const dotGit = path.join(m.root, '.git');
  const st = lstat(dotGit);
  if (m.dotGit && st && (st.ino !== m.dotGit.ino || st.isDirectory() !== m.dotGit.dir)) {
    // not the `.git` that was there: the agent's, which git must never read
    fs.rmSync(dotGit, { recursive: true, force: true });
    undone.push('.git was replaced: removed');
    if (m.dotGit.content !== null) fs.writeFileSync(dotGit, m.dotGit.content);
  } else if (m.dotGit && m.dotGit.content !== null && st?.isFile() && fs.readFileSync(dotGit, 'utf8') !== m.dotGit.content) {
    fs.writeFileSync(dotGit, m.dotGit.content);
    undone.push('.git (gitdir link) rewritten');
  }
  for (const { file, copy, mode } of m.configs) {
    const now = lstat(file);
    if (now && (!now.isFile() || fs.readFileSync(file, 'utf8') !== fs.readFileSync(copy, 'utf8'))) undone.push(path.relative(m.root, file));
    if (now && !now.isFile()) fs.rmSync(file, { recursive: true, force: true });
    if (!fs.existsSync(path.dirname(file))) continue; // (its git directory went with a replaced .git)
    fs.copyFileSync(copy, file);
    fs.chmodSync(file, mode);
  }
  for (const { gitDir, hooks, present } of m.gitDirs) {
    if (!fs.existsSync(gitDir)) continue;
    const dest = path.join(gitDir, 'hooks');
    fs.rmSync(dest, { recursive: true, force: true });
    if (hooks) fs.cpSync(hooks, dest, { recursive: true, verbatimSymlinks: true });
    for (const f of REDIRECTS) {
      if (!present.includes(f) && fs.existsSync(path.join(gitDir, f))) {
        fs.rmSync(path.join(gitDir, f), { recursive: true, force: true });
        undone.push(path.relative(m.root, path.join(gitDir, f)));
      }
    }
  }
  return undone;
}

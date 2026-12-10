// Harness installation into a versioned tools directory (cacheable with actions/cache).
//
// The version of each npm harness is pinned (versions.json), and so is every package it depends on:
// `locks/<harness>-<version>.json` is the npm lockfile of that version, with the integrity hash of
// each package, and it is installed with `npm ci`. A version without a lockfile (a
// `harness_version` other than the pinned one) is installed with `npm install`, resolved at run time.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { sanitizedEnv } from '../util.mjs';

const LOCKS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'locks');

export const HARN_ASSETS = ['harn-linux-x64', 'harn-linux-arm64', 'harn-macos-x64', 'harn-macos-arm64'];

export function harnReleaseUrl(version) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) throw new Error('harn needs a release version such as 1.0.0');
  return `https://github.com/maxgfr/harn/releases/download/v${version}`;
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Cannot download ${url} (HTTP ${response.status})`);
  return response;
}

/** Require one unambiguous SHA-256 entry for each requested release asset. */
export async function harnChecksums(version, assets = HARN_ASSETS) {
  const response = await download(`${harnReleaseUrl(version)}/checksums.txt`);
  const lines = (await response.text()).split(/\r?\n/);
  return Object.fromEntries(assets.map((asset) => {
    const entries = lines.map((line) => /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line)).filter((m) => m?.[2] === asset);
    if (entries.length !== 1) throw new Error(`Expected one SHA-256 for ${asset} in harn v${version}/checksums.txt`);
    return [asset, entries[0][1].toLowerCase()];
  }));
}

/** Verify cached binaries too. Only expose a new executable after both hashes agree. */
export async function binaryInstall({ version, toolsDir, meta, log = () => {} }) {
  const asset = `harn-${process.platform === 'darwin' ? 'macos' : process.platform}-${process.arch}`;
  if (!HARN_ASSETS.includes(asset)) throw new Error(`harn has no release binary for ${process.platform}/${process.arch}`);
  const base = harnReleaseUrl(version);
  const dir = path.join(toolsDir, `harn-${version}`);
  const bin = path.join(dir, 'harn');
  const cachedDir = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (cachedDir && !cachedDir.isDirectory()) throw new Error(`Expected a tool directory at ${dir}`);
  const pinned = version === meta.version;
  if (!pinned) log(`Unpinned harn v${version}: verifying ${asset} against release checksums.txt only`);
  const sums = await harnChecksums(version, [asset]);
  if (pinned && sums[asset] !== meta.sha256?.[asset]) throw new Error(`Pinned SHA-256 mismatch for ${asset} in checksums.txt`);
  const cached = fs.lstatSync(bin, { throwIfNoEntry: false });
  if (cached && !cached.isFile()) throw new Error(`Expected a regular binary at ${bin}`);
  const bytes = cached ? fs.readFileSync(bin) : Buffer.from(await (await download(`${base}/${asset}`)).arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== sums[asset]) throw new Error(`SHA-256 mismatch for ${asset} (harn v${version})`);
  if (cached) {
    fs.chmodSync(bin, 0o755);
    log(`Verified cached harn v${version} in ${dir}`);
  } else {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(dir, '.install-'));
    try {
      const file = path.join(tmp, 'harn');
      fs.writeFileSync(file, bytes);
      fs.chmodSync(file, 0o755);
      fs.renameSync(file, bin);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    log(`Installed verified harn v${version} from ${base}/${asset}`);
  }
  return bin;
}

// Install scripts are third-party code: they get no token.
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: sanitizedEnv(), ...opts });

export const lockFile = (id, version) => path.join(LOCKS, `${id}-${version}.json`);

/** The package.json a lockfile was made for (npm ci refuses one that does not match it). */
export function manifestOf(lock) {
  const root = lock.packages?.[''] ?? {};
  return { name: root.name ?? lock.name, private: true, dependencies: root.dependencies ?? {} };
}

export function npmInstall({ id, pkg, version, bin, toolsDir, log = () => {} }) {
  const dir = path.join(toolsDir, `${bin}-${version}`);
  const binPath = path.join(dir, 'node_modules', '.bin', bin);
  if (fs.existsSync(binPath)) {
    log(`${pkg}@${version} restored from ${dir}`);
    return binPath;
  }
  fs.mkdirSync(dir, { recursive: true });
  const locked = id && fs.existsSync(lockFile(id, version));
  if (locked) {
    const lock = JSON.parse(fs.readFileSync(lockFile(id, version), 'utf8'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifestOf(lock), null, 2));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
    log(`Installing ${pkg}@${version} and its locked dependencies`);
    run('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error', '--prefix', dir]);
  } else {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `harness-tools-${bin}`, private: true }));
    log(`Installing ${pkg}@${version} (not the pinned version: its dependencies are resolved now, not locked)`);
    run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', '--prefix', dir, `${pkg}@${version}`]);
  }
  if (!fs.existsSync(binPath)) throw new Error(`${pkg}@${version} installed but ${binPath} is missing`);
  return binPath;
}

/** Resolves `pkg@version` and its whole dependency tree into a lockfile (no install). */
export function writeLock({ id, pkg, version, tmpDir }) {
  const dir = fs.mkdtempSync(path.join(tmpDir, `lock-${id}-`));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'harness-tools', private: true }));
    run('npm', ['install', '--package-lock-only', '--save-exact', '--no-audit', '--no-fund', '--loglevel=error', `${pkg}@${version}`], { cwd: dir });
    fs.mkdirSync(LOCKS, { recursive: true });
    fs.copyFileSync(path.join(dir, 'package-lock.json'), lockFile(id, version));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return lockFile(id, version);
}

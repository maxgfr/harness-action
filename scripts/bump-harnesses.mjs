#!/usr/bin/env node
// Pin stable npm or harn binary releases after the cooldown (3 days by default).
// Update npm lockfiles and pin harn's four SHA-256 values with its version.
//   node scripts/bump-harnesses.mjs                     bump, then lock
//   node scripts/bump-harnesses.mjs --min-age-days N    cooldown of N days (or MIN_RELEASE_AGE_DAYS; 0 disables)
//   node scripts/bump-harnesses.mjs --lock              only (re)write the lockfiles of the pinned versions
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeLock, lockFile, harnChecksums } from '../src/harness/install.mjs';
import { pickVersion, minAgeDaysFrom } from './lib/pick-version.mjs';

const file = new URL('../src/harness/versions.json', import.meta.url);
const versions = JSON.parse(fs.readFileSync(file, 'utf8'));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const lockOnly = process.argv.includes('--lock');
const minAgeDays = minAgeDaysFrom(process.argv.slice(2), process.env);
const changes = [];

async function harnReleaseTimes() {
  const times = {};
  for (let page = 1; ; page++) {
    const res = await fetch(`https://api.github.com/repos/maxgfr/harn/releases?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`Cannot list harn releases (HTTP ${res.status})`);
    const releases = await res.json();
    for (const r of releases) {
      if (!r.draft && !r.prerelease && r.tag_name.startsWith('v')) times[r.tag_name.slice(1)] = r.published_at;
    }
    if (releases.length < 100) return times;
  }
}

function npmReleaseTimes(pkg) {
  // `time` keeps the dates of unpublished versions too: only the ones still listed count
  const { time, versions: listed } = JSON.parse(sh('npm', ['view', pkg, 'time', 'versions', '--json']));
  const live = new Set([].concat(listed ?? []));
  return Object.fromEntries(Object.entries(time ?? {}).filter(([v]) => live.has(v)));
}

for (const [id, meta] of Object.entries(versions)) {
  if (lockOnly) continue;
  const time = id === 'harn' ? await harnReleaseTimes() : npmReleaseTimes(meta.package);
  const picked = pickVersion(time, { minAgeDays, current: meta.version });
  if (picked) {
    if (id === 'harn') meta.sha256 = await harnChecksums(picked);
    changes.push(`${id}: ${meta.version} → ${picked} (published ${time[picked].slice(0, 10)})`);
    meta.version = picked;
  }
}
if (changes.length) fs.writeFileSync(file, JSON.stringify(versions, null, 2) + '\n');

// one lockfile per pinned version; the ones of earlier versions go
const locks = path.dirname(lockFile('x', 'y'));
const packages = Object.entries(versions).filter(([, meta]) => meta.package);
const wanted = new Set(packages.map(([id, meta]) => path.basename(lockFile(id, meta.version))));
for (const [id, meta] of packages) {
  if (lockOnly || !fs.existsSync(lockFile(id, meta.version))) writeLock({ id, pkg: meta.package, version: meta.version, tmpDir: os.tmpdir() });
}
for (const name of fs.existsSync(locks) ? fs.readdirSync(locks) : []) if (!wanted.has(name)) fs.rmSync(path.join(locks, name));

console.log(changes.length ? changes.join('\n') : `All harnesses are up to date${minAgeDays && !lockOnly ? ` (releases younger than ${minAgeDays} days are not adopted yet)` : ''}.`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `changes<<EOF\n${changes.join('\n')}\nEOF\n`);

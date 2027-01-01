// The instructions a repository carries for its agents (AGENTS.md, CLAUDE.md), for a harness that
// stops reading them once it is told to ignore the repository's own configuration.
import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../sandbox.mjs';

const NAMES = ['AGENTS.md', 'CLAUDE.md']; // the first one of a directory counts, as harnesses do

/** The directories from the root of the checkout down to `workDir` (`workDir` alone without a checkout). */
function directories(workDir) {
  const dirs = [];
  for (let d = path.resolve(workDir); ; d = path.dirname(d)) {
    dirs.unshift(d);
    if (fs.existsSync(path.join(d, '.git'))) return dirs;
    if (d === path.dirname(d)) return [path.resolve(workDir)];
  }
}

/**
 * The instruction files that apply in `workDir`, outermost first, as real paths. Prepare reads
 * them, and it holds the GitHub token: a symbolic link of the repository counts only if it leads
 * to a regular file of the checkout, outside `.git`.
 */
export function repositoryInstructions(workDir) {
  const dirs = directories(workDir);
  const root = fs.realpathSync(dirs[0]);
  const real = (file) => {
    try {
      const p = fs.realpathSync(file);
      return fs.statSync(p).isFile() && isInside(p, root) && !path.relative(root, p).split(path.sep).includes('.git') ? p : null;
    } catch { return null; }
  };
  return dirs.flatMap((dir) => NAMES.map((name) => real(path.join(dir, name))).find(Boolean) ?? []);
}

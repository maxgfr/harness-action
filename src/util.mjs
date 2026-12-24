import fs from 'node:fs';
// Small shared helpers.
export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Deep merge: objects merge recursively, everything else (arrays included) is replaced. */
export function deepMerge(base, extra) {
  if (!isPlainObject(base) || !isPlainObject(extra)) return extra === undefined ? base : extra;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  return out;
}

const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

function tomlValue(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`;
  if (isPlainObject(v)) return `{ ${Object.entries(v).map(([k, x]) => `${tomlKey(k)} = ${tomlValue(x)}`).join(', ')} }`;
  throw new Error(`Cannot encode ${typeof v} as TOML`);
}

/**
 * Serialise a JSON object to TOML. Nested objects become [tables] unless `inline` lists their
 * dotted path (e.g. "mcp_servers.harness.env"), in which case they stay inline tables.
 */
export function toToml(obj, { inline = [] } = {}) {
  const lines = [];
  const emit = (table, keys) => {
    const scalars = [];
    const tables = [];
    for (const [k, v] of Object.entries(table)) {
      if (v === undefined || v === null) continue;
      const pathKeys = [...keys, k];
      const dotted = pathKeys.join('.');
      if (isPlainObject(v) && !inline.some((re) => (re instanceof RegExp ? re.test(dotted) : re === dotted))) tables.push([v, pathKeys]);
      else scalars.push(`${tomlKey(k)} = ${tomlValue(v)}`);
    }
    if (keys.length && (scalars.length || !tables.length)) lines.push('', `[${keys.map(tomlKey).join('.')}]`);
    lines.push(...scalars);
    for (const [v, pathKeys] of tables) emit(v, pathKeys);
  };
  emit(obj, []);
  return lines.join('\n').trim() + '\n';
}

/**
 * The content of `file` if it is a regular file, else null. What the agent leaves in the state
 * directory is read this way: a symbolic link there must not make the job's user read, and then
 * publish, whatever it points to.
 */
export function readRegular(file) {
  try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null; } catch { return null; }
}

export function truncate(s, n) {
  s = String(s ?? '');
  if (s.length <= n) return s;
  // (never half an emoji: `encodeURIComponent` throws on it)
  const end = /[\uD800-\uDBFF]/.test(s.charAt(n - 1)) && /[\uDC00-\uDFFF]/.test(s.charAt(n)) ? n - 1 : n;
  return `${s.slice(0, end)}… (${s.length - end} more chars)`;
}

/** A name as git prints it: between quotes, with C escapes for bytes that are not plain ASCII. */
export function unquoteName(name) {
  if (!/^".*"$/.test(name)) return name;
  const plain = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes = [];
  for (const [part, octal, letter] of name.slice(1, -1).matchAll(/\\([0-3][0-7]{2})|\\(.)|[^\\]+/gs)) {
    if (octal) bytes.push(Buffer.from([Number.parseInt(octal, 8)]));
    else if (letter) bytes.push(plain[letter] === undefined ? Buffer.from(letter) : Buffer.from([plain[letter]]));
    else bytes.push(Buffer.from(part));
  }
  return Buffer.concat(bytes).toString('utf8');
}

/**
 * The path in a `--- ` / `+++ ` line of a git diff (what follows those four characters), without
 * its `a/` or `b/` prefix; null for /dev/null.
 */
export function diffPath(text) {
  const name = unquoteName(text.replace(/\r?$/, '').replace(/\t$/, '')); // (git ends a name with spaces with a tab)
  return name === '/dev/null' ? null : name.replace(/^[ab]\//, '');
}

/** The paths of a `diff --git ` line (what follows it), when both sides have the same name. */
export function diffHeaderPath(text) {
  const quotedName = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(text);
  if (quotedName) return diffPath(quotedName[2]);
  // `a/NAME b/NAME`: a name may hold ` b/` itself, so it is cut in the middle
  const half = (text.length - 1) / 2;
  const [left, right] = [text.slice(0, half), text.slice(half + 1)];
  return Number.isInteger(half) && diffPath(left) === diffPath(right) ? diffPath(right) : null;
}

/** Variables the agent (and third-party install scripts) must never see. */
const SECRET_ENV = /^(INPUT_.*|GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|ACTIONS_ID_TOKEN_REQUEST_URL|ACTIONS_RESULTS_URL|ACTIONS_CACHE_URL|ACTIONS_RUNTIME_URL|GITHUB_OUTPUT|GITHUB_ENV|GITHUB_PATH|GITHUB_STATE|GITHUB_STEP_SUMMARY|HARNESS_INPUTS)$/;

export function sanitizedEnv(base = process.env, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!SECRET_ENV.test(k)) env[k] = v;
  return { ...env, ...extra };
}

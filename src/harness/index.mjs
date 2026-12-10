// Harness registry + the normalised event model every adapter emits.
//
// Normalised events (one JSON object per line in the execution file):
//   { t: 'session', id }
//   { t: 'text', text }                       assistant text (a whole message, not deltas)
//   { t: 'tool', name, input }                tool call started / requested
//   { t: 'tool_result', name, output, error } tool call finished
//   { t: 'usage', input, output, cost }       incremental token usage; cost in USD when known
//   { t: 'error', message }                   harness / provider error
// Streaming adapters receive parse(event, state) with a fresh state object per process.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import opencode from './opencode.mjs';
import codex from './codex.mjs';
import pi from './pi.mjs';
import openclaw from './openclaw.mjs';
import harn from './harn.mjs';
import { harnReleaseUrl } from './install.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VERSIONS = JSON.parse(fs.readFileSync(path.join(HERE, 'versions.json'), 'utf8'));
export const MCP_SERVER = path.resolve(HERE, '..', 'mcp', 'server.mjs');

const ADAPTERS = { opencode, codex, pi, openclaw, harn };
/** The harnesses the `harness` input accepts. */
export const HARNESS_IDS = Object.keys(ADAPTERS);

/**
 * Every adapter can resume a session (`importSession` / `exportSession`, and a `sessionId` in
 * `command`): the loop and the conversations rely on it.
 */
export function getAdapter(id) {
  const a = ADAPTERS[id];
  if (!a) throw new Error(`Unknown harness "${id}" (expected one of ${HARNESS_IDS.join(', ')})`);
  return a;
}

/** @returns {{ id, adapterId, adapter, meta, version }} */
export function resolveHarness(id, requested = '') {
  const adapter = getAdapter(id);
  const meta = VERSIONS[id];
  if (id === 'harn' && requested) harnReleaseUrl(requested); // also used in the cache path
  if (id === 'opencode' && /^[01](\.|$)/.test(requested)) throw new Error(`harness_version ${requested}: only OpenCode 2 (@opencode/cli 2.x) is supported`);
  return { id, adapterId: id, adapter, meta, version: requested || meta.version };
}

/**
 * Translate the action's portable permission level into what every adapter needs.
 *   read-only — read / search only
 *   edit      — + edit and write files in the workspace; shell limited to allow_bash
 *   full      — + any shell command, network fetches
 */
export function permissionProfile(tools, allowBash = []) {
  return {
    level: tools,
    edit: tools !== 'read-only',
    bash: tools === 'full' ? 'all' : allowBash.length ? 'allowlist' : 'none',
    allowBash,
    web: tools === 'full',
  };
}

/** Accumulates normalised events into the run summary. */
export function createAccumulator() {
  const acc = { sessionId: '', texts: [], tools: 0, toolCalls: [], inputTokens: 0, outputTokens: 0, cost: 0, costKnown: false, errors: [] };
  acc.push = (ev) => {
    switch (ev.t) {
      case 'session': if (ev.id) acc.sessionId = ev.id; break;
      case 'text': if (ev.text?.trim()) acc.texts.push(ev.text); break;
      case 'tool': acc.tools++; acc.toolCalls.push(ev.name); break;
      case 'usage':
        acc.inputTokens += ev.input || 0;
        acc.outputTokens += ev.output || 0;
        if (typeof ev.cost === 'number') { acc.cost += ev.cost; acc.costKnown = true; }
        break;
      case 'error': acc.errors.push(ev.message); break;
      default: break;
    }
  };
  Object.defineProperty(acc, 'finalText', { get: () => acc.texts.at(-1) ?? '' });
  return acc;
}

export function splitArgs(str) {
  if (!str) return [];
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of str) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; has = true; }
    else if (/\s/.test(ch)) { if (cur || has) { out.push(cur); cur = ''; has = false; } }
    else cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

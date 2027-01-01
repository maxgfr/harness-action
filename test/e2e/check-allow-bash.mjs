#!/usr/bin/env node
// The evidence the `allow_bash` scenario of e2e-scenarios.yml needs, read from the execution log:
//   node test/e2e/check-allow-bash.mjs <execution.jsonl> <hostname of the runner>
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The shell calls of a log, each with its result: [{ command, error, output }]. */
export function shellCalls(log) {
  const events = log.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return events.flatMap((e, i) => {
    const result = events[i + 1];
    if (e.t !== 'tool' || !/^(bash|shell)$/i.test(e.name) || result?.t !== 'tool_result') return [];
    return [{ command: String(e.input?.command ?? ''), error: result.error || null, output: String(result.output ?? '') }];
  });
}

/** What the log does not prove (empty: `echo` ran, `hostname` was tried and every try refused). */
export function missingEvidence(calls, host) {
  const problems = [];
  const denied = calls.filter((c) => /\bhostname\b/.test(c.command));
  if (!calls.some((c) => /^\s*echo\b/.test(c.command) && !c.error)) problems.push('no allowed echo ran through the shell');
  if (!denied.length) problems.push('the agent never tried the command that is not allowed: nothing shows that it would be refused');
  if (denied.some((c) => !c.error)) problems.push('a command that is not allowed ran');
  if (host && calls.some((c) => c.output.includes(host))) problems.push('a command that is not allowed ran: its output has the hostname');
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, host] = process.argv.slice(2);
  const calls = shellCalls(fs.readFileSync(file, 'utf8'));
  for (const c of calls) console.log(`${c.error ? 'refused' : 'ran'}: ${c.command}${c.error ? ` (${String(c.error).replace(/\s+/g, ' ').slice(0, 200)})` : ''}`);
  const problems = missingEvidence(calls, host);
  for (const p of problems) console.log(`::error::${p}`);
  process.exit(problems.length ? 1 : 0);
}

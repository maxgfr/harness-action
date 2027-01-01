// Spawns the harness, normalises its output, enforces the limits of an unattended run.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createAccumulator } from './harness/index.mjs';
import { truncate, sanitizedEnv } from './util.mjs';

export { sanitizedEnv };

/** Split a byte stream on LF only (pi's JSONL may contain U+2028 inside strings). */
function lineSplitter(onLine) {
  let buf = '';
  return {
    push(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
    },
    end() { if (buf) onLine(buf); buf = ''; },
  };
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export function describe(ev) {
  switch (ev.t) {
    case 'text': return `💬 ${truncate(ev.text.replace(/\s+/g, ' '), 300)}`;
    case 'tool': return `🔧 ${oneLine(ev.name)} ${truncate(JSON.stringify(ev.input ?? {}), 200)}`;
    // (one line each: a newline in text the agent or a tool chose could start a line `::…`,
    // which the runner would read as a workflow command)
    case 'tool_result': return ev.error ? `   ✗ ${ev.name}: ${truncate(oneLine(ev.error), 200)}` : null;
    case 'error': return `❌ ${oneLine(ev.message)}`;
    case 'warning': return `⚠️  ${oneLine(ev.message)}`;
    default: return null;
  }
}

/**
 * @returns {Promise<{status, exitCode, durationMs, acc, killedReason}>}
 *   status: success | error | timeout | budget | max_steps
 */
export function runHarness({ adapter, bin, args, stdin, cwd, env, executionFile, rawFile, limits, log = (l) => process.stdout.write(l + '\n'), showFullOutput = false }) {
  return new Promise((resolve) => {
    const acc = createAccumulator();
    const started = Date.now();
    const exec = fs.openSync(executionFile, 'a');
    const raw = rawFile ? fs.openSync(rawFile, 'a') : null;
    let killedReason = null;
    let lastErrorIndex = -1;
    let eventIndex = 0;
    let lastTextIndex = -1;
    let lastToolIndex = -1;
    const parserState = {}; // what an adapter remembers from one line to the next

    // show_full_output prints what the harness prints, and the agent decides part of that. A
    // line starting with `::` would be read by the runner as a workflow command: command
    // processing is suspended for as long as raw output is on, with a token the agent cannot know.
    const rawGuard = showFullOutput ? crypto.randomBytes(16).toString('hex') : null;
    if (rawGuard) log(`::stop-commands::${rawGuard}`);

    // Its own process group: a limit must stop what the harness started too (an MCP server, a
    // tool). One that keeps the output open would hold this promise after the harness is gone.
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const signalAll = (signal) => { try { process.kill(-child.pid, signal); } catch { child.kill(signal); } };

    const kill = (reason) => {
      if (killedReason) return;
      killedReason = reason;
      log(`⛔ stopping the harness: ${reason}`);
      signalAll('SIGTERM');
      setTimeout(() => signalAll('SIGKILL'), 10_000).unref();
    };

    const emit = (ev) => {
      fs.writeSync(exec, JSON.stringify({ ...ev, at: Date.now() - started }) + '\n');
      acc.push(ev);
      eventIndex++;
      if (ev.t === 'error') lastErrorIndex = eventIndex;
      if (ev.t === 'text') lastTextIndex = eventIndex;
      if (ev.t === 'tool' || ev.t === 'tool_result') lastToolIndex = eventIndex;
      if (!showFullOutput) { const d = describe(ev); if (d) log(d); }
      if (limits.maxSteps && acc.tools > limits.maxSteps) kill(`more than ${limits.maxSteps} tool calls (max_steps)`);
      if (limits.budgetUsd && acc.costKnown && acc.cost > limits.budgetUsd) kill(`cost $${acc.cost.toFixed(4)} exceeds budget_usd $${limits.budgetUsd}`);
    };

    let stdoutAll = '';
    const lines = lineSplitter((line) => {
      if (raw) fs.writeSync(raw, line + '\n');
      if (showFullOutput) log(line);
      if (!adapter.streaming) { stdoutAll += line + '\n'; return; }
      if (!line.trim().startsWith('{')) return;
      let obj;
      try { obj = JSON.parse(line); } catch { return; }
      let events;
      try { events = adapter.parse(obj, parserState); } catch { return; } // an event of a shape the adapter does not know
      for (const ev of events) emit(ev);
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => lines.push(c));
    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => {
      stderrTail = (stderrTail + c).slice(-8000);
      if (showFullOutput) process.stderr.write(c);
    });

    // A harness that exits before it has read its prompt closes the pipe under us (EPIPE). The
    // exit code and stderr say what happened; an unhandled stream error would kill this process
    // before it can report them.
    child.stdin.on('error', () => {});
    if (stdin != null) child.stdin.end(stdin); else child.stdin.end();

    const timer = setTimeout(() => kill(`timeout after ${limits.timeoutMinutes} min (timeout_minutes)`), limits.timeoutMinutes * 60_000);
    timer.unref();

    child.on('error', (err) => {
      emit({ t: 'error', message: `cannot start ${bin}: ${err.message}` });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      lines.end();
      if (!adapter.streaming) {
        // (a parser that throws here would leave this promise pending for ever)
        let events;
        try { events = adapter.parseAll(stdoutAll); } catch (err) { events = [{ t: 'error', message: `cannot read the output of ${adapter.id}: ${err.message}` }]; }
        for (const ev of events) emit(ev);
        if (limits.budgetUsd && acc.costKnown && acc.cost > limits.budgetUsd && !killedReason) killedReason = `cost $${acc.cost.toFixed(4)} exceeds budget_usd $${limits.budgetUsd}`;
      }
      const exitCode = code ?? (signal ? 128 : 1);
      const exitDetail = `${adapter.id} exited with code ${exitCode}${stderrTail ? `: ${truncate(stderrTail.trim().split('\n').slice(-5).join(' | '), 600)}` : ''}`;
      // A non-zero exit AFTER a finished turn (a final message, no error since) is reported but
      // does not fail the run: the work is done (seen with OpenCode 2 after failed tool calls).
      // A turn is finished when its message is the last thing the agent did: text followed by
      // more tool calls is a remark made on the way, and a process that died on a signal (out of
      // memory, killed) did not finish anything.
      const finishedTurn = Boolean(acc.finalText) && lastErrorIndex < lastTextIndex && lastToolIndex < lastTextIndex;
      const benignExit = exitCode !== 0 && !signal && !killedReason && adapter.streaming && finishedTurn && !acc.errors.length;
      if (benignExit) emit({ t: 'warning', message: `${exitDetail} after finishing its turn; the result is kept` });
      else if (exitCode !== 0 && !acc.errors.length && !killedReason) emit({ t: 'error', message: exitDetail });
      // Nothing at all came out of it: no answer and no tool call is not a finished task. (Tool
      // calls without a last message are: the result may be what they did.)
      else if (exitCode === 0 && !acc.finalText && !acc.tools && !acc.errors.length && !killedReason) emit({ t: 'error', message: `${exitDetail}, without an answer or a tool call` });
      // A provider error the harness recovered from (a retry that produced an answer) is not fatal.
      const fatalError = lastErrorIndex > lastTextIndex;
      let status = 'success';
      if (killedReason) status = /timeout/.test(killedReason) ? 'timeout' : /budget/.test(killedReason) ? 'budget' : 'max_steps';
      else if ((exitCode !== 0 && !benignExit) || fatalError || (!acc.finalText && acc.errors.length)) status = 'error';
      fs.closeSync(exec);
      if (raw) fs.closeSync(raw);
      if (rawGuard) log(`::${rawGuard}::`);
      resolve({ status, exitCode, durationMs: Date.now() - started, acc, killedReason });
    });
  });
}

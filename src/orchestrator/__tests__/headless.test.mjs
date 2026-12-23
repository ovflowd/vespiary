import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseClaudeLine } from '#providers/claude/parser.mjs';
import { parseCodexLine } from '#providers/codex/parser.mjs';
import { parseOpencodeLine } from '#providers/opencode/parser.mjs';

import { runHeadlessTurn } from '../headless.mjs';

/** @param {string} line */
const parseLine = line => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/**
 * @param {string} script
 * @param {{ timeoutMs?: number, signal?: AbortSignal, prompt?: string }}
 * [options]
 */
function turn(script, options = {}) {
  return runHeadlessTurn({
    invocation: {
      command: process.execPath,
      args: ['-e', script],
      env: { PATH: process.env.PATH ?? '' },
      stdin: 'prompt',
    },
    parseLine,
    cwd: process.cwd(),
    prompt: options.prompt ?? 'hello',
    timeoutMs: options.timeoutMs ?? 20_000,
    signal: options.signal,
  });
}

describe('headless turns', () => {
  it('collects the session id, text, tools, usage and ignores lines that are not events', async () => {
    const result = await turn(`
      let input = "";
      process.stdin.on("data", (c) => { input += c; });
      process.stdin.on("end", () => {
        console.log("not json");
        console.log(JSON.stringify({ type: "session", sessionId: "s-1" }));
        console.log(JSON.stringify({ type: "text", text: "got " + input }));
        console.log(JSON.stringify({ type: "usage", usage: { scope: "partial", id: "m1", entries: [{ model: "a", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null }] } }));
        console.log(JSON.stringify({ type: "usage", usage: { scope: "partial", id: "m1", entries: [{ model: "a", inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null }] } }));
        console.log(JSON.stringify({ type: "tool", name: "reply" }));
      });
    `);
    assert.equal(result.exitCode, 0);
    assert.equal(result.error, null);
    assert.equal(result.sessionId, 's-1');
    assert.equal(result.text, 'got hello\n[tool reply]');
    assert.equal(result.usage.length, 1);
    assert.equal(
      result.usage[0]?.inputTokens,
      3,
      'repeated partial reports with one id count once'
    );
  });

  it('requires a final event even when the child exits successfully', async () => {
    for (const { parse, event, completed } of [
      {
        parse: parseClaudeLine,
        event: { type: 'result', subtype: 'success' },
        completed: true,
      },
      {
        parse: parseCodexLine,
        event: { type: 'turn.completed' },
        completed: true,
      },
      {
        parse: parseOpencodeLine,
        event: { type: 'step_finish', part: { reason: 'stop' } },
        completed: true,
      },
      {
        parse: parseOpencodeLine,
        event: { type: 'step_finish', part: { reason: 'tool-calls' } },
        completed: false,
      },
    ]) {
      const result = await runHeadlessTurn({
        invocation: {
          command: process.execPath,
          args: ['-e', 'process.stdin.pipe(process.stdout)'],
          env: {},
          stdin: 'prompt',
        },
        parseLine: parse,
        cwd: process.cwd(),
        prompt: JSON.stringify(event),
        timeoutMs: 20_000,
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.completed, completed, JSON.stringify(event));
    }
  });

  it('keeps an explicit error even if a success follows it', async () => {
    const result = await turn(`
      console.log(JSON.stringify({ type: "error", message: "" }));
      console.log(JSON.stringify({ type: "result", text: "done" }));
    `);
    assert.equal(result.completed, false);
    assert.ok(result.error);
  });

  it('reports an error result, a non-zero exit with its last stderr line, and a missing command', async () => {
    const errored = await turn(
      `console.log(JSON.stringify({ type: "result", isError: true, text: "rate limited" }))`
    );
    assert.equal(errored.error, 'rate limited');
    const crashed = await turn(
      `process.stderr.write("first\\nlogin required\\n"); process.exit(2)`
    );
    assert.equal(crashed.exitCode, 2);
    assert.equal(crashed.error, 'login required');
    const internal = await turn(
      'process.stderr.write("helper failed"); process.exit(127)'
    );
    assert.equal(internal.error, 'helper failed');
    for (const isolated of process.platform === 'win32'
      ? [false]
      : [false, true]) {
      const missing = await runHeadlessTurn({
        invocation: {
          command: '/nonexistent/agent',
          args: [],
          env: {},
          stdin: 'ignore',
        },
        isolated,
        parseLine,
        cwd: process.cwd(),
        prompt: '',
        timeoutMs: 5000,
      });
      assert.match(
        String(missing.error),
        /\/nonexistent\/agent isn't installed on/
      );
    }
  });

  it('gives the group no write access, and gets its arguments as they are', async t => {
    if (process.platform === 'win32') {
      t.skip('umask');
      return;
    }
    const own = process.umask(0o007);
    t.after(() => process.umask(own));
    const argument = '$(id); "a" \'b\' *';
    const result = await runHeadlessTurn({
      invocation: {
        command: process.execPath,
        args: [
          '-e',
          `process.stderr.write(process.umask().toString(8) + ' ' + process.env.NODE_DISABLE_COMPILE_CACHE + ' ' + process.argv[1]); process.exit(1)`,
          argument,
        ],
        env: {},
        stdin: 'ignore',
      },
      isolated: true,
      parseLine,
      cwd: process.cwd(),
      prompt: '',
      timeoutMs: 20_000,
    });
    assert.equal(result.error, `27 1 ${argument}`);
  });

  it('suppresses echoed prompt data on a broken pipe and SIGTERM', async () => {
    const result = await turn(
      `
      process.stdin.once('data', chunk => {
        process.stderr.write(chunk.subarray(0, 13), () => process.kill(process.pid, 'SIGTERM'));
      });
    `,
      { prompt: `secret-canary${'x'.repeat(4 * 1024 * 1024)}` }
    );
    assert.match(
      String(result.error),
      /^prompt delivery failed: (EPIPE|ECONNRESET) \(SIGTERM\)$/
    );
  });

  it('kills a turn that times out or is aborted', async () => {
    const slow = 'setTimeout(() => {}, 60_000)';
    const timedOut = await turn(slow, { timeoutMs: 200 });
    assert.match(String(timedOut.error), /timed out/);
    const aborted = await turn(slow, { signal: AbortSignal.timeout(100) });
    assert.equal(aborted.error, 'turn aborted');
  });
});

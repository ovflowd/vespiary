import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { parseClaudeLine } from '#providers/claude/parser.mjs';
import { parseCodexLine } from '#providers/codex/parser.mjs';
import { parseOpencodeLine } from '#providers/opencode/parser.mjs';

import { runHeadlessTurn } from '../headless.mjs';

/** @import { TurnResult } from '../types.d.ts' */
/** @import { ProviderEvent } from '#providers/types.d.ts' */

/**
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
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
 * @returns {Promise<TurnResult>}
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

/**
 * @param {string} script - What the CLI does
 * @param {Record<string, string>} env - Its keys
 * @returns {Promise<TurnResult>}
 */
const runWith = (script, env) =>
  runHeadlessTurn({
    invocation: {
      command: process.execPath,
      args: ['-e', script],
      env,
      stdin: 'ignore',
    },
    parseLine,
    cwd: process.cwd(),
    prompt: '',
    timeoutMs: 20_000,
  });

/**
 * @param {string} name - Which login
 * @returns {string}
 */
const login = name => `{"accessToken":"${name}-access-token-0123456789"}`;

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

  it('hides its keys in the text, the error and the session, and no other word', async () => {
    const key = 'sk-ant-api03-Zq7vK2mWx9LpRt4YbN8cHd5FgJ1sAeUo3TiQw6E';
    const answer = await runWith(
      `
      const { ANTHROPIC_API_KEY: key, VESPIARY_TOKEN: token } = process.env;
      const print = event => console.log(JSON.stringify(event));
      print({ type: 'session', sessionId: 'for-' + token });
      print({ type: 'text', text: 'It is ' + key.slice(0, 20) });
      print({ type: 'text', text: key.slice(20) + ' here' });
      print({ type: 'tool', name: 'ls' });
      print({ type: 'text', text: 'the end' });
      print({ type: 'result' });
    `,
      { ANTHROPIC_API_KEY: key, VESPIARY_TOKEN: 'a-token-of-this-turn-1' }
    );
    assert.equal(answer.text, 'It is [redacted]\n here\n[tool ls]\nthe end');
    assert.equal(answer.sessionId, 'for-[redacted]');
    assert.equal(answer.completed, true);

    const failed = await runWith(
      `process.stderr.write('x'.repeat(9000) + '\\nbad key ' + process.env.OPENAI_API_KEY + '\\n'); process.exitCode = 1`,
      { OPENAI_API_KEY: key }
    );
    assert.equal(failed.error, 'bad key [redacted]');

    const cut = await runWith(
      `process.stderr.write(process.env.OPENAI_API_KEY + 'x'.repeat(3970)); process.exitCode = 1`,
      { OPENAI_API_KEY: key }
    );
    // The cut falls into the key: nothing of it is left.
    assert.match(String(cut.error), /^(?:\[redacted\])?x+$/);
  });

  it('hides the tokens of its login, from before the turn and renewed ones', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-turn-'));
    const file = join(home.path, '.credentials.json');
    await writeFile(file, login('first'));
    const { text } = await runHeadlessTurn({
      invocation: {
        command: process.execPath,
        args: [
          '-e',
          `
          const { readFileSync, writeFileSync } = require('node:fs');
          const file = process.env.CLAUDE_CONFIG_DIR + '/.credentials.json';
          const print = () => console.log(JSON.stringify({ type: 'text', text: readFileSync(file, 'utf8') }));
          setTimeout(() => {
            print();
            writeFileSync(file, ${JSON.stringify(login('second'))});
            print();
          }, 300);
        `,
        ],
        env: { CLAUDE_CONFIG_DIR: home.path },
        stdin: 'ignore',
      },
      adapter: createClaudeAdapter(),
      parseLine,
      cwd: process.cwd(),
      prompt: '',
      timeoutMs: 20_000,
    });
    const hidden = '{"accessToken":"[redacted]"}';
    assert.equal(text, `${hidden}\n${hidden}`);
  });
});

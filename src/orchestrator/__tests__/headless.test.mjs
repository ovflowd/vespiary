import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { isProcessAlive, procSupported } from '#core/proc.mjs';
import { listProcesses } from '#core/process-tree.mjs';
import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { parseClaudeLine } from '#providers/claude/parser.mjs';
import { parseCodexLine } from '#providers/codex/parser.mjs';
import { parseGrokLine } from '#providers/grok/parser.mjs';
import { parseOpencodeLine } from '#providers/opencode/parser.mjs';
import { requiresProc } from '#test/host.mjs';
import { waitUntil } from '#test/wait.mjs';

import { KILL_GRACE_MS, OUTPUT_GRACE_MS } from '../constants.mjs';
import { HeadlessConsole } from '../headless-console.mjs';
import { runHeadlessTurn } from '../headless.mjs';
import { cliWithCommand } from './fixtures/leftover.mjs';

/** @import { TestContext } from 'node:test' */

/** @import { TurnResult } from '../types.d.ts' */
/** @import { ProviderEvent } from '#providers/types.d.ts' */
/** @import { ProcStat } from '../../executor/wrapper-types.d.ts' */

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
 * Starts a turn whose CLI started a command. Only the timers that decide when
 * to escalate and when to give up are mocked.
 *
 * @param {TestContext} t
 * @param {string} script - The CLI, which prints the command's pid as text
 * @returns {Promise<{ pid: any; result: Promise<TurnResult>; exited: Promise<any>; stop: () => void; }>} The process id, the turn's result and its exit.
 */
const turnWithCommand = async (t, script) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const abort = new AbortController();
  const started = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const result = runHeadlessTurn({
    invocation: {
      command: process.execPath,
      args: ['-e', script],
      env: {},
      stdin: 'ignore',
    },
    spawn(command, args, spawnOptions) {
      const child = spawn(command, args, spawnOptions);
      child.once('exit', exited.resolve);
      return child;
    },
    parseLine(line) {
      const event = parseLine(line);
      if (event?.type === 'text') {
        started.resolve(Number(event.text));
      }
      return event;
    },
    cwd: process.cwd(),
    prompt: '',
    timeoutMs: 60_000,
    signal: abort.signal,
  });
  const pid = await started.promise;
  t.after(async () => {
    const alive = await isProcessAlive(pid, null);
    if (alive) {
      process.kill(pid, 'SIGKILL');
    }
  });

  return { pid, result, exited: exited.promise, stop: () => abort.abort() };
};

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

const skipZombie = await requiresProc();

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

  it('joins the chunks of a Grok reply, apart from tool calls, other replies and whole messages', async () => {
    const result = await runHeadlessTurn({
      invocation: {
        command: process.execPath,
        args: ['-e', 'process.stdin.pipe(process.stdout)'],
        env: {},
        stdin: 'prompt',
      },
      parseLine: parseGrokLine,
      cwd: process.cwd(),
      prompt: [
        { type: 'text', data: 'Check' },
        { type: 'text', data: 'ing.' },
        { type: 'tool_call', toolName: 'reply' },
        { type: 'text', data: 'Sho' },
        { type: 'thought', data: 'hm' },
        { type: 'text', data: 'uld I land it?' },
        // A background task that ends starts another reply in the same run.
        { type: 'usage', usage: { input_tokens: 1, output_tokens: 1 } },
        { type: 'text', data: 'And this?' },
        // Grok through OpenCode sends whole messages.
        { type: 'text', part: { text: 'One.' } },
        { type: 'text', part: { text: 'Two.' } },
        { type: 'text', data: 'Thr' },
        { type: 'text', data: 'ee.' },
        { type: 'end', stopReason: 'end_turn', sessionId: 'g-1' },
      ]
        .map(event => JSON.stringify(event))
        .join('\n'),
      timeoutMs: 20_000,
    });
    assert.equal(result.completed, true);
    assert.equal(
      result.text,
      'Checking.\n[tool reply]\nShould I land it?\nAnd this?\nOne.\nTwo.\nThree.'
    );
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

  it('masks the error like the console: options with a secret and control sequences', async () => {
    const reason = 'cannot run --password hunter42 \x1b]0;title\x07\x1b[2Jhere';
    for (const script of [
      `process.stderr.write(${JSON.stringify(reason)}); process.exit(1)`,
      `console.log(${JSON.stringify(JSON.stringify({ type: 'error', message: reason }))})`,
    ]) {
      const result = await turn(script);
      assert.equal(result.error, 'cannot run --password [redacted] here');
    }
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

  for (const output of /** @type {const} */ (['ignore', 'inherit'])) {
    it(
      `leaves no process when a command of a stopped turn ignores SIGTERM (stdout: ${output})`,
      { timeout: 15_000 },
      async t => {
        const run = await turnWithCommand(t, cliWithCommand({ output }));
        run.stop();
        await run.exited;
        const outlived = await isProcessAlive(run.pid, null);
        assert.equal(outlived, true, 'the command outlives the CLI');
        t.mock.timers.tick(KILL_GRACE_MS);
        const result = await run.result;
        const alive = await isProcessAlive(run.pid, null);
        assert.equal(alive, false, 'the command is gone when the turn ends');
        assert.equal(result.error, 'turn aborted');
        assert.equal(result.leftover, false);
      }
    );
  }

  it(
    'ends a stopped turn whose output is held from outside its process group',
    { timeout: 15_000 },
    async t => {
      const run = await turnWithCommand(
        t,
        cliWithCommand({ output: 'inherit', detached: true })
      );
      run.stop();
      await run.exited;
      t.mock.timers.tick(KILL_GRACE_MS);
      t.mock.timers.tick(OUTPUT_GRACE_MS);
      const result = await run.result;
      assert.equal(result.error, 'turn aborted');
      assert.equal(result.leftover, true);
    }
  );

  it(
    'ends the turn of a CLI that exits while its command holds the output',
    { timeout: 15_000 },
    async t => {
      const run = await turnWithCommand(
        t,
        cliWithCommand({ output: 'inherit', exits: true })
      );
      await run.exited;
      t.mock.timers.tick(OUTPUT_GRACE_MS);
      const result = await run.result;
      assert.equal(result.completed, true);
      assert.equal(result.error, null);
      assert.equal(result.text, String(run.pid));
      assert.equal(result.leftover, true);
      const alive = await isProcessAlive(run.pid, null);
      assert.equal(alive, true, 'nobody stopped the command');
    }
  );

  it(
    'still kills the command when the stop comes after the CLI exited',
    { timeout: 15_000 },
    async t => {
      const run = await turnWithCommand(
        t,
        cliWithCommand({ output: 'inherit', exits: true })
      );
      await run.exited;
      run.stop();
      t.mock.timers.tick(OUTPUT_GRACE_MS);
      t.mock.timers.tick(KILL_GRACE_MS - OUTPUT_GRACE_MS);
      const result = await run.result;
      assert.equal(result.leftover, false);
      const alive = await isProcessAlive(run.pid, null);
      assert.equal(alive, false);
    }
  );

  it(
    'ends a stopped turn when a command survives SIGKILL',
    { timeout: 15_000 },
    async t => {
      const run = await turnWithCommand(t, cliWithCommand());
      const { kill } = process;
      const mock = t.mock.method(
        process,
        'kill',
        (/** @type {number} */ pid, /** @type {NodeJS.Signals} */ signal) =>
          signal === 'SIGKILL' || kill.call(process, pid, signal)
      );
      run.stop();
      await run.exited;
      t.mock.timers.tick(KILL_GRACE_MS);
      t.mock.timers.tick(OUTPUT_GRACE_MS);
      const result = await run.result;
      mock.mock.restore();
      assert.equal(result.leftover, true);
    }
  );

  it(
    'ends a stopped turn at once when only a zombie is left in its group',
    { timeout: 15_000, skip: skipZombie },
    async t => {
      const supported = await procSupported();
      if (!supported) {
        t.skip('requires /proc to expose PIDs from the test process namespace');
        return;
      }

      // The shell starts a command in the group, then leaves the group itself
      // and never reaps that command, as a container without an init.
      const run = await turnWithCommand(
        t,
        `const { pid } = require('node:child_process').spawn(
          'sh',
          ['-c', 'sleep 30 & exec setsid sleep 30'],
          { stdio: 'ignore' }
        );
        console.log(JSON.stringify({ type: 'text', text: String(pid) }));
        setTimeout(() => process.exit(), 30_000);`
      );
      /**
       * Finds the command the shell left behind.
       *
       * @returns {Promise<ProcStat | undefined>} The process, if it is still there.
       */
      const command = async () => {
        const processes = await listProcesses();
        const shell = processes.find(item => item.pid === run.pid);
        return shell?.pgrp === run.pid
          ? processes.find(item => item.ppid === run.pid)
          : undefined;
      };
      await waitUntil(command, { what: 'the shell to leave the group' });
      run.stop();
      const result = await run.result;
      assert.equal(result.leftover, false);
      const zombie = await command();
      assert.equal(zombie?.state, 'Z', 'nobody reaped the command');
    }
  );

  it(
    'signals the process group of the CLI it started, never a reused pid',
    { timeout: 15_000 },
    async t => {
      /** @type {[number, unknown][]} */
      const signals = [];
      t.mock.method(
        process,
        'kill',
        (/** @type {number} */ pid, /** @type {unknown} */ signal) => {
          if (signal !== 0) {
            signals.push([pid, signal]);
          } else if (pid < 0 && signals.length > 0) {
            throw new Error('the group is gone');
          }
          return true;
        }
      );
      for (const { pid, exitCode, expected } of [
        { pid: 4242, exitCode: null, expected: [[-4242, 'SIGTERM']] },
        // Reaped, and a process has its pid: that is someone else's.
        { pid: 4242, exitCode: 0, expected: [] },
        // The CLI could not start.
        { pid: undefined, exitCode: null, expected: [] },
      ]) {
        const child = new ChildProcess();
        Object.defineProperty(child, 'pid', { value: pid });
        Object.assign(child, { exitCode });
        const result = runHeadlessTurn({
          invocation: { command: 'cli', args: [], env: {}, stdin: 'ignore' },
          spawn: () => child,
          parseLine,
          cwd: process.cwd(),
          prompt: '',
          timeoutMs: 60_000,
          signal: AbortSignal.abort(),
        });
        child.emit('close', 0, null);
        await result;
        assert.deepEqual(signals.splice(0), expected);
      }
    }
  );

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

  it('hides its keys on the console too, while the turn runs and after', async () => {
    // No pattern knows this one: only the turn's own environment gives it away.
    const key = 'Zq7vK2mWx9LpRt4YbN8cHd5FgJ1sAeUo3TiQw6E';
    const shown = new HeadlessConsole();
    /** @type {string[]} */
    const live = [];
    await runHeadlessTurn({
      invocation: {
        command: process.execPath,
        args: [
          '-e',
          `
          const print = text => console.log(JSON.stringify({ type: 'text', text }));
          print('It is ' + process.env.OPENAI_API_KEY);
          setTimeout(() => print('the end'), 300);
        `,
        ],
        env: { OPENAI_API_KEY: key },
        stdin: 'ignore',
      },
      parseLine(line) {
        // The lines before this one are on the console by now.
        live.push(shown.text());
        return parseLine(line);
      },
      cwd: process.cwd(),
      prompt: '',
      timeoutMs: 20_000,
      console: shown,
    });
    assert.deepEqual(live, ['', 'It is [redacted]']);
    assert.equal(shown.text(), 'It is [redacted]\nthe end');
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

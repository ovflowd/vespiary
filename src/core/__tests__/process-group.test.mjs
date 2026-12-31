import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { endCommands, execGroup } from '../process-group.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ChildProcess, ChildProcessByStdio } from 'node:child_process' */
/** @import { Readable } from 'node:stream' */

const modulePath = fileURLToPath(new URL('../process.mjs', import.meta.url));
const groupPath = fileURLToPath(
  new URL('../process-group.mjs', import.meta.url)
);

/**
 * Starts a process that gives its commands groups, as the daemon does. It has
 * `runCommand` and `endCommands`.
 *
 * @param {string} source - What it does
 * @returns {ChildProcessByStdio<null, Readable, null>}
 * The process
 */
const startAsDaemon = source =>
  spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runCommand } from ${JSON.stringify(modulePath)};
       import * as groups from ${JSON.stringify(groupPath)};
       groups.leadGroups();
       ${source}`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );

/**
 * Runs `runCommand` in such a process.
 *
 * @param {string} script - A shell script to run
 * @param {Record<string, unknown>} options - Of `runCommand`, and `abortMs`
 * to cancel it after that long
 * @returns {Promise<any>} The result
 */
const runAsDaemon = async (script, { abortMs, ...options }) => {
  const child = startAsDaemon(`
    const signal = ${abortMs ? `AbortSignal.timeout(${abortMs})` : 'undefined'};
    const result = await runCommand('/bin/sh', ['-c', ${JSON.stringify(script)}], { ...${JSON.stringify(options)}, signal });
    process.stdout.write(JSON.stringify(result));
  `);
  let output = '';
  child.stdout.on('data', data => {
    output += data;
  });
  await once(child, 'close');

  return JSON.parse(output);
};

/**
 * Whether a process still runs; one that only waits to be reaped does not.
 *
 * @param {number} pid - Its id
 * @returns {boolean} True while it does
 */
const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * @param {TestContext} t - The test
 * @returns {Promise<{ file: string, pids: () => Promise<number[]> }>} Where a
 * script writes the ids of what it started, and a read of them
 */
const pidFile = async t => {
  const dir = await tempDirectory('vsp-group-');
  t.after(() => dir.remove());
  const file = join(dir.path, 'pids');

  return {
    file,
    async pids() {
      const text = await readFile(file, 'utf8');
      const pids = text.split(/\s+/).map(Number).filter(Boolean);
      t.after(() => {
        for (const pid of pids.filter(isRunning)) {
          process.kill(pid, 'SIGKILL');
        }
      });

      return pids;
    },
  };
};

/**
 * A script whose child ignores SIGTERM and sleeps.
 *
 * @param {string} file - Where the two ids go
 * @returns {string} The script
 */
const stubborn = file =>
  `(trap '' TERM; exec sleep 60) & echo $$ $! > '${file}'; wait`;

/**
 * @param {number[]} pids - Processes that have to end
 * @returns {Promise<void>} Settles once every process is gone.
 */
const gone = pids =>
  waitUntil(() => !pids.some(isRunning), {
    what: 'the processes to end',
    timeoutMs: 1000,
  });

/** @param {ChildProcess} child - A process to wait for */
const exited = async child => {
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, 'exit');
  }
};

describe(
  'the time limit of runCommand',
  { skip: process.platform === 'win32' && 'no process groups on Windows' },
  () => {
    it('ends what the command started, also what ignores SIGTERM', async t => {
      const { file, pids } = await pidFile(t);
      const result = await runAsDaemon(stubborn(file), { timeoutMs: 500 });
      const started = await pids();
      assert.equal(started.length, 2);
      await gone(started);
      assert.deepEqual(result, {
        code: null,
        stdout: '',
        stderr: '',
        error: 'timed out after 500 ms',
        errorCode: 'ETIMEDOUT',
      });
    });

    it('ends what a command that has ended left behind', async t => {
      const { file, pids } = await pidFile(t);
      const script = `(sleep 60 & echo $! > '${file}'); echo done`;
      const result = await runAsDaemon(script, { timeoutMs: 500 });
      const started = await pids();
      await gone(started);
      // As before: it succeeded, and only its output was held open.
      assert.deepEqual(result, { code: 0, stdout: 'done\n', stderr: '' });
    });

    for (const [what, inside] of /** @type {const} */ ([
      ['ended with its command', ''],
      ['ended before the limit', `start(['0.3'], {});`],
    ])) {
      it(`signals no group that ${what}: its id may be another's by then`, async t => {
        const { file, pids } = await pidFile(t);
        // A process outside the group holds the output open until the limit.
        const command = `
          const { spawn } = require('node:child_process');
          const start = (args, options) => {
            const child = spawn('sleep', args, { ...options, stdio: 'inherit' });
            child.unref();
            return child.pid;
          };
          ${inside}
          const pid = start(['60'], { detached: true });
          require('node:fs').writeFileSync(${JSON.stringify(file)}, String(pid));
        `;
        const child = startAsDaemon(`
          const { kill } = process;
          const sent = [];
          let reused = false;
          process.kill = (pid, signal) => {
            if (signal !== 0) {
              sent.push([pid, signal]);
            }
            return (reused && pid > 0) || kill.call(process, pid, signal);
          };
          setTimeout(() => { reused = true; }, 1000);
          const result = await runCommand(process.execPath, ['-e', ${JSON.stringify(command)}], { timeoutMs: 1500 });
          process.stdout.write(JSON.stringify({ sent, code: result.code }));
        `);
        let output = '';
        child.stdout.on('data', data => {
          output += data;
        });
        await once(child, 'close');
        await pids();
        assert.deepEqual(JSON.parse(output), { sent: [], code: 0 });
      });
    }

    it('ends the group of a command that is cancelled', async t => {
      const { file, pids } = await pidFile(t);
      const result = await runAsDaemon(stubborn(file), { abortMs: 500 });
      const started = await pids();
      await gone(started);
      assert.equal(result.errorCode, 'ABORT_ERR');
      assert.equal(result.error, 'The operation was aborted');
    });

    it('leaves a command that ends in time as it was', async () => {
      const said = 'cat; echo err >&2; exit 3';
      const ended = await runAsDaemon(said, {
        input: 'in\u00e9',
        timeoutMs: 5000,
      });
      assert.deepEqual(ended, { code: 3, stdout: 'in\u00e9', stderr: 'err\n' });
      const killed = await runAsDaemon('kill -KILL $$', {});
      assert.equal(killed.error, 'terminated by SIGKILL');
      assert.equal(killed.errorCode, 'EUNKNOWN');
      const big = await runAsDaemon('head -c 17000000 /dev/zero', {});
      assert.equal(big.errorCode, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
      assert.equal(big.error, 'stdout maxBuffer length exceeded');
      assert.equal(big.stdout.length, 16 * 1024 * 1024);
    });
  }
);

/**
 * Runs a command in a process that then ends.
 *
 * @param {TestContext} t - The test
 * @param {{ script: (file: string) => string, options?: object, after?: string, platform?: string }} input
 * - The command and its options, what the process does once it runs, and
 * the platform it takes itself to be on
 * @returns {Promise<{ child: ReturnType<typeof startAsDaemon>, started: number[] }>}
 * The process, and what the command started
 */
const runIn = async (t, { script, options = {}, after = '', platform }) => {
  const { file, pids } = await pidFile(t);
  const child = startAsDaemon(`
    import { statSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform ?? process.platform)} });
    void runCommand('/bin/sh', ['-c', ${JSON.stringify(script(file))}], ${JSON.stringify(options)});
    // A shell makes the file before it writes the ids.
    while (!statSync(${JSON.stringify(file)}, { throwIfNoEntry: false })?.size) {
      await sleep(20);
    }
    ${after}
  `);
  t.after(() => child.kill('SIGKILL'));
  /** @type {number[]} */
  let started = [];
  await waitUntil(
    async () => {
      try {
        started = await pids();
      } catch {
        return false;
      }

      return started.length > 0;
    },
    { what: 'the command to start' }
  );

  return { child, started };
};

/**
 * @param {string} file - Where its id goes
 * @returns {string} The shell script.
 */
const patient = file => `echo $$ > '${file}'; exec sleep 60`;

describe(
  'a process that ends while its commands run',
  { skip: process.platform === 'win32' && 'no process groups on Windows' },
  () => {
    it('kills what it was still waiting for', async t => {
      const { child, started } = await runIn(t, {
        script: stubborn,
        options: { timeoutMs: 300 },
        after: 'await sleep(600); process.exit(0);',
      });
      await once(child, 'close');
      await gone(started);
    });

    it('ends them at its exit on macOS, and leaves them on Linux', async t => {
      const after = 'process.exit(0);';
      const mac = await runIn(t, {
        script: patient,
        after,
        platform: 'darwin',
      });
      const linux = await runIn(t, {
        script: patient,
        after,
        platform: 'linux',
      });
      await Promise.all([mac, linux].map(({ child }) => exited(child)));
      await gone(mac.started);
      assert.ok(linux.started.every(isRunning));
    });

    it('can end them all, and waits until they have', async t => {
      // Wait for the descendant to ignore SIGTERM before starting shutdown.
      const script = `(trap '' TERM; exec /bin/sh -c 'echo "$$"; exec sleep 60') & wait`;
      const child = execGroup(
        '/bin/sh',
        ['-c', script],
        {
          env: { PATH: process.env.PATH },
          timeout: 0,
          encoding: 'utf8',
          maxBuffer: 1024,
          windowsHide: true,
          signal: t.signal,
        },
        () => {}
      );
      t.after(endCommands);
      assert.ok(child.pid);
      assert.ok(child.stdout);
      const lines = createInterface({ input: child.stdout });
      const { value } = await lines[Symbol.asyncIterator]().next();
      lines.close();
      const descendant = Number(value);
      assert.ok(
        Number.isInteger(descendant) && descendant > 1,
        'expected a ready child PID'
      );
      assert.ok(isRunning(descendant));

      await endCommands();
      await exited(child);
      await gone([child.pid, descendant]);
    });
  }
);

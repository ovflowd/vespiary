import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createPaths } from '#core/paths.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { socketPath } from '#test/socket.mjs';
import { waitUntil } from '#test/wait.mjs';

import { JOB_NICE, LAUNCH_FILE } from '../constants.mjs';
import { requestAgent } from '../isolation.mjs';
import { launchWrapper } from '../launcher.mjs';
import { poolGroup } from '../pool/cgroup.mjs';
import { runExecWrapper } from '../wrapper.mjs';
import { spawnLauncher } from './fixtures/agent-launcher.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';

/** @import { ExecutorRuntime } from '../types.d.ts' */

const WRAPPER_ENTRY = fileURLToPath(
  import.meta.resolve('#test/wrapper-entry.mjs')
);
/** The agent unit's command, without what only the CLI is for. */
const LAUNCHER = [CLI_ENTRY, 'exec-wrapper', '--socket'];
const env = { PATH: process.env.PATH ?? '' };
// The suite itself may run at a lower priority, which its children inherit.
const own = os.getPriority();
const expected = String(Math.max(own, JOB_NICE));

/**
 * Writes the launch of a job that notes its nice value.
 *
 * @param {string} home - Vespiary's home
 * @param {'agent' | 'checks'} jobId - The job, named for what it runs
 * @returns {Promise<string[]>} The files with the values
 */
const writeLaunch = async (home, jobId) => {
  const files = createPaths(home).job(jobId);
  const setup = join(home, `${jobId}-setup`);
  const run = join(home, `${jobId}-run`);
  const note = ['-c', 'nice > "$1"', 'sh', run];
  await mkdir(files.scratch, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: '/bin/sh',
    args: jobId === 'agent' ? note : [],
    ...(jobId === 'checks' && { checks: [['/bin/sh', ...note]] }),
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 20_000,
    setup: { command: `nice > '${setup}'`, env: [], timeoutMs: 20_000 },
  });

  return [setup, run];
};

/**
 * Starts the agent launcher as its socket unit does, once per connection.
 *
 * @param {string} home - Vespiary's home
 * @param {string[]} args - What node runs
 * @param {AsyncDisposableStack} stack - Closes the socket
 * @returns {Promise<string>} The socket
 */
const listen = async (home, args, stack) => {
  const socket = socketPath(home, 'launch.sock');
  const server = createServer(connection => {
    const child = spawnLauncher(connection, args, 'inherit', {
      env: { ...env, VESPIARY_HOME: home },
    });
    child.once('spawn', () => connection.destroy());
  });
  stack.defer(() => void server.close());
  server.listen(socket);
  await once(server, 'listening');

  return socket;
};

/**
 * @type {Record<string, (home: string, jobId: string, stack: AsyncDisposableStack) => Promise<unknown>>}
 */
const LAUNCHERS = {
  detached: (home, jobId) =>
    launchWrapper({
      launcher: 'detached',
      jobId,
      argv: [process.execPath, WRAPPER_ENTRY, jobId, home],
      env,
      cwd: home,
      logFile: join(home, 'wrapper.log'),
    }),
  isolated: async (home, jobId, stack) => {
    const socket = await listen(home, LAUNCHER, stack);

    return requestAgent(socket, { op: 'launch', jobId, env });
  },
};

for (const [launcher, launch] of Object.entries(LAUNCHERS)) {
  for (const jobId of /** @type {const} */ (['agent', 'checks'])) {
    it(`lowers the priority of the setup and the ${jobId} of a job, not of the daemon (${launcher})`, async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-nice-'));
      await using stack = new AsyncDisposableStack();
      const home = dir.path;
      const notes = await writeLaunch(home, jobId);
      await launch(home, jobId, stack);
      await waitUntil(() => pathExists(createPaths(home).job(jobId).status));
      for (const note of notes) {
        const nice = await readFile(note, 'utf8');
        assert.equal(nice.trim(), expected, note);
      }
      assert.equal(os.getPriority(), own);
    });
  }
}

it('runs a job whose priority nobody may change', async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-nice-'));
  const [, run = ''] = await writeLaunch(dir.path, 'agent');
  restoreBuiltinsAfter(t);
  t.mock.method(os, 'getPriority', () => 0);
  const refused = t.mock.method(os, 'setPriority', () => {
    throw new Error('EACCES');
  });
  syncBuiltinESMExports();
  const code = await runExecWrapper({ home: dir.path, jobId: 'agent', env });
  assert.equal(code, 0);
  assert.equal(refused.mock.callCount(), 1);
  const nice = await readFile(run, 'utf8');
  assert.equal(nice.trim(), String(own));
});

for (const refused of [false, true]) {
  it(`gives the jobs of a user service ${refused ? 'their memory pool where the manager refuses a CPU weight' : 'a low CPU weight'}`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-weight-'));
    const log = join(dir.path, 'calls');
    await writeFile(
      join(dir.path, 'systemctl'),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *CPUWeight*) exit ${refused ? 1 : 0} ;;
  *ControlGroup*) echo /vespiary-test-pool ;;
esac
`,
      { mode: 0o700 }
    );
    const runtime = /** @type {ExecutorRuntime} */ (
      /** @type {unknown} */ ({
        isolated: false,
        flags: { systemd: true },
        baseEnv: { PATH: dir.path },
        ctx: { clock: { now: () => 0 } },
      })
    );
    const path = await poolGroup(runtime, 1024, 'systemd');
    assert.equal(path, '/sys/fs/cgroup/vespiary-test-pool');
    const calls = await readFile(log, 'utf8');
    assert.match(
      calls,
      /^--user set-property --runtime vespiary\.slice CPUWeight=10$/m
    );
  });
}

it('answers the daemon before it loads the wrapper or the commands of the CLI', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-answer-'));
  await using stack = new AsyncDisposableStack();
  const log = join(dir.path, 'loaded');
  const preload = `import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, next) {
    appendFileSync(${JSON.stringify(log)}, url + '\\n');
    return next(url, context);
  },
});`;
  const socket = await listen(
    dir.path,
    ['--import', `data:text/javascript,${encodeURIComponent(preload)}`].concat(
      LAUNCHER
    ),
    stack
  );
  const reply = await requestAgent(socket, { op: 'probe' });
  assert.equal(reply.uid, process.getuid?.() ?? null);
  const loaded = await readFile(log, 'utf8');
  assert.match(loaded, /\/executor\/isolation\.mjs$/m);
  assert.doesNotMatch(
    loaded,
    /\/executor\/wrapper\.mjs$|\/src\/cli\/|commander/m
  );
});

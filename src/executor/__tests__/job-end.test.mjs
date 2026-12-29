/** @import { Job as JobType } from '#services/types.d.ts' */
/** @import { JobGroups, Executor } from '../types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
} from 'node:fs';
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { accountHome } from '#providers/accounts.mjs';
import {
  waitForStateRemoval,
  createExecutorHarness,
  createSourceRepo,
  fakeJobGroups,
  git,
  isAlive,
  waitForState as waitForJobState,
} from '#test/executor.mjs';
import { requiresProc, useFixtureUmask } from '#test/host.mjs';
import { socketPath } from '#test/socket.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil as waitFor } from '#test/wait.mjs';

import { ACCOUNT_DIR, LAUNCH_FILE, SETUP_TIMEOUT_MS } from '../constants.mjs';
import { groupPaths, groupRuns, jobGroups, killGroup } from '../job-group.mjs';
import { observeJobs } from '../pool/observe.mjs';
import { agentRequestSchema } from '../schemas.mjs';
import { stateFile } from '../state.mjs';
import { spawnLauncher, LAUNCHER_ENTRY } from './fixtures/agent-launcher.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';
import { claudeLogin } from './fixtures/logins.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ExecutorOptions, PidInfo } from '../types.d.ts' */

const LEAVING_AGENT = join(import.meta.dirname, 'fixtures/leaving-agent.mjs');

/** Longer than the monitor and the wait need to look again several times. */
const SETTLE_MS = 1500;

/** Every job here starts half a dozen processes, one after the other. */
const PATIENCE_MS = 60_000;

/**
 * @param {() => unknown} condition - What must come true
 * @param {string} what - It in words
 * @returns {Promise<void>}
 */
const waitUntil = (condition, what) =>
  waitFor(condition, { what, timeoutMs: PATIENCE_MS });

/**
 * @param {Services} services - Where the job is
 * @param {string} id - The job
 * @param {string[]} states - What it must reach
 * @returns {Promise<JobType>}
 */
const waitForState = (services, id, states) =>
  waitForJobState(services, id, states, PATIENCE_MS);

/**
 * @param {string} file - Where a fixture wrote a pid
 * @returns {Promise<number>} The pid, or 0 before it did
 */
const pidIn = async file => {
  const text = await readFile(file, 'utf8').catch(() => '0');

  return Number(text);
};

/**
 * An executor with the agent launcher, whose jobs leave a process running.
 *
 * @param {TestContext} t - Ends what the test started
 * @param {object} [options] - What differs
 * @param {number} [options.slots] - How many jobs run at once
 * @param {string} [options.groups] - A real control group for the units
 * @param {boolean} [options.cli] - Start the wrapper with the real command
 * @param {(home: string) => string} [options.setupCommand] - The project's
 * @returns {Promise<{ h: ExecutorHarness; journal: string; pidfile: string; left: JobGroups; launches: () => number; start(options?: ExecutorOptions): Promise<Executor>; enqueue: (title: string, extra?: object) => Promise<JobType>; leftPid(): Promise<number>; }>}
 */
const isolated = async (
  t,
  { slots = 1, groups, cli = false, setupCommand } = {}
) => {
  const h = await createExecutorHarness({
    isolated: true,
    maxConcurrentJobs: slots,
  });
  await h.services.settings.update('swarm', { memory: { pressureAvg10: 100 } });
  const socket = socketPath(h.paths.home, 'launch.sock');
  const journal = join(h.paths.home, 'journal');
  let launches = 0;
  const groupArgs = groups ? [groups] : [];
  const launcher = cli
    ? [CLI_ENTRY, 'exec-wrapper', '--socket', '--home', h.paths.home]
    : [LAUNCHER_ENTRY, h.paths.home, ...groupArgs];
  const server = createServer(connection => {
    launches += 1;
    const log = openSync(journal, 'a');
    const child = spawnLauncher(connection, launcher, log, { detached: true });
    closeSync(log);
    child.once('spawn', () => connection.destroy());
    child.unref();
  });
  server.listen(socket);
  await once(server, 'listening');
  const source = await createSourceRepo();
  h.track(source);
  await h.services.settings.update('providers', {
    claude: { command: LEAVING_AGENT },
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
    ...(setupCommand && { setupCommand: setupCommand(h.paths.home) }),
  });
  const pidfile = join(h.paths.home, 'left.pid');
  const umask = process.umask(0o007);
  const uid = process.getuid?.() ?? 0;
  /** @type {number | undefined} */
  let leaving;
  // Only the first job leaves a process.
  const left = fakeJobGroups(async wrapper => {
    leaving ??= wrapper;
    const pid = await pidIn(pidfile);

    return pid && leaving === wrapper ? [pid] : [];
  });
  /**
   * @param {ExecutorOptions} [options] - What differs from the harness
   * @returns {Executor}
   */
  const create = options =>
    h.executor({ isolation: { socket, uid }, jobGroups: left, ...options });
  /** @type {ReturnType<typeof create>[]} */
  const executors = [];
  t.after(async () => {
    const pid = await pidIn(pidfile);
    if (pid && isAlive(pid)) {
      process.kill(pid, 'SIGKILL');
    }
    for (const executor of executors) {
      await executor.stop();
    }
    server.close();
    process.umask(umask);
    await h.cleanup();
  });

  return {
    h,
    journal,
    pidfile,
    left,
    /**
     * How often the daemon asked the launcher for anything.
     * @returns {number}
     */
    launches: () => launches,
    /**
     * @param {ExecutorOptions} [options] - What differs from the harness
     * @returns {Promise<Executor>}
     */
    async start(options) {
      const executor = create(options);
      executors.push(executor);
      await executor.start();

      return executor;
    },
    /**
     * @param {string} title - The job's
     * @param {object} [extra] - More of the request
     * @returns {Promise<JobType>}
     */
    enqueue: (title, extra) =>
      h.services.queue.enqueue(
        {
          project: 'demo',
          title,
          prompt: 'x',
          provider: 'claude',
          maxAttempts: 1,
          ...extra,
        },
        { by: 'test' }
      ),
    /**
     * The process the job left, once it runs.
     * @returns {Promise<number>}
     */
    async leftPid() {
      await waitUntil(() => pathExists(pidfile), 'the job to leave a process');

      const pid = await pidIn(pidfile);

      return pid;
    },
  };
};

/**
 * Asserts that the daemon neither saved nor removed anything of a job.
 *
 * @param {Awaited<ReturnType<typeof isolated>>['h']} h - The harness
 * @param {string} id - The job
 */
const assertUntouched = async (h, id) => {
  const commits = git(h.paths.worktree('demo', id), [
    'rev-list',
    '--count',
    'HEAD',
  ]);
  assert.equal(commits, '1', 'its checkout has no commit of the daemon');
  const scratch = await pathExists(h.paths.job(id).scratch);
  assert.equal(scratch, true, 'its scratch folder is there');
  const state = await pathExists(stateFile(h.paths, id));
  assert.equal(state, true, 'the daemon still tracks it');
};

/**
 * @param {string} group - What the launcher is asked to end
 * @returns {boolean}
 */
const accepted = group =>
  agentRequestSchema.safeParse({ op: 'endJob', group }).success;

/**
 * Writes the files that tell a job's result, without its wrapper.
 *
 * @param {Awaited<ReturnType<typeof isolated>>['h']} h - The harness
 * @param {string} id - The job
 */
const writeResult = async (h, id) => {
  const files = h.paths.job(id);
  const text = await readFile(join(files.dir, LAUNCH_FILE), 'utf8');
  const { attempt } = JSON.parse(text);
  await writeFile(files.result, 'APPROVED');
  await writeFile(
    files.status,
    JSON.stringify({
      attempt,
      exitCode: 0,
      signal: null,
      reason: 'exit',
      error: null,
      isError: false,
      sessionId: null,
      resultText: 'APPROVED',
      usage: [],
      gatePassed: true,
      mergeReport: ['ok'],
      startedAt: 0,
      finishedAt: 0,
    })
  );
};

/**
 * Waits until the agent of a job runs.
 *
 * @param {Awaited<ReturnType<typeof isolated>>['h']} h - The harness
 * @param {string} id - The job
 * @returns {Promise<PidInfo>} The job's pid file
 */
const agentOf = async (h, id) => {
  /** @type {PidInfo | null} */
  let info = null;
  await waitUntil(async () => {
    info = await readJson(h.paths.job(id).pidfile, null);

    return Boolean(info?.agentPid);
  }, "the agent's pid");

  return /** @type {PidInfo} */ (/** @type {unknown} */ (info));
};

/**
 * Waits until the wrapper of a job has exited, and long enough for a daemon to
 * go on that knows of nothing else.
 *
 * @param {Awaited<ReturnType<typeof isolated>>['h']} h - The harness
 * @param {string} id - The job
 */
const afterWrapper = async (h, id) => {
  const text = await readFile(h.paths.job(id).pidfile, 'utf8');
  const { pid } = JSON.parse(text);
  await waitUntil(() => !isAlive(pid), 'the wrapper to exit');
  await sleep(SETTLE_MS);
};

const procSkip = await requiresProc();

/**
 * Signs in an account for the jobs.
 *
 * @param {Awaited<ReturnType<typeof isolated>>['h']} h - The harness
 * @returns {Promise<{ own: string, now: number }>} Its login file and the time
 */
const signIn = async h => {
  const account = await reviewedAccount(h.services, {
    provider: 'claude',
    label: 'login',
    authKind: 'cli_login',
  });
  const now = h.clock.now();
  const own = join(accountHome(h.paths.home, account.id), '.credentials.json');
  await mkdir(dirname(own), { recursive: true, mode: 0o700 });
  await writeFile(own, claudeLogin('first', { now }));

  return { own, now };
};

/** @import {ExecutorHarness} from '#test/types.d.ts' */
/** @import {AddressInfo, Socket, Server} from 'node:net' */
/** Release the launcher resources in the order this suite requires.
 * @param {TestContext} t - Owning test
 * @param {ExecutorHarness} h - Harness
 * @param {Server} launcher - Launcher
 */
const cleanupLaunch = (t, h, launcher) => {
  t.after(async () => {
    launcher.close();
    await h.cleanup();
  });
};
describe('the end of an isolated job', { skip: procSkip }, () => {
  useFixtureUmask();

  it('waits for the last process of a job that wrote a status itself', async t => {
    const { h, pidfile, start, enqueue, leftPid } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({
      LEAVE_PIDFILE: pidfile,
      LEAVE_STATUS: '1',
      FAKE_AGENT_PAUSE_FILE: pause,
    });
    const job = await enqueue('says it is done');
    await start();
    const pid = await leftPid();
    await sleep(SETTLE_MS);
    const running = await h.services.jobs.get(job.id);
    assert.equal(running.state, 'running');
    await assertUntouched(h, job.id);

    // The wrapper writes the real status and exits, but one process stays.
    await rm(pause);
    await afterWrapper(h, job.id);
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'running');
    await assertUntouched(h, job.id);

    process.kill(pid, 'SIGKILL');
    await waitForState(h.services, job.id, ['succeeded', 'failed']);
    await waitForStateRemoval(stateFile(h.paths, job.id), {
      what: 'the job to be cleaned up',
      timeoutMs: PATIENCE_MS,
    });
  });

  it('saves the work of a job once a process it left in the background is gone', async t => {
    const { h, pidfile, start, enqueue, leftPid } = await isolated(t);
    await h.agentEnv({ LEAVE_PIDFILE: pidfile });
    const job = await enqueue('leaves a server running');
    await start();
    const pid = await leftPid();
    await afterWrapper(h, job.id);
    await assertUntouched(h, job.id);

    process.kill(pid, 'SIGKILL');
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
    ]);
    assert.equal(done.state, 'succeeded', String(done.error));
    assert.equal(done.metadata.commits, 1, 'what it wrote until then');
  });

  it('goes on waiting after a restart of the daemon', async t => {
    const { h, pidfile, start, enqueue, leftPid } = await isolated(t);
    await h.agentEnv({ LEAVE_PIDFILE: pidfile, LEAVE_STATUS: '1' });
    const job = await enqueue('survives the daemon');
    const first = await start();
    const pid = await leftPid();
    await afterWrapper(h, job.id);
    await first.stop();
    // The job may write in its folder while no daemon runs.
    await writeFile(
      h.paths.job(job.id).pidfile,
      JSON.stringify({ pid: 999_999, startTime: 1 })
    );
    await start();
    await sleep(SETTLE_MS);
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'running');
    await assertUntouched(h, job.id);

    process.kill(pid, 'SIGKILL');
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
    ]);
    assert.equal(done.state, 'succeeded', String(done.error));
  });

  it('keeps the slot and the files of a cancelled job until its processes are gone', async t => {
    const { h, pidfile, start, enqueue, leftPid } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({
      LEAVE_PIDFILE: pidfile,
      FAKE_AGENT_PAUSE_FILE: pause,
    });
    const job = await enqueue('cancelled');
    const executor = await start();
    const pid = await leftPid();
    await h.agentEnv({ LEAVE_PIDFILE: '', FAKE_AGENT_PAUSE_FILE: '' });
    const next = await enqueue('next');
    await h.services.queue.cancel(job.id, { by: 'test' });
    await afterWrapper(h, job.id);
    await assertUntouched(h, job.id);
    const status = await executor.status();
    assert.deepEqual(
      status.jobs.map(entry => entry.id),
      [job.id]
    );

    process.kill(pid, 'SIGKILL');
    await waitForState(h.services, next.id, ['succeeded']);
    const kept = await pathExists(stateFile(h.paths, job.id));
    assert.equal(kept, false);
  });

  it('tells the owner once about a job that cannot be ended, and runs the others', async t => {
    const { h, pidfile, start, enqueue, leftPid } = await isolated(t, {
      slots: 2,
    });
    await h.agentEnv({ LEAVE_PIDFILE: pidfile, LEAVE_STATUS: '1' });
    const job = await enqueue('refuses to end');
    await start({ endGraceMs: 300 });
    const pid = await leftPid();
    await h.agentEnv({ LEAVE_PIDFILE: '' });
    /**
     * Alerts about the job.
     * @returns {VespiaryEvent[]}
     */
    const alerts = () =>
      h.eventsOf('alert').filter(event => event.data.jobId === job.id);
    await waitUntil(() => alerts().length > 0, 'the alert');
    const other = await enqueue('of somebody else');
    await waitForState(h.services, other.id, ['succeeded']);
    // Several more tries to kill it.
    await sleep(3 * SETTLE_MS);
    assert.equal(alerts().length, 1);
    const [{ data }] = alerts();
    assert.equal(data.level, 'error');
    assert.match(
      String(data.text),
      /cannot be killed.*its work is not saved.*systemctl kill --signal=KILL 'vespiary-agent@\d+\.service'/
    );
    await assertUntouched(h, job.id);
    const { tokenId } = await readJson(stateFile(h.paths, job.id), {});
    const token = await h.store.get(
      'SELECT revoked FROM api_tokens WHERE id = ?',
      [tokenId]
    );
    assert.equal(Number(token?.revoked), 1, 'its token is worth nothing');

    process.kill(pid, 'SIGKILL');
    await waitForState(h.services, job.id, ['succeeded', 'failed']);
  });

  it('takes the wrapper from the launcher, whatever the pid file says', async t => {
    const { h, start, enqueue } = await isolated(t, {
      setupCommand: home => `"${process.execPath}" "${home}/setup.cjs"`,
    });
    await writeFile(
      join(h.paths.home, 'setup.cjs'),
      `const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
      if (!existsSync(__dirname + '/named')) {
        const dir = __dirname + '/jobs/' + process.env.VESPIARY_JOB_ID;
        const { pid, attempt } = JSON.parse(readFileSync(dir + '/pid'));
        writeFileSync(dir + '/new', JSON.stringify({ pid: 1, startTime: null, attempt }));
        renameSync(dir + '/new', dir + '/pid');
        writeFileSync(__dirname + '/named', '');
        setTimeout(() => process.kill(pid, 'SIGKILL'), 500);
      }`
    );
    const job = await enqueue('names another process');
    await start();
    await waitUntil(
      () => pathExists(join(h.paths.home, 'named')),
      'the pid file to be replaced'
    );
    const next = await enqueue('next');
    const done = await waitForState(h.services, job.id, ['failed', 'parked']);
    assert.notEqual(done.error, null);
    await waitForState(h.services, next.id, ['succeeded']);
  });

  it('takes the result of a review only from its own wrapper', async t => {
    const { h, start, enqueue } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('review', { mode: 'ro', kind: 'review' });
    const first = await start();
    await agentOf(h, job.id);
    await writeResult(h, job.id);
    await sleep(SETTLE_MS);
    const running = await h.services.jobs.get(job.id);
    assert.equal(running.state, 'running');

    // The daemon knows its wrapper after a restart too.
    await first.stop();
    await start();
    await sleep(SETTLE_MS);
    await rm(pause);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
    ]);
    assert.equal(done.state, 'succeeded', String(done.error));
    assert.equal(done.resultSummary, 'Done: all good.');
    assert.equal(done.metadata.gatePassed, false);

    await writeResult(h, job.id);
    const read = await h.services.jobs.readResult(job.id);
    assert.equal(read, 'Done: all good.');
    const alerts = h.eventsOf('alert').map(event => event.data.text);
    assert.equal(alerts.length, 1);
    assert.match(
      String(alerts[0]),
      /other than its own wrapper wrote a result/
    );
  });

  it('takes no result for a job whose wrapper was killed', async t => {
    const { h, start, enqueue } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('review', { mode: 'ro', kind: 'review' });
    await start();
    const { pid } = await agentOf(h, job.id);
    await writeResult(h, job.id);
    process.kill(pid, 'SIGKILL');
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.notEqual(done.state, 'succeeded');
    assert.equal(done.resultSummary, null);
    assert.match(
      String(done.error),
      /status\.json did not come from the job's own wrapper/
    );
  });

  it('keeps the debugger of the processes that tell a result closed', async t => {
    const { h, journal, start, enqueue } = await isolated(t, { cli: true });
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('review', { mode: 'ro', kind: 'review' });
    await start();
    const { pid, agentPid } = await agentOf(h, job.id);
    const { output, stderr } = h.paths.job(job.id);
    // The signal ends any process that Node.js has not started up in yet. The
    // agent's output tells that its group leader is past that.
    await waitUntil(async () => {
      const text = await readFile(output, 'utf8').catch(() => '');

      return text !== '';
    }, 'the agent to write something');
    process.kill(pid, 'SIGUSR1');
    process.kill(Number(agentPid), 'SIGUSR1');
    await sleep(SETTLE_MS);
    for (const log of [journal, stderr]) {
      const text = await readFile(log, 'utf8');
      // Node.js says the second where another debugger has the port.
      assert.doesNotMatch(text, /Debugger listening|Starting inspector/);
    }
    await rm(pause);
    await waitForState(h.services, job.id, ['succeeded']);
  });

  for (const { kind, mode, state } of [
    { kind: 'review', mode: 'ro', state: 'failed' },
    { kind: 'agent', mode: 'rw', state: 'succeeded' },
  ]) {
    it(`finishes a ${kind} job an older daemon started without trusting its word`, async t => {
      const { h, start, enqueue } = await isolated(t);
      await h.services.settings.update('mergeQueue', { checks: [['true']] });
      const pause = join(h.paths.home, 'pause');
      await writeFile(pause, '');
      await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
      const job = await enqueue('from before the update', { kind, mode });
      const first = await start();
      await agentOf(h, job.id);
      await first.stop();
      const saved = stateFile(h.paths, job.id);
      const { statusKey, wrapper, ...older } = await readJson(saved, {});
      assert.ok(statusKey && wrapper);
      await writeFile(saved, JSON.stringify(older));

      await start();
      await rm(pause);
      const done = await waitForState(h.services, job.id, [
        'succeeded',
        'failed',
        'parked',
      ]);
      assert.equal(done.state === 'succeeded', state === 'succeeded');
      assert.notEqual(done.metadata.gatePassed, true);
      if (kind === 'review') {
        assert.match(String(done.error), /started before Vespiary was updated/);
      }
      assert.equal(h.eventsOf('alert').length, 0);
    });
  }

  it('frees the slot of an older job whose pid file names no wrapper', async t => {
    const { h, start, enqueue } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('names PID 1');
    const first = await start();
    const { pid, attempt } = await agentOf(h, job.id);
    await first.stop();
    process.kill(pid, 'SIGKILL');
    const saved = stateFile(h.paths, job.id);
    const {
      statusKey: _key,
      wrapper: _wrapper,
      ...older
    } = await readJson(saved, {});
    await writeFile(saved, JSON.stringify(older));
    await writeFile(
      h.paths.job(job.id).pidfile,
      JSON.stringify({ pid: 1, startTime: null, agentPid: 1, attempt })
    );
    await rm(pause);
    const next = await enqueue('next');
    await start({
      jobGroups: {
        ...fakeJobGroups(),
        groupOf: async named =>
          named === 1
            ? '/sys/fs/cgroup/init.scope'
            : `/sys/fs/cgroup/made-up.slice/vespiary-agent@${named}.service`,
      },
    });
    await waitForState(h.services, next.id, ['succeeded']);
    const done = await h.services.jobs.get(job.id);
    assert.notEqual(done.state, 'running');
  });

  it('believes no pid file of a job it launched itself', async t => {
    const { h, start, enqueue } = await isolated(t, { slots: 2 });
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('names the wrapper of another job');
    h.clock.advance(1);
    const other = await enqueue('the other job');
    const first = await start();
    const own = await agentOf(h, job.id);
    const named = await agentOf(h, other.id);
    await first.stop();
    // The daemon died before it had stored the group of the first job.
    process.kill(own.pid, 'SIGKILL');
    const saved = stateFile(h.paths, job.id);
    const { wrapper: _wrapper, ...state } = await readJson(saved, {});
    await writeFile(saved, JSON.stringify(state));
    await writeFile(
      h.paths.job(job.id).pidfile,
      JSON.stringify({ ...named, attempt: own.attempt })
    );

    await start();
    await waitForState(h.services, job.id, ['failed', 'parked']);
    const running = await h.services.jobs.get(other.id);
    assert.equal(running.state, 'running');
    await rm(pause);
    await waitForState(h.services, other.id, ['succeeded']);
  });

  it('tells the owner at each start about an agent unit of an earlier release', async t => {
    const { h, start } = await isolated(t);
    /**
     * Alerts about the unit.
     * @returns {VespiaryEvent[]}
     */
    const alerts = () =>
      h.eventsOf('alert').filter(event => event.data.kind === 'agent_unit');
    const custom = join(h.paths.home, 'elsewhere.yaml');
    for (const [current, count, configFile] of /** @type {const} */ ([
      [true, 0, h.paths.config],
      [null, 0, h.paths.config],
      [false, 1, h.paths.config],
      [false, 2, custom],
    ])) {
      h.ctx.config.configFile = configFile;
      const executor = await start({ protectsWrappers: async () => current });
      await executor.stop();
      assert.equal(alerts().length, count, String(current));
    }
    assert.match(String(alerts()[0].data.text), /0\.3\.0-rc\.5 or earlier/);
    // The command writes the daemon's unit too: without its config file, the
    // next start would open another database.
    const restart = ' && systemctl restart vespiary';
    const [usual, other] = alerts().map(({ data }) => {
      const command = String(data.text).replace(
        /^.* as root: (.*)\. If you .*$/,
        '$1'
      );
      assert.ok(command.endsWith(restart), command);

      return command.slice(0, -restart.length);
    });
    assert.match(usual, /^vespiary install service --systemd-system /);
    assert.ok(usual.endsWith(` --home ${h.paths.home}`), usual);
    assert.equal(other, `${usual} --config ${custom}`);
  });

  it("tells the owner once that jobs can listen on the daemon's port, and once when they no longer can", async t => {
    if (process.getuid?.() === 0) {
      t.skip('root may take every port');
      return;
    }
    const { h, start } = await isolated(t);
    const { eventsLog, nodes } = h.services;
    const daemon = createServer().listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    t.after(() => daemon.close());
    const { port } = /** @type {AddressInfo} */ (daemon.address());
    const kinds = () => h.eventsOf('alert').map(({ data }) => data.kind);
    /**
     * @param {string} url - Where the daemon listens
     * @returns {Promise<unknown[]>}
     */
    const startsAt = async url => {
      const { hostname: host, port: number } = new URL(url);
      h.ctx.config = {
        ...h.ctx.config,
        listen: { ...h.ctx.config.listen, host, port: Number(number) },
      };
      h.ctx.url = () => url;
      await nodes.register({
        id: h.nodeId,
        name: 'box',
        role: 'member',
        version: '1',
      });
      const executor = await start();
      await executor.stop();
      await eventsLog.sweepAlerts();
      const open = await eventsLog.recent({ alerts: 'open' });

      return open.map(({ data }) => data.alertTitle);
    };

    for (const count of [1, 2, 3]) {
      const open = await startsAt(`http://127.0.0.1:${port}`);
      assert.deepEqual(open, ["Jobs can listen on the dashboard's port"]);
      assert.deepEqual(kinds(), ['agent_port'], `start ${count}`);
    }
    const [{ data }] = h.eventsOf('alert');
    assert.match(String(data.text), /Avoid http:\/\/localhost:/);
    assert.match(
      String(data.text),
      /where systemd supports SocketBindDeny=.*as root: vespiary install service /
    );
    assert.match(String(data.text), /Ubuntu 24\.04.*use the tunnel or proxy/);
    assert.ok(
      String(data.text).includes(`ssh -L ${port}:127.0.0.1:${port} `),
      String(data.text)
    );
    assert.ok(
      String(data.text).includes(`ss -ltnp 'sport = :${port}'`),
      String(data.text)
    );

    // The system refuses this one to every user but root, as the unit's rule
    // refuses the daemon's.
    for (const count of [1, 2]) {
      const open = await startsAt('http://127.0.0.1:1');
      assert.deepEqual(open, []);
      assert.deepEqual(
        kinds(),
        ['agent_port', 'agent_port_closed'],
        `start ${count}`
      );
    }
    // Only a new unit was asked, and a job keeps a port that it has.
    const closed = h.eventsOf('alert').at(-1);
    assert.match(String(closed?.data.text), /^New jobs on /);
    assert.match(String(closed?.data.text), /already listens there keeps the/);
    assert.match(String(closed?.data.text), /Docker for jobs was not checked/);
  });

  it("names the port in the alert's commands, also HTTP's own", async t => {
    const h = await createExecutorHarness();
    const uid = process.getuid?.() ?? 0;
    const reply = { pid: process.pid, startTime: null, uid, refused: false };
    const launcher = createServer(connection => {
      connection.on('error', () => {});
      connection.once('data', () =>
        connection.end(`${JSON.stringify(reply)}\n`)
      );
    });
    const socket = socketPath(h.paths.home, 'launch.sock');
    launcher.listen(socket);
    await once(launcher, 'listening');
    cleanupLaunch(t, h, launcher);
    h.ctx.url = () => 'http://127.0.0.1:80';
    h.ctx.config = {
      ...h.ctx.config,
      listen: { ...h.ctx.config.listen, port: 80 },
    };
    const executor = h.executor({ isolation: { socket, uid } });
    await executor.start();
    await executor.stop();
    const [{ data }] = h.eventsOf('alert');
    const text = String(data.text);
    assert.match(text, /'sport = :80', where 127\.0\.0\.1:80 is the daemon's/);
    assert.match(text, /ssh -L 80:127\.0\.0\.1:80 /);
  });

  it('starts without waiting for what the agent unit says about the port', async t => {
    const h = await createExecutorHarness();
    /** @type {PromiseWithResolvers<Socket>} */
    const { promise, resolve } = Promise.withResolvers();
    const uid = process.getuid?.() ?? 0;
    const launcher = createServer(connection => {
      connection.on('error', () => {});
      connection.once('data', line => {
        const { op } = JSON.parse(String(line));
        if (op === 'port') {
          resolve(connection);
        } else {
          const reply = { pid: process.pid, startTime: null, uid };
          connection.end(`${JSON.stringify(reply)}\n`);
        }
      });
    });
    const socket = socketPath(h.paths.home, 'launch.sock');
    launcher.listen(socket);
    await once(launcher, 'listening');
    h.ctx.url = () => 'http://127.0.0.1:7700';
    h.ctx.config = {
      ...h.ctx.config,
      listen: { ...h.ctx.config.listen, port: 7700 },
    };
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, launcher);
    await executor.start();
    const question = await promise;
    assert.equal(question.destroyed, false);
    question.destroy();
    await executor.stop();
    assert.deepEqual(h.eventsOf('alert'), []);
  });

  it('asks nobody about the port without an agent user, where the daemon has all addresses, or for a random one', async t => {
    const h = await createExecutorHarness();
    let asked = 0;
    const launcher = createServer(connection => {
      asked += 1;
      connection.destroy();
    });
    const socket = socketPath(h.paths.home, 'launch.sock');
    launcher.listen(socket);
    await once(launcher, 'listening');
    cleanupLaunch(t, h, launcher);
    h.ctx.url = () => 'http://127.0.0.1:7700';
    const plain = h.executor();
    await plain.start();
    await plain.stop();
    assert.equal(asked, 0);

    const isolation = { socket, uid: process.getuid?.() ?? 0 };
    for (const [index, listen] of [
      { host: '::', port: 7700 },
      { host: '127.0.0.1', port: 0 },
    ].entries()) {
      h.ctx.config = {
        ...h.ctx.config,
        listen: { ...h.ctx.config.listen, ...listen },
      };
      const executor = h.executor({ isolation });
      await executor.start();
      await executor.stop();
      // Only who the launcher runs as.
      assert.equal(asked, index + 1, listen.host);
    }
    assert.deepEqual(h.eventsOf('alert'), []);
  });

  it('does not call a job unkillable while the kernel still counts a killed process', async t => {
    const { h, pidfile, left, launches, start, enqueue, leftPid } =
      await isolated(t);
    await h.agentEnv({ LEAVE_PIDFILE: pidfile });
    const job = await enqueue('ends slowly');
    /** @type {number | undefined} */
    let gone;
    await start({
      endGraceMs: 500,
      jobGroups: {
        ...left,
        async groupRuns(group) {
          const runs = await left.groupRuns(group);
          if (runs) {
            return true;
          }
          gone ??= Date.now();

          return Date.now() - gone < 1000;
        },
      },
    });
    const pid = await leftPid();
    // The probe, the launch, and then the kill.
    await waitUntil(() => launches() > 2, 'the job to be killed');
    process.kill(pid, 'SIGKILL');
    await waitForState(h.services, job.id, ['succeeded']);
    assert.equal(h.eventsOf('alert').length, 0);
  });

  it('keeps a login current that a job renews while it waits for its last process', async t => {
    const { h, pidfile, start, enqueue, leftPid } = await isolated(t);
    const { own, now } = await signIn(h);
    await h.agentEnv({ LEAVE_PIDFILE: pidfile });
    const job = await enqueue('renews late');
    await start({ endGraceMs: 600_000 });
    const pid = await leftPid();
    await afterWrapper(h, job.id);
    const renewed = claudeLogin('second', { at: 5, now });
    await writeFile(
      join(h.paths.job(job.id).dir, ACCOUNT_DIR, '.credentials.json'),
      renewed
    );
    await waitUntil(async () => {
      const login = await readFile(own, 'utf8');

      return login === renewed;
    }, 'the account to get the renewed login');
    await assertUntouched(h, job.id);
    process.kill(pid, 'SIGKILL');
    await waitForState(h.services, job.id, ['succeeded']);
  });

  it('settles a job after a restart, and takes or gives no login where its account home was', async t => {
    const { h, start, enqueue } = await isolated(t);
    const { own, now } = await signIn(h);
    // A login of the daemon's user that no job is lent.
    const other = join(h.paths.home, 'other');
    const text = claudeLogin('other', { at: 5, now });
    await mkdir(other, { mode: 0o700 });
    await writeFile(join(other, '.credentials.json'), text);
    const complete = t.mock.method(h.services.queue, 'complete', async () => {
      throw new Error('the database is away');
    });
    const job = await enqueue('recorded by the next start');
    const first = await start();
    await waitUntil(() => complete.mock.callCount() > 0, 'the job to end');
    await first.stop();
    // Any job can do this once the daemon has deleted the folder.
    await symlink(other, join(h.paths.job(job.id).dir, ACCOUNT_DIR));
    complete.mock.restore();

    await start();
    await waitForState(h.services, job.id, ['succeeded']);
    const kept = await readFile(own, 'utf8');
    assert.equal(kept, claudeLogin('first', { now }));
    const untouched = await readFile(join(other, '.credentials.json'), 'utf8');
    assert.equal(untouched, text);
  });

  it('starts no job in a scratch folder that is not its own', async t => {
    const { h, start, enqueue } = await isolated(t);
    const elsewhere = join(h.paths.home, 'elsewhere');
    await mkdir(elsewhere, { mode: 0o700 });
    const job = await enqueue('finds its scratch folder taken');
    const { scratch } = h.paths.job(job.id);
    const make = fs.mkdir;
    // Another job is quicker than the daemon.
    t.mock.method(
      fs,
      'mkdir',
      async (/** @type {Parameters<typeof make>} */ ...args) => {
        if (args[0] === scratch) {
          await symlink(elsewhere, scratch);
        }

        return make(...args);
      }
    );
    syncBuiltinESMExports();
    restoreBuiltinsAfter(t);
    await start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.match(
      String(done.error),
      /scratch is not a directory of the daemon/
    );
    const left = await readdir(elsewhere);
    assert.deepEqual(left, []);
  });

  it('tells the owner what a job did to the repository, whatever is in its folder', async t => {
    const { h, start, enqueue } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('makes the repository shallow');
    await start();
    await agentOf(h, job.id);
    const { source } = await h.services.projects.get('demo');
    const head = git(String(source), ['rev-parse', 'HEAD']);
    await writeFile(join(String(source), '.git', 'shallow'), `${head}\n`);
    await mkdir(join(h.paths.job(job.id).dir, 'shallow.polluted'));
    await rm(pause);
    await waitForState(h.services, job.id, ['succeeded']);
    const alerts = h.eventsOf('alert').map(event => String(event.data.text));
    assert.equal(alerts.length, 1);
    assert.match(
      alerts[0],
      /was made shallow by this job, so its history is cut: "Your own commands where jobs write" in https:\/\/\S+\/docs\/security\.md/
    );
    assert.doesNotMatch(alerts[0], /git fetch/);
  });

  it('records the failure of a job that closed its log, and tells the owner once', async t => {
    if (process.getuid?.() === 0) {
      t.skip('root reads every file');
      return;
    }
    const { h, start, enqueue } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause, FAKE_AGENT_EXIT: '1' });
    const job = await enqueue('closes its log');
    await start();
    await agentOf(h, job.id);
    await chmod(h.paths.job(job.id).stderr, 0);
    await rm(pause);
    const done = await waitForState(h.services, job.id, ['failed', 'parked']);
    assert.equal(
      done.error,
      'exit code 1: its stderr.log (EACCES) could not be read'
    );
    const alerts = h.eventsOf('alert').map(event => String(event.data.text));
    assert.equal(alerts.length, 1);
    // The filter for keys can take a word after an id that has "key" in it.
    assert.match(alerts[0], /^Job j_.* cannot read its stderr\.log/);
  });

  it('counts what a job uses, not its ceiling, while it waits for its last process', async t => {
    const group = await mkdtemp(join(tmpdir(), 'vespiary-group-'));
    t.after(() => rm(group, { recursive: true, force: true }));
    const gib = 2 ** 30;
    for (const [file, text] of Object.entries({
      'memory.current': gib,
      'memory.peak': gib,
      'memory.max': 8 * gib,
      'memory.stat': `anon ${gib}\nfile 0\n`,
      'cpu.stat': 'usage_usec 5\n',
    })) {
      await writeFile(join(group, file), String(text));
    }
    // The wrapper has exited.
    const wrapper = { pid: 999_999_999, startTime: 1 };
    const job = { id: 'j', memoryEstimate: gib, memoryCeiling: 8 * gib };
    const item = {
      id: 'j',
      pid: wrapper,
      state: { job, launcher: 'isolated', wrapper: { ...wrapper, group } },
    };
    const runtime = /** @type {any} */ ({
      tracked: new Map([['j', item]]),
      deferred: new Map(),
    });
    const [sample] = await observeJobs(runtime, {
      ceiling: 8 * gib,
      now: 3_600_000,
      threshold: 10,
    });
    assert.equal(sample.current, gib);
    assert.equal(sample.growth < 8 * gib, true);
  });

  it('limits the time of a job that never names its agent', async t => {
    const { h, start, enqueue } = await isolated(t);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
    const job = await enqueue('names no agent');
    const first = await start();
    const { pidfile } = h.paths.job(job.id);
    const saved = stateFile(h.paths, job.id);
    const { agentPid: _agent, ...wrapper } = await agentOf(h, job.id);
    await first.stop();
    await writeFile(pidfile, JSON.stringify(wrapper));
    const state = await readJson(saved, {});
    await writeFile(
      saved,
      JSON.stringify({
        ...state,
        timeoutAt: null,
        launchedAt: state.launchedAt - SETUP_TIMEOUT_MS - 2 * MINUTE_MS,
      })
    );

    await start();
    await waitUntil(async () => {
      const { timeoutAt } = await readJson(saved, {});

      return timeoutAt === h.clock.now() + state.timeoutMin * MINUTE_MS;
    }, 'its time limit to count');
    await rm(pause);
    await waitForState(h.services, job.id, ['succeeded', 'failed']);
  });

  it('leases nothing while it cannot see control groups', async t => {
    const { h, left, start, enqueue } = await isolated(t);
    const job = await enqueue('waits');
    const executor = await start({
      jobGroups: { ...left, groupOf: async () => null },
    });
    const status = await executor.status();
    assert.equal(status.ready, false);
    assert.match(String(status.notReady), /hidepid.*\/sys\/fs\/cgroup/);
    const { state } = await h.services.jobs.get(job.id);
    assert.equal(state, 'queued');
  });

  it('starts no code of a job whose unit it cannot tell apart', async t => {
    const { h, pidfile, left, start, enqueue } = await isolated(t);
    await h.agentEnv({ LEAVE_PIDFILE: pidfile });
    const job = await enqueue('in the wrong unit');
    await start({
      jobGroups: {
        ...left,
        groupOf: async () => '/sys/fs/cgroup/system.slice/other.service',
      },
    });
    const done = await waitForState(h.services, job.id, ['failed', 'parked']);
    assert.match(String(done.error), /which processes would be the job's/);
    const ran = await pathExists(pidfile);
    assert.equal(ran, false);
  });

  it('tells the owner once about a service manager of the agent user', async t => {
    const { h, left, start, enqueue } = await isolated(t);
    let runs = false;
    await start({
      jobGroups: { ...left, unexpectedManager: async () => runs },
    });
    /**
     * Alerts about the node.
     * @returns {VespiaryEvent[]}
     */
    const alerts = () =>
      h.eventsOf('alert').filter(event => event.data.kind === 'security');
    const quiet = await enqueue('before');
    await waitForState(h.services, quiet.id, ['succeeded']);
    assert.equal(alerts().length, 0);
    runs = true;
    for (const title of ['starts one', 'the next']) {
      const job = await enqueue(title);
      await waitForState(h.services, job.id, ['succeeded']);
    }
    assert.equal(alerts().length, 1);
    assert.match(String(alerts()[0].data.text), /loginctl disable-linger/);
  });
});

describe('control groups', () => {
  for (const { name, text, paths } of [
    {
      name: 'cgroup v2',
      text: '0::/vespiary.slice/vespiary-agents.slice/vespiary-agent@7-812-995.service\n',
      paths: [
        '/vespiary.slice/vespiary-agents.slice/vespiary-agent@7-812-995.service',
      ],
    },
    {
      name: 'v2 beside v1 (Ubuntu 20.04)',
      text: '12:pids:/system.slice/a.service\n4:memory:/system.slice/a.service\n1:name=systemd:/system.slice/a.service\n0::/system.slice/a.service\n',
      paths: ['/system.slice/a.service', '/system.slice/a.service'],
    },
    {
      name: 'cgroup v1',
      text: '3:cpu,cpuacct:/\n1:name=systemd:/system.slice/system-vespiary\\x2dagent.slice/vespiary-agent@1.service\n',
      paths: [
        '/system.slice/system-vespiary\\x2dagent.slice/vespiary-agent@1.service',
      ],
    },
    { name: 'v1 in a container', text: '9:pids:/docker/0f\n', paths: [] },
    { name: 'a process that is gone', text: '', paths: [] },
  ]) {
    it(`finds the unit's group with ${name}`, () => {
      assert.deepEqual(groupPaths(text), paths);
    });
  }

  for (const { name, files, runs } of [
    { name: 'v2', files: { 'cgroup.events': 'populated 1\nfrozen 0\n' } },
    {
      name: 'v2, frozen',
      files: { 'cgroup.events': 'populated 1\nfrozen 1\n' },
    },
    {
      name: 'v2, ended',
      files: { 'cgroup.events': 'populated 0\nfrozen 0\n' },
      runs: false,
    },
    { name: 'v2, an unknown text', files: { 'cgroup.events': '' } },
    { name: 'v1', files: { 'cgroup.procs': '812\n813\n' } },
    { name: 'v1, ended', files: { 'cgroup.procs': '' }, runs: false },
    { name: 'a unit systemd removed', files: null, runs: false },
  ]) {
    it(`reads whether a group has processes: ${name}`, async t => {
      const root = await mkdtemp(join(tmpdir(), 'vespiary-group-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const group = join(root, 'unit');
      if (files) {
        await mkdir(group);
        for (const [file, text] of Object.entries(files)) {
          await writeFile(join(group, file), text);
        }
      }
      const actual = await groupRuns(group);
      assert.equal(actual, runs ?? true);
    });
  }

  it('does not take a group it cannot read for an ended one', async t => {
    const root = await mkdtemp(join(tmpdir(), 'vespiary-group-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'cgroup.events'));
    await assert.rejects(groupRuns(root), { code: 'EISDIR' });
  });

  it("asks the launcher to end only its own units' groups", () => {
    const pool = '/sys/fs/cgroup/vespiary.slice/vespiary-agents.slice';
    assert.equal(accepted(`${pool}/vespiary-agent@7-812-995.service`), true);
    assert.equal(
      accepted(
        '/sys/fs/cgroup/unified/system.slice/system-vespiary\\x2dagent.slice/vespiary-agent@1.service'
      ),
      true
    );
    for (const group of [
      pool,
      `${pool}/vespiary-memory@1.service`,
      `${pool}/vespiary-agent@.service`,
      `${pool}/vespiary-agent@1.service/..`,
      `${pool}/../vespiary-agent@1.service`,
      '/sys/fs/cgroup/system.slice/vespiary.service',
      '/tmp/vespiary-agent@1.service',
    ]) {
      assert.equal(accepted(group), false, group);
    }
  });
});

/**
 * A folder for real control groups, below the test's own. `systemd-run --user
 * --scope` gives a test one it may write; most hosts do not.
 *
 * @returns {string | null} The folder, or null
 */
const writableGroup = () => {
  try {
    const [path] = groupPaths(readFileSync('/proc/self/cgroup', 'utf8'));
    const group = join('/sys/fs/cgroup', path, `test-${process.pid}`);
    mkdirSync(group);
    rmdirSync(group);

    return join('/sys/fs/cgroup', path);
  } catch {
    return null;
  }
};

const real = writableGroup();

describe(
  'real control groups',
  { skip: real === null && 'requires a control group the test may write' },
  () => {
    useFixtureUmask();

    for (const restarted of [false, true]) {
      it(`ends a cancelled job that stopped its wrapper and ignores SIGTERM${restarted ? ', after a restart of the daemon' : ''}`, async t => {
        const { h, pidfile, start, enqueue, leftPid } = await isolated(t, {
          groups: String(real),
        });
        await h.agentEnv({
          LEAVE_PIDFILE: pidfile,
          LEAVE_STATUS: '1',
          LEAVE_WRAPPER: 'SIGSTOP',
          FAKE_AGENT_SLEEP_MS: '600000',
        });
        const job = await enqueue('refuses to end');
        const kernel = { ...jobGroups, unexpectedManager: async () => false };
        const first = await start({
          endGraceMs: restarted ? 600_000 : 500,
          jobGroups: kernel,
        });
        const pid = await leftPid();
        await h.services.queue.cancel(job.id, { by: 'test' });
        if (restarted) {
          await sleep(SETTLE_MS);
          assert.equal(isAlive(pid), true, 'nothing it can stop ends it');
          await first.stop();
          await start({ endGraceMs: 500, jobGroups: kernel });
        }
        await waitForStateRemoval(stateFile(h.paths, job.id), {
          what: 'the job to be cleaned up',
          timeoutMs: PATIENCE_MS,
        });
        assert.equal(isAlive(pid), false);
        const alerts = h.eventsOf('alert').map(event => event.data.text);
        assert.doesNotMatch(alerts.join(), /cannot be killed/);
      });
    }

    it('kills a group that keeps starting processes', async t => {
      const group = join(String(real), `vespiary-agent@${process.pid}.service`);
      await mkdir(group);
      t.after(() => rmdirSync(group));
      // Four loops that start short processes without end.
      const child = spawn(
        '/bin/sh',
        [
          '-c',
          `echo 0 > "$1/cgroup.procs"
           loop() { while :; do sleep 0.05 & done; }
           loop & loop & loop & loop & wait`,
          'sh',
          group,
        ],
        { stdio: 'ignore' }
      );
      const ended = once(child, 'exit');
      await waitUntil(async () => {
        const text = await readFile(join(group, 'cgroup.procs'), 'utf8');

        return text.split('\n').length > 10;
      }, 'the group to fill');
      await killGroup(group);
      const runs = await groupRuns(group);
      assert.equal(runs, false);
      await ended;
    });
  }
);

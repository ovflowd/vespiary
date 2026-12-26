/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { Executor as ExecutorType } from '../types.d.ts' */
/** @import { Job as JobType } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS } from '#core/constants.mjs';
import { readJson } from '#core/fs.mjs';
import { KeyMask } from '#core/key-mask.mjs';
import { withTimeout } from '#core/schedule.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  LAUNCH_FILE,
  LIVE_USAGE_FILE,
  LIVE_USAGE_MS,
  SETUP_TIMEOUT_MS,
  STATUS_ERROR_MAX,
} from '../constants.mjs';
import { readPid, readStatus } from '../job-files.mjs';
import { describeExit } from '../wrapper-usage.mjs';
import { spawnLauncher, LAUNCHER_ENTRY } from './fixtures/agent-launcher.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ExecutorOptions, PidInfo, TrackedJob } from '../types.d.ts' */
/** @typedef {ReturnType<Awaited<ReturnType<typeof createExecutorHarness>>['executor']>} Executor */

/** Every job here starts half a dozen processes, one after the other. */
const PATIENCE_MS = 30_000;

const ENDED = ['succeeded', 'failed', 'parked'];

const ELSEWHERE = 'text of another file';

/** A successful end, as any program could write it. */
const madeUp = JSON.stringify({
  exitCode: 0,
  signal: null,
  reason: 'exit',
  error: null,
  isError: false,
  sessionId: null,
  resultText: ELSEWHERE,
  usage: [],
  startedAt: 0,
  finishedAt: 0,
});

/**
 * The same with an attempt, which every job can look up, and with more in it.
 *
 * @param {string} attempt - The job's
 * @param {string} more - Further keys and values, as JSON
 * @returns {string}
 */
const madeUpFor = (attempt, more) =>
  madeUp.replace('{', `{"attempt":${JSON.stringify(attempt)},${more},`);

/** Lists in lists, deeper than any that can be written out as JSON again. */
const NESTED = `"x":${'['.repeat(2e5)}${']'.repeat(2e5)}`;

const NO_FILE = 'not a regular file';

/**
 * What can stand in the place of a file, and what the daemon says of it.
 *
 * @type {Record<string, [string, (path: string) => unknown]>}
 */
const forms = {
  'a closed file': ['EACCES', path => writeFile(path, madeUp, { mode: 0 })],
  'a folder': [NO_FILE, path => mkdir(path)],
  'a pipe': [NO_FILE, path => execFileSync('mkfifo', [path])],
  'a link to another file': [
    NO_FILE,
    async path => {
      await writeFile(`${path}.other`, madeUp);
      await symlink(`${path}.other`, path);
    },
  ],
  'a file without end': [
    'too long',
    async path => {
      await writeFile(path, '');
      await truncate(path, 2 ** 40);
    },
  ],
};

/**
 * To the daemon every link is the same, wherever it leads.
 *
 * @type {typeof forms}
 */
const links = {
  'a link to itself': [NO_FILE, path => symlink(path, path)],
  'a link to nothing': [NO_FILE, path => symlink(`${path}.gone`, path)],
  'a link to a device': [NO_FILE, path => symlink('/dev/zero', path)],
};

/**
 * Puts one of the forms in the place of a file.
 *
 * @param {string} form - Its name
 * @param {string} path - The file
 */
const replace = async (form, path) => {
  await rm(path, { force: true });
  await forms[form][1](path);
};

/**
 * A project, and executors whose lease outlives a clock that jumps.
 *
 * @param {TestContext} t - Ends what the test started
 * @param {object} [options] - What differs
 * @param {boolean} [options.isolated] - An agent launcher starts the jobs
 * @param {number} [options.slots] - How many jobs run at once
 * @returns {Promise<{ h: ExecutorHarness; gate: string; start(options?: ExecutorOptions): Promise<ExecutorType>; enqueue({ paused }?: { paused?: boolean; }): Promise<string>; end: (id: string) => Promise<JobType>; alerts: (id: string) => string[]; }>}
 */
const setUp = async (t, { isolated = false, slots = 2 } = {}) => {
  const h = await createExecutorHarness({ isolated, maxConcurrentJobs: slots });
  await h.services.settings.update('swarm', {
    jobTimeoutMin: 1,
    memory: { pressureAvg10: 100 },
  });
  const pauses = join(h.paths.home, 'pauses');
  await mkdir(pauses);
  await h.agentEnv({ FAKE_AGENT_PAUSE_DIR: pauses });
  const gate = join(h.paths.home, 'gate');
  const source = await createSourceRepo();
  h.track(source);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
    setupCommand: `while [ -e '${gate}' ]; do sleep 0.05; done`,
  });
  const socket = socketPath(h.paths.home, 'launch.sock');
  const server = createServer(connection => {
    const child = spawnLauncher(
      connection,
      [LAUNCHER_ENTRY, h.paths.home],
      'ignore',
      { detached: true }
    );
    child.once('spawn', () => connection.destroy());
    child.unref();
  });
  server.listen(socket);
  await once(server, 'listening');
  const umask = process.umask(0o007);
  const uid = process.getuid?.() ?? 0;
  const isolation = isolated ? { socket, uid } : undefined;
  /** @type {Executor[]} */
  const executors = [];
  t.after(async () => {
    await rm(gate, { force: true });
    await rm(pauses, { recursive: true, force: true });
    for (const executor of executors) {
      await executor.stop();
    }
    server.close();
    process.umask(umask);
    await h.cleanup();
  });

  return {
    h,

    /** No job gets past its setup while this file is there. */
    gate,

    /**
     * @param {ExecutorOptions} [options] - What differs from the harness
     * @returns {Promise<ExecutorType>}
     */
    async start(options) {
      const executor = h.executor({
        heartbeatMs: MINUTE_MS,
        leaseTtlMs: 10 * MINUTE_MS,
        isolation,
        // Room for every job at once.
        sampleCapacityHost: async () => ({
          memory: { total: 2 ** 40, available: 2 ** 40 },
          psi: 0,
          cpus: 64,
          load: 0,
        }),
        ...options,
      });
      executors.push(executor);
      await executor.start();

      return executor;
    },

    /**
     * @param {{ paused?: boolean }} [options] - Its agent waits, if no executor runs yet
     * @returns {Promise<string>}
     */
    async enqueue({ paused = false } = {}) {
      const { id } = await h.services.queue.enqueue(
        {
          project: 'demo',
          title: 'Job',
          prompt: 'x',
          provider: 'claude',
          maxAttempts: 1,
        },
        { by: 'test' }
      );
      if (paused) {
        await writeFile(join(pauses, id), '');
      }

      return id;
    },

    /**
     * @param {string} id - A job that must end
     * @returns {Promise<JobType>}
     */
    end: id => waitForState(h.services, id, ENDED, PATIENCE_MS),

    /**
     * @param {string} id - The job the owner was told about
     * @returns {string[]}
     */
    alerts: id =>
      h
        .eventsOf('alert')
        .filter(event => event.data.jobId === id)
        .map(event => String(event.data.text)),
  };
};

/**
 * Waits until the executor knows a job's agent, which starts its time limit.
 *
 * @param {Executor} executor - Runs the job
 * @param {string} id - The job
 * @returns {Promise<void>}
 */
const agentRuns = (executor, id) =>
  waitUntil(
    async () => {
      const { jobs } = await executor.status();

      return jobs.some(job => job.id === id && job.agentPid);
    },
    { what: 'the agent to run', timeoutMs: PATIENCE_MS }
  );

/**
 * Queues a paused job for each form.
 *
 * @param {Awaited<ReturnType<typeof setUp>>} test - The project
 * @returns {Promise<{ form: string; id: string; }[]>}
 */
const enqueueAll = async ({ enqueue }) => {
  const jobs = [];
  for (const form of Object.keys(forms)) {
    const id = await enqueue({ paused: true });
    jobs.push({ form, id });
  }

  return jobs;
};

const skip = process.getuid?.() === 0 && 'root reads every file';

describe('checking the jobs of a node', () => {
  it('goes on with the next job when one cannot be checked', async t => {
    const { h, start, enqueue, end } = await setUp(t);
    const broken = await enqueue({ paused: true });
    const executor = await start();
    await agentRuns(executor, broken);
    let failing = true;
    const { job } = h.paths;
    t.mock.method(h.paths, 'job', (/** @type {string} */ id) => {
      if (failing && id === broken) {
        throw new Error('input/output error');
      }

      return job(id);
    });
    const next = await enqueue();
    const done = await end(next);
    failing = false;
    assert.equal(done.state, 'succeeded', done.error ?? '');
  });

  it('reads a status or usage once in a while, and a changed one only', async t => {
    const { h, start, enqueue } = await setUp(t);
    const id = await enqueue({ paused: true });
    const executor = await start();
    await agentRuns(executor, id);
    await executor.stop();
    const files = h.paths.job(id);
    const usage = join(files.dir, LIVE_USAGE_FILE);
    await writeFile(files.status, '{"made up":"status"}');
    await writeFile(usage, '{"made up":"usage"}');
    // From here on only this test checks.
    const again = await start({ monitorMs: 60 * MINUTE_MS });
    const parse = t.mock.method(JSON, 'parse');
    /**
     * @param {string} what - What the file says of itself
     * @returns {number}
     */
    const reads = what =>
      parse.mock.calls.filter(({ arguments: [text] }) =>
        String(text).includes(`"made up":"${what}"`)
      ).length;
    /** Several rounds of the monitor, and what they started. */
    const checkOften = async () => {
      for (let i = 0; i < 5; i++) {
        await again.check();
        await sleep(20);
      }
    };

    await checkOften();
    assert.deepEqual([reads('status'), reads('usage')], [1, 1]);
    h.clock.advance(LIVE_USAGE_MS);
    await checkOften();
    assert.deepEqual([reads('status'), reads('usage')], [2, 1]);
    await writeFile(usage, ' {"made up":"usage"}');
    await checkOften();
    assert.equal(reads('usage'), 2);
    await writeFile(usage, '  {"made up":"usage"}');
    await checkOften();
    assert.equal(reads('usage'), 2);
  });

  it(
    'goes on without the live usage of a job that is too long, and takes it for no sign of another program',
    { skip },
    async t => {
      const { h, start, enqueue, end, alerts } = await setUp(t);
      const id = await enqueue({ paused: true });
      const executor = await start();
      await agentRuns(executor, id);
      // In one step, as the wrapper writes it: the clock of this test stands
      // still, so a first part of it would not be read again.
      const usage = join(h.paths.job(id).dir, LIVE_USAGE_FILE);
      await writeFile(`${usage}.new`, `[${'{},'.repeat(5e6)}{}]`);
      await rename(`${usage}.new`, usage);
      for (let i = 0; i < 5; i++) {
        await executor.check();
        await sleep(20);
      }
      const next = await enqueue();
      const done = await end(next);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      assert.deepEqual(alerts(id), []);
    }
  );

  for (const [form, [problem, put]] of Object.entries({ ...forms, ...links })) {
    it(
      `takes ${form} for a missing pid file or status, and notes why`,
      { skip },
      async () => {
        await using dir = await tempDirectory('vsp-');
        const files = {
          pidfile: join(dir.path, 'pid'),
          status: join(dir.path, 'status.json'),
        };
        const paths = /** @type {any} */ ({ job: () => files });
        /** @type {[string, string, (paths: any, item: TrackedJob) => Promise<unknown>][]} */
        const readers = [
          ['pid', files.pidfile, readPid],
          ['status.json', files.status, readStatus],
        ];
        for (const [name, path, read] of readers) {
          const item = /** @type {TrackedJob} */ (
            /** @type {unknown} */ ({
              id: 'j_test',
              state: { attempt: 'first' },
            })
          );
          const none = await read(paths, item);
          assert.equal(none, null);
          assert.equal(item.unreadable, undefined, 'missing is no problem');

          await put(path);
          const found = await withTimeout(read(paths, item), 2000);
          assert.equal(found, null, 'and it did not wait');
          assert.equal(item.unreadable, `${name} (${problem})`);
          assert.doesNotMatch(JSON.stringify(item), new RegExp(ELSEWHERE));
        }
      }
    );
  }

  it('reads the longest status a wrapper writes, and notes nothing about one that is not valid', async () => {
    await using dir = await tempDirectory('vsp-');
    const status = join(dir.path, 'status.json');
    const paths = /** @type {any} */ ({ job: () => ({ status }) });
    const item = /** @type {TrackedJob} */ (
      /** @type {unknown} */ ({ id: 'j_test', state: { attempt: 'first' } })
    );
    const { error } = describeExit(
      /** @type {any} */ ({
        spec: { attempt: 'first', model: null, command: 'agent', cwd: '/' },
        env: {},
        mask: new KeyMask(),
      }),
      {
        exit: { code: 0, signal: null, spawnError: null },
        setupError: null,
        reason: 'exit',
      },
      // As JSON, this character takes six bytes.
      /** @type {any} */ ({ lastError: '\u0001'.repeat(2 ** 21), usage: [] })
    );
    assert.equal(error?.length, STATUS_ERROR_MAX, 'as much as is kept of it');
    const resultText = '\u0001'.repeat(2 ** 16);
    const longest = { ...JSON.parse(madeUp), error, resultText };
    await writeFile(status, JSON.stringify(longest, null, 2));
    const found = await readStatus(paths, item);
    assert.equal(found?.exitCode, 0);

    await writeFile(status, 'half a sta');
    const invalid = await readStatus(paths, item);
    assert.equal(invalid, null);
    assert.equal(item.unreadable, undefined);
    assert.equal(item.statusProblem, undefined);
  });
});

describe('a status that its wrapper did not sign', () => {
  for (const [what, more] of Object.entries({
    'lists nested too deeply to sign': NESTED,
    'a signature that is no text': `"signature":${NESTED.slice(4)}`,
    'keys that JSON puts first': '"2":0,"1":0',
    'a very long text': `"y":"${'z'.repeat(9e5)}"`,
    'names that objects have anyway': '"__proto__":{},"toJSON":1',
  })) {
    it(`does not count with ${what}`, async () => {
      await using dir = await tempDirectory('vsp-');
      const status = join(dir.path, 'status.json');
      await writeFile(status, madeUpFor('first', more));
      const item = /** @type {TrackedJob} */ (
        /** @type {unknown} */ ({
          id: 'j_test',
          state: { attempt: 'first', launcher: 'isolated', statusKey: 'key' },
        })
      );
      const paths = /** @type {any} */ ({ job: () => ({ status }) });
      const found = await readStatus(paths, item);
      assert.equal(found, null);
      assert.equal(item.forged, true);
      assert.match(item.statusProblem ?? '', /the job's own wrapper/);
    });
  }
});

// With an agent user last: Git's sandbox then stays on in this process.
for (const isolated of [false, true]) {
  const how = isolated ? 'under the agent user' : 'as the daemon';

  describe(`a job ${how} whose files cannot be read`, { skip }, () => {
    it('ends at its deadline, holds up no other job, and the owner is told once', async t => {
      const slots = Object.keys(forms).length + 2;
      const test = await setUp(t, { isolated, slots });
      const { h, start, enqueue, end, alerts } = test;
      const jobs = await enqueueAll(test);
      const behind = await enqueue({ paused: true });
      const executor = await start();
      for (const { id } of [...jobs, { id: behind }]) {
        await agentRuns(executor, id);
      }
      for (const { form, id } of jobs) {
        await replace(form, h.paths.job(id).status);
      }

      const next = await enqueue();
      const done = await end(next);
      assert.equal(done.state, 'succeeded', done.error ?? '');

      h.clock.advance(2 * MINUTE_MS);
      for (const { form, id } of [{ form: 'none', id: behind }, ...jobs]) {
        const late = await end(id);
        assert.match(late.error ?? '', /^timed out after 1 min/, form);
        assert.equal(late.state, 'failed');
      }

      for (const { form, id } of jobs) {
        const texts = alerts(id);
        assert.equal(texts.length, 1, form);
        assert.ok(texts[0].startsWith(`Job ${id}`), texts[0]);
        const said = `cannot read its status.json (${forms[form][0]}) on `;
        assert.ok(texts[0].includes(said), texts[0]);
      }
      assert.deepEqual([...alerts(next), ...alerts(behind)], []);
      assert.doesNotMatch(JSON.stringify(h.recorded), new RegExp(ELSEWHERE));
    });

    it('fails with the reason when nothing else tells how it ended, also after a restart', async t => {
      const slots = Object.keys(forms).length;
      const test = await setUp(t, { isolated, slots });
      const { h, start, end } = test;
      const jobs = await enqueueAll(test);
      const executor = await start();
      /** @type {number[]} */
      const wrappers = [];
      for (const { form, id } of jobs) {
        await agentRuns(executor, id);
        const files = h.paths.job(id);
        const text = await readFile(files.pidfile, 'utf8');
        const { pid } = JSON.parse(text);
        wrappers.push(pid);
        await replace(form, files.status);
      }
      await executor.stop();
      const again = await start();
      for (const { id } of jobs) {
        await agentRuns(again, id);
      }
      for (const pid of wrappers) {
        process.kill(pid, 'SIGKILL');
      }
      for (const { form, id } of jobs) {
        const done = await end(id);
        assert.notEqual(done.state, 'succeeded', form);
        const reason = `its status.json (${forms[form][0]}) could not be read`;
        assert.ok(done.error?.startsWith(reason), done.error ?? form);
      }
    });

    it('has a deadline also when its pid file never names the agent', async t => {
      const slots = Object.keys(forms).length + 1;
      const test = await setUp(t, { isolated, slots });
      const { h, gate, start, enqueue, alerts } = test;
      await writeFile(gate, '');
      const jobs = await enqueueAll(test);
      // Only this test checks, so the daemon never sees the agent's pid.
      const executor = await start({ monitorMs: 60 * MINUTE_MS });
      /**
       * @param {string} id - A job that must end
       * @returns {Promise<JobType>}
       */
      const end = async id => {
        await waitUntil(
          async () => {
            await executor.check();
            const { state } = await h.services.jobs.get(id);

            return ENDED.includes(state);
          },
          { what: `job ${id} to end`, timeoutMs: PATIENCE_MS }
        );

        return h.services.jobs.get(id);
      };
      await waitUntil(
        async () => {
          const status = await executor.status();

          return status.jobs.filter(job => job.pid).length === jobs.length;
        },
        { what: 'every wrapper to run', timeoutMs: PATIENCE_MS }
      );
      await rm(gate);
      for (const { form, id } of jobs) {
        const { pidfile } = h.paths.job(id);
        await waitUntil(
          async () => {
            /** @type {PidInfo | null} */
            const info = await readJson(pidfile, null);

            return info?.agentPid;
          },
          { what: 'the agent to run', timeoutMs: PATIENCE_MS }
        );
        await replace(form, pidfile);
      }

      const next = await enqueue();
      const done = await end(next);
      assert.equal(done.state, 'succeeded', done.error ?? '');

      for (const ms of [SETUP_TIMEOUT_MS + 2 * MINUTE_MS, 2 * MINUTE_MS]) {
        h.clock.advance(ms);
        await executor.beat();
        await executor.check();
      }
      for (const { form, id } of jobs) {
        const late = await end(id);
        assert.match(late.error ?? '', /^timed out after 1 min/, form);
        const texts = alerts(id);
        assert.equal(texts.length, 1, form);
        assert.ok(texts[0].includes(`its pid (${forms[form][0]})`), texts[0]);
      }
    });
  });
}

describe('a job under the agent user with a status nobody can sign', () => {
  it('ends at its deadline or with its processes, and holds up no other job', async t => {
    const test = await setUp(t, { isolated: true, slots: 4 });
    const { h, start, enqueue, end, alerts } = test;
    const late = await enqueue({ paused: true });
    const killed = await enqueue({ paused: true });
    const behind = await enqueue({ paused: true });
    const executor = await start();
    for (const id of [late, killed, behind]) {
      await agentRuns(executor, id);
    }
    for (const id of [late, killed]) {
      const { dir, status } = h.paths.job(id);
      const text = await readFile(join(dir, LAUNCH_FILE), 'utf8');
      const { attempt } = JSON.parse(text);
      await writeFile(status, madeUpFor(attempt, NESTED));
    }

    const next = await enqueue();
    const done = await end(next);
    assert.equal(done.state, 'succeeded', done.error ?? '');

    const text = await readFile(h.paths.job(killed).pidfile, 'utf8');
    process.kill(JSON.parse(text).pid, 'SIGKILL');
    const failed = await end(killed);
    assert.notEqual(failed.state, 'succeeded');
    assert.match(failed.error ?? '', /did not come from the job's own wrapper/);

    h.clock.advance(2 * MINUTE_MS);
    for (const id of [behind, late]) {
      const { error } = await end(id);
      assert.match(error ?? '', /^timed out after 1 min/);
    }
    for (const id of [late, killed]) {
      assert.equal(alerts(id).length, 1);
      assert.match(alerts(id)[0], /other than its own wrapper/);
    }
  });
});

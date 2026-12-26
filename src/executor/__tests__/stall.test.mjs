/** @import { ManualClock } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { createManualClock } from '#test/clock.mjs';
import { childProcPid } from '#test/proc.mjs';
import { waitUntil } from '#test/wait.mjs';

import { exitKind } from '../failure-kind.mjs';
import { describeFailure } from '../failure.mjs';
import { carrying, jobActivity, lazyProcesses } from '../job-activity.mjs';
import {
  STALL_SAMPLE_MS,
  START_LIMIT_MS,
  nextQuiet,
  watchStall,
  watchStarts,
} from '../stall.mjs';
import { loadState } from '../state.mjs';

/** @import {TestContext} from 'node:test' */
/** @import { ExecutorRuntime, JobActivity, QuietJob, TrackedJob } from '../types.d.ts' */

const SECOND_USEC = 1e6;

/**
 * Looks at a job every half minute and says how long it has been quiet.
 *
 * @param {(JobActivity & { output?: string })[]} looks - What each look finds
 * @returns {number[]} The quiet time after each look, in seconds
 */
const quietAfter = looks => {
  /** @type {QuietJob | undefined} */
  let quiet;

  return looks.map((look, index) => {
    quiet = nextQuiet(quiet, {
      output: '10:1',
      ...look,
      now: index * STALL_SAMPLE_MS,
    });

    return quiet.quietMs / 1000;
  });
};

describe('how long a job has been quiet', () => {
  const idle = { cpuUsec: 5 * SECOND_USEC, ioBytes: 4096 };

  it('counts the time in which nothing is written, computed or moved', () => {
    assert.deepEqual(quietAfter([idle, idle, idle, idle]), [0, 30, 60, 90]);
  });

  it('leaves a waiting CLI its wake-ups', () => {
    const looks = [0, 1, 2, 3].map(look => ({
      cpuUsec: idle.cpuUsec + look * 0.1 * SECOND_USEC,
      ioBytes: idle.ioBytes + look * 1000,
    }));

    assert.deepEqual(quietAfter(looks), [0, 30, 60, 90]);
  });

  it('starts again for a build that only computes', () => {
    const build = { cpuUsec: idle.cpuUsec + 20 * SECOND_USEC, ioBytes: 4096 };

    assert.deepEqual(quietAfter([idle, idle, build, build]), [0, 30, 0, 30]);
  });

  it('starts again for a model that only sends its answer', () => {
    const answer = { ...idle, ioBytes: idle.ioBytes + 30 * 1024 };

    assert.deepEqual(quietAfter([idle, idle, answer]), [0, 30, 0]);
  });

  it('starts again for a line of output and for a process that exits', () => {
    const wrote = { ...idle, output: '11:2' };
    const fewer = { ...wrote, cpuUsec: idle.cpuUsec - 2 * SECOND_USEC };

    assert.deepEqual(
      quietAfter([idle, idle, wrote, wrote, fewer]),
      [0, 30, 0, 30, 0]
    );
  });

  it('never counts while the processor time cannot be read', () => {
    const unknown = { cpuUsec: null, ioBytes: null };

    assert.deepEqual(quietAfter([idle, unknown, idle, idle]), [0, 0, 0, 30]);
  });

  it('goes by output and processor time where the traffic cannot be read', () => {
    const closed = { ...idle, ioBytes: null };

    assert.deepEqual(quietAfter([closed, closed, closed]), [0, 30, 60]);
  });

  it('adds two looks at most for a look that comes late', () => {
    const first = nextQuiet(undefined, { ...idle, output: '', now: 0 });
    const late = nextQuiet(first, { ...idle, output: '', now: 8 * HOUR_MS });

    assert.equal(late.quietMs, 2 * STALL_SAMPLE_MS);
  });

  it('sees what a job computed before a look that comes late', () => {
    const first = nextQuiet(undefined, { ...idle, output: '', now: 0 });
    const computed = { ...idle, cpuUsec: idle.cpuUsec + 20 * SECOND_USEC };
    const late = nextQuiet(first, {
      ...computed,
      output: '',
      now: 8 * HOUR_MS,
    });

    assert.equal(late.quietMs, 0);
  });
});

/**
 * @param {string} script - What a child of this test runs
 * @returns {Promise<{ item: TrackedJob, stop: () => void }>} A job with it
 */
const jobRunning = async script => {
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await once(child.stdout, 'data');
  const item = /** @type {TrackedJob} */ (
    /** @type {unknown} */ ({
      pid: { pid: childProcPid(child.pid), startTime: 0 },
      state: { launcher: 'detached' },
    })
  );

  return { item, stop: () => child.kill('SIGKILL') };
};

/**
 * Runs an agent under what stands in for the wrapper: it starts the agent, then
 * reads a file of its own again and again.
 *
 * @param {TestContext} t - The test, which stops both
 * @param {string} agent - What the agent runs
 * @returns {Promise<number | null>} The bytes the job moved in a second, or
 * null where nobody can tell
 */
const movedUnder = async (t, agent) => {
  const wrapper = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(agent)}], { stdio: 'ignore' });
    setInterval(() => require('node:fs').readFileSync('/proc/self/status'), 10);
    console.log(child.pid);`;
  const child = spawn(process.execPath, ['-e', wrapper], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill('SIGKILL'));
  const [line] = await once(child.stdout, 'data');
  const agentPid = Number(line);
  t.after(() => process.kill(agentPid, 'SIGKILL'));
  const pid = childProcPid(child.pid);
  const item = /** @type {TrackedJob} */ (
    /** @type {unknown} */ ({
      pid: { pid, startTime: 0, agentPid: childProcPid(agentPid, pid) },
      state: { launcher: 'detached' },
    })
  );
  // Until the agent's own start is over.
  await sleep(1000);
  const before = await jobActivity(item, lazyProcesses());
  await sleep(1000);
  const after = await jobActivity(item, lazyProcesses());

  return before.ioBytes === null || after.ioBytes === null
    ? null
    : after.ioBytes - before.ioBytes;
};

describe('what the processes of a job did', () => {
  it('grows by the processor time of a tree that computes, not of one that waits', async t => {
    const busy = await jobRunning(
      'console.log(1); for (const end = Date.now() + 20000; Date.now() < end;);'
    );
    const waiting = await jobRunning(
      'console.log(1); setTimeout(() => {}, 20000);'
    );
    t.after(() => {
      busy.stop();
      waiting.stop();
    });
    const before = await Promise.all(
      [busy, waiting].map(job => jobActivity(job.item, lazyProcesses()))
    );
    await sleep(1500);
    const after = await Promise.all(
      [busy, waiting].map(job => jobActivity(job.item, lazyProcesses()))
    );
    if (before[0].cpuUsec === null) {
      t.skip('no /proc on this host');

      return;
    }

    const [computed, waited] = after.map(
      (now, index) => Number(now.cpuUsec) - Number(before[index].cpuUsec)
    );
    assert.ok(computed > 0.1 * SECOND_USEC, `computed ${computed} µs`);
    assert.ok(waited < 0.05 * SECOND_USEC, `waited ${waited} µs`);
  });

  it('counts the bytes its agent moves, not those its wrapper moves for itself', async t => {
    const waiting = await movedUnder(t, 'setTimeout(() => {}, 20000);');
    const sending = await movedUnder(
      t,
      `const fd = require('node:fs').openSync('/dev/null', 'w');
       setInterval(() => require('node:fs').writeSync(fd, Buffer.alloc(1024)), 10);`
    );
    if (waiting === null || sending === null) {
      t.skip('no /proc on this host');

      return;
    }

    assert.ok(waiting < 256, `a waiting agent moved ${waiting} bytes`);
    assert.ok(sending > 10 * 1024, `a sending agent moved ${sending} bytes`);
  });

  it('counts what short processes computed that ended since', async t => {
    // Each subshell computes for a moment and ends; the shell only waits.
    const child = spawn(
      'bash',
      [
        '-c',
        'echo 1; while :; do ( i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done ); done',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    t.after(() => child.kill('SIGKILL'));
    await once(child.stdout, 'data');
    const item = /** @type {TrackedJob} */ (
      /** @type {unknown} */ ({
        pid: { pid: childProcPid(child.pid), startTime: 0 },
        state: { launcher: 'detached' },
      })
    );
    const before = await jobActivity(item, lazyProcesses());
    await sleep(3000);
    const after = await jobActivity(item, lazyProcesses());
    if (before.cpuUsec === null) {
      t.skip('no /proc on this host');

      return;
    }

    const computed = Number(after.cpuUsec) - before.cpuUsec;
    assert.ok(computed > 0.5 * SECOND_USEC, `computed ${computed} µs`);
  });

  it('counts what a process computes that left the tree but carries the job id', async t => {
    // The worker is started through a shell that ends: nobody of the job is
    // its parent any more. The agent itself only waits.
    const worker = 'for (const end = Date.now() + 20000; Date.now() < end;);';
    const agent = `const pid = require('node:child_process').execFileSync('sh', ['-c', 'exec "$0" -e "$1" > /dev/null 2>&1 & echo $!', process.execPath, ${JSON.stringify(worker)}]);
      process.stdout.write(pid); setTimeout(() => {}, 20000);`;
    const jobId = `job-${process.pid}-${Date.now()}`;
    const child = spawn(process.execPath, ['-e', agent], {
      env: { ...process.env, VESPIARY_JOB_ID: jobId },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [workerPid] = await once(child.stdout, 'data');
    const state = { launcher: 'detached' };
    const pid = { pid: childProcPid(child.pid), startTime: 0 };
    const [own, another, grouped] = /** @type {TrackedJob[]} */ (
      /** @type {unknown} */ ([
        { id: jobId, pid, state },
        { id: `${jobId}-other`, pid, state },
        {
          id: jobId,
          pid: { ...pid, startTime: Number.MAX_SAFE_INTEGER },
          state,
        },
      ])
    );
    const all = [own, another, grouped];
    /** @type {number[]} */
    let workers = [];
    t.after(() => {
      child.kill('SIGKILL');
      process.kill(Number(workerPid), 'SIGKILL');
    });
    await waitUntil(
      async () => {
        const listed = await lazyProcesses()();
        const carried = await carrying(listed, own);
        workers = carried
          .map(stat => stat.pid)
          .filter(left => left !== pid.pid);

        return workers.length > 0 || listed.length === 0;
      },
      { what: 'the worker' }
    );
    const before = await Promise.all(
      all.map(item => jobActivity(item, lazyProcesses()))
    );
    await sleep(1500);
    const after = await Promise.all(
      all.map(item => jobActivity(item, lazyProcesses()))
    );
    if (before[0].cpuUsec === null) {
      t.skip('no /proc on this host');

      return;
    }

    const [computed, other, earlier] = after.map(
      (now, index) => Number(now.cpuUsec) - Number(before[index].cpuUsec)
    );
    assert.equal(workers.length, 1, 'the worker is found by the job id');
    assert.ok(computed > 0.2 * SECOND_USEC, `computed ${computed} µs`);
    assert.ok(other < 0.05 * SECOND_USEC, `another job computed ${other} µs`);
    assert.ok(
      earlier < 0.05 * SECOND_USEC,
      `a later attempt computed ${earlier} µs`
    );
  });

  it('knows nothing of a job without a process', async () => {
    const item = /** @type {TrackedJob} */ (
      /** @type {unknown} */ ({ pid: null, state: { launcher: 'detached' } })
    );
    const activity = await jobActivity(item, lazyProcesses());

    assert.deepEqual(activity, { cpuUsec: null, ioBytes: null });
  });
});

/**
 * An executor with what the watch for hung and unstarted jobs uses of it.
 *
 * @param {{ stallTimeoutMin?: number, home?: string, waits?: () => Promise<{ subJobs: number, approvals: number } | null> }} [options]
 * - The swarm's limit and what the queue says the job waits for
 * @returns {{ runtime: ExecutorRuntime; clock: ManualClock; failed: { id: string; token: string; failure: any; }[]; stopped: string[]; activity: { cpuUsec: number; ioBytes: number; }; }}
 */
const fakeRuntime = (options = {}) => {
  const clock = createManualClock();
  /** @type {{ id: string, token: string, failure: any }[]} */
  const failed = [];
  /** @type {string[]} */
  const stopped = [];
  const activity = { cpuUsec: 1, ioBytes: 1 };
  const runtime = /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      ctx: {
        clock,
        config: { cluster: { nodeName: 'build-1' } },
        services: {
          settings: {
            get: async () => ({
              stallTimeoutMin: options.stallTimeoutMin ?? 45,
            }),
          },
        },
      },
      paths: {
        home: options.home ?? '/nonexistent',
        job: () => ({ dir: '/nonexistent', output: '/nonexistent/o' }),
      },
      log: {
        info: (/** @type {{ jobId: string, reason?: string }} */ entry) => {
          if (entry.reason) {
            stopped.push(`${entry.jobId} ${entry.reason}`);
          }
        },
        warn: () => {},
      },
      queue: {
        waits: options.waits ?? (async () => ({ subJobs: 0, approvals: 0 })),
        fail: async (
          /** @type {string} */ id,
          /** @type {string} */ token,
          /** @type {unknown} */ failure
        ) => {
          failed.push({ id, token, failure });
        },
      },
      sampleJobActivity: async () => ({ ...activity }),
      tracked: new Map(),
      deferred: new Map(),
      isolated: false,
      inflight: new Set(),
      timings: { cancelGraceMs: 10 },
    })
  );

  return { runtime, clock, failed, stopped, activity };
};

/**
 * @param {string} id - Its id
 * @param {Partial<TrackedJob['state']> & { overrides?: Record<string, unknown> }} [state] - What differs from a job whose agent runs
 * @returns {TrackedJob} A job as the executor tracks it
 */
const trackedJob = (id, { overrides = {}, ...state } = {}) =>
  /** @type {TrackedJob} */ (
    /** @type {unknown} */ ({
      id,
      token: `token-${id}`,
      pid: null,
      stopping: null,
      finishing: false,
      settled: false,
      signalled: false,
      state: {
        phase: 'launched',
        timeoutAt: 1,
        job: {
          id,
          leaseToken: `token-${id}`,
          project: { providerOverrides: overrides },
        },
        ...state,
      },
    })
  );

/**
 * Looks at a job every half minute for a while.
 *
 * @param {ReturnType<typeof fakeRuntime>} fake - The executor
 * @param {TrackedJob} item - The job
 * @param {number} minutes - For how long
 * @param {() => void} [each] - What happens between two looks
 */
const watchFor = async (fake, item, minutes, each = () => {}) => {
  for (let look = 0; look <= minutes * 2; look += 1) {
    await watchStall(fake.runtime, item, {
      now: fake.clock.now(),
      processes: lazyProcesses(),
    });
    fake.clock.advance(STALL_SAMPLE_MS);
    each();
  }
};

describe('a job that hangs', () => {
  it('is stopped once it was quiet for as long as the swarm lets a job be', async () => {
    const fake = fakeRuntime({ stallTimeoutMin: 10 });
    const item = trackedJob('j1');

    await watchFor(fake, item, 9);
    assert.equal(item.stopping, null);
    await watchFor(fake, item, 1);
    assert.equal(item.stopping, 'stalled');
    assert.equal(item.state.stalledMin, 10);
    assert.deepEqual(fake.stopped, ['j1 stalled']);
    assert.equal(
      describeFailure(item, null, ''),
      'stalled: no output and no processor use for 10 min, so Vespiary stopped it. Its log shows where. If it only waited, raise swarm.stallTimeoutMin'
    );
    assert.equal(
      exitKind(item, null, { resource: null, message: '' }),
      'stalled'
    );
  });

  it('leaves why it was stopped for a daemon that restarts meanwhile', async t => {
    const home = await mkdtemp(join(tmpdir(), 'vespiary-stall-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const fake = fakeRuntime({ stallTimeoutMin: 10, home });
    const item = trackedJob('j1');

    await watchFor(fake, item, 9);
    const before = await loadState(fake.runtime.paths, 'j1');
    assert.equal(before, null);
    await watchFor(fake, item, 1);
    const kept = await loadState(fake.runtime.paths, 'j1');
    assert.equal(kept?.stalledMin, 10);
  });

  it('is left alone while it computes, however long', async () => {
    const fake = fakeRuntime({ stallTimeoutMin: 10 });
    const item = trackedJob('j1');

    await watchFor(fake, item, 120, () => {
      fake.activity.cpuUsec += 5 * SECOND_USEC;
    });
    assert.equal(item.stopping, null);
  });

  it('is left alone while its sub-jobs run or a person has to approve', async () => {
    const open = { subJobs: 1, approvals: 0 };
    const fake = fakeRuntime({ stallTimeoutMin: 10, waits: async () => open });
    const item = trackedJob('j1');

    await watchFor(fake, item, 60);
    assert.equal(item.stopping, null);
    Object.assign(open, { subJobs: 0, approvals: 1 });
    await watchFor(fake, item, 60);
    assert.equal(item.stopping, null);
    open.approvals = 0;
    await watchFor(fake, item, 11);
    assert.equal(item.stopping, null, 'the whole time again after the wait');
    await watchFor(fake, item, 11);
    assert.equal(item.stopping, 'stalled');
  });

  it('is left alone when its primary cannot say what it waits for', async () => {
    for (const waits of [
      async () => null,
      async () => {
        throw conflict('lease lost');
      },
      async () => {
        throw new Error('no answer');
      },
    ]) {
      const fake = fakeRuntime({ stallTimeoutMin: 10, waits });
      const item = trackedJob('j1');

      await watchFor(fake, item, 60);
      assert.equal(item.stopping, null);
    }
  });

  it('is left alone when it ends while its primary answers', async () => {
    const item = trackedJob('j1');
    const fake = fakeRuntime({
      stallTimeoutMin: 10,
      waits: async () => {
        item.finishing = true;

        return { subJobs: 0, approvals: 0 };
      },
    });

    await watchFor(fake, item, 11);
    assert.equal(item.stopping, null);
  });

  it('is left alone where the swarm or its project switches this off', async () => {
    const off = fakeRuntime({ stallTimeoutMin: 0 });
    const item = trackedJob('j1');
    await watchFor(off, item, 600);
    assert.equal(item.stopping, null);

    const on = fakeRuntime({ stallTimeoutMin: 10 });
    const exempt = trackedJob('j2', {
      overrides: { stall: { timeoutMin: 0 } },
    });
    await watchFor(on, exempt, 600);
    assert.equal(exempt.stopping, null);
  });

  it('goes by the limit of its project before the one of the swarm', async () => {
    const fake = fakeRuntime({ stallTimeoutMin: 0 });
    const item = trackedJob('j1', { overrides: { stall: { timeoutMin: 5 } } });

    await watchFor(fake, item, 6);
    assert.equal(item.stopping, 'stalled');
    assert.equal(item.state.stalledMin, 5);
  });

  it('is not looked at before its agent runs, while memory pauses it or once it ends', async () => {
    const fake = fakeRuntime({ stallTimeoutMin: 1 });
    const items = [
      trackedJob('setup', { timeoutAt: null }),
      trackedJob('paused', { memoryPausedAt: 5 }),
      Object.assign(trackedJob('ending'), { finishing: true }),
      // It ended, and Git cannot run in its sandbox yet.
      Object.assign(trackedJob('ended'), { waitsForGit: true }),
      Object.assign(trackedJob('cancelled'), { stopping: 'cancelled' }),
    ];

    for (const item of items) {
      await watchFor(fake, item, 30);
      assert.equal(item.quiet, undefined, item.id);
    }
    assert.deepEqual(fake.stopped, []);
    assert.equal(items[4].stopping, 'cancelled');
  });
});

describe('a job that stays leased and never starts', () => {
  it('gives its lease back when its preparation does not end', async () => {
    const fake = fakeRuntime();
    const item = trackedJob('j1', { phase: 'preparing', timeoutAt: null });
    fake.runtime.tracked.set(item.id, item);

    await watchStarts(fake.runtime, fake.clock.now());
    fake.clock.advance(START_LIMIT_MS);
    await watchStarts(fake.runtime, fake.clock.now());
    assert.deepEqual(fake.failed, []);

    fake.clock.advance(MINUTE_MS);
    await watchStarts(fake.runtime, fake.clock.now());
    await watchStarts(fake.runtime, fake.clock.now());
    assert.deepEqual(fake.failed, [
      {
        id: 'j1',
        token: 'token-j1',
        failure: {
          error:
            'did not start within 120 min on build-1: its preparation did not end',
          kind: 'start',
          retryable: true,
        },
      },
    ]);
    // What still runs of the preparation finds the job stopped and cleans up.
    assert.equal(item.stopping, 'lost');
  });

  it('gives its lease back when the attempt before it does not stop', async () => {
    const fake = fakeRuntime();
    const job = trackedJob('j1').state.job;
    fake.runtime.deferred.set(job.id, job);

    await watchStarts(fake.runtime, fake.clock.now());
    fake.clock.advance(START_LIMIT_MS + MINUTE_MS);
    await watchStarts(fake.runtime, fake.clock.now());
    await watchStarts(fake.runtime, fake.clock.now());
    assert.equal(fake.failed.length, 1);
    assert.match(
      fake.failed[0].failure.error,
      /^did not start within 120 min on build-1: its attempt before did not stop$/
    );
    assert.equal(fake.runtime.deferred.size, 0);
  });

  it('leaves a job that starts in time, one that runs and one whose project switches this off', async () => {
    const fake = fakeRuntime();
    const slow = trackedJob('slow', { phase: 'preparing', timeoutAt: null });
    const running = trackedJob('running');
    const exempt = trackedJob('exempt', {
      phase: 'preparing',
      timeoutAt: null,
      overrides: { stall: { timeoutMin: 0 } },
    });
    for (const item of [slow, running, exempt]) {
      fake.runtime.tracked.set(item.id, item);
    }

    await watchStarts(fake.runtime, fake.clock.now());
    fake.clock.advance(START_LIMIT_MS - MINUTE_MS);
    await watchStarts(fake.runtime, fake.clock.now());
    slow.state.phase = 'launched';
    fake.clock.advance(HOUR_MS);
    await watchStarts(fake.runtime, fake.clock.now());

    assert.deepEqual(fake.failed, []);
    assert.equal(exempt.stopping, null);
  });
});

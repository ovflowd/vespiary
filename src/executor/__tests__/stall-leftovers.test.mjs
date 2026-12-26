import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { processStartTime } from '#core/proc.mjs';
import {
  createExecutorHarness,
  isAlive,
  waitForState,
} from '#test/executor.mjs';
import { requiresProc } from '#test/host.mjs';
import { waitUntil } from '#test/wait.mjs';

import { endLeftovers } from '../leftovers.mjs';
import {
  agentOf,
  enqueueSleeper,
  pass,
  quiet,
} from './fixtures/quiet-jobs.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

/**
 * Starts a process that waits, as one a job could have left.
 *
 * @param {TestContext} t - The test, which ends it
 * @param {{ jobId?: string, deaf?: boolean }} [options] - The job whose id it
 * carries, and whether it ignores a request to end
 * @returns {Promise<number>} Its pid, once it runs
 */
const bystander = async (t, { jobId, deaf } = {}) => {
  const script = `${deaf ? "process.on('SIGTERM', () => {});" : ''}
    console.log(1); setInterval(() => {}, 1000);`;
  const { VESPIARY_JOB_ID: _, ...env } = process.env;
  const child = spawn(process.execPath, ['-e', script], {
    env: jobId ? { ...env, VESPIARY_JOB_ID: jobId } : env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');

  return /** @type {number} */ (child.pid);
};

/**
 * The pids a job's helpers left in their file, one for each attempt so far.
 *
 * @param {string} file - The file
 * @param {number} count - How many are waited for
 * @returns {Promise<number[]>} The pids
 */
const helpersIn = async (file, count) => {
  /** @type {number[]} */
  let pids = [];
  await waitUntil(
    async () => {
      const text = await readFile(file, 'utf8').catch(() => '');
      pids = text.split('\n').filter(Boolean).map(Number);

      return pids.length >= count;
    },
    { what: `helper ${count}` }
  );

  return pids;
};

const skip = await requiresProc();

describe('what a job that hangs left running outside its process group', () => {
  it('is ended before the next attempt starts in the same worktree, and nothing else is', async t => {
    // Cleanup can signal a process only with its verified local start time.
    if (skip) {
      t.skip(skip);
      return;
    }
    const h = await createExecutorHarness();
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-helper-'));
    const file = join(dir, 'pids');
    const job = await enqueueSleeper(h, {
      sleepMs: 120_000,
      maxAttempts: 2,
      stallTimeoutMin: 1,
      env: { FAKE_AGENT_HELPER: file },
    });
    // Started before the job: not its own, whatever id they carry.
    const earlier = await bystander(t, { jobId: job.id });
    const other = await bystander(t, { jobId: `${job.id}-other` });
    const executor = h.executor({ sampleJobActivity: quiet });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
      const pids = await helpersIn(file, 0);
      pids.filter(isAlive).forEach(pid => process.kill(pid, 'SIGKILL'));
      await rm(dir, { recursive: true, force: true });
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const first = await agentOf(h, job.id);
    const [helper] = await helpersIn(file, 1);
    assert.ok(isAlive(helper), 'the helper runs beside its agent');

    /** @type {boolean | undefined} */
    let aliveAtRetry;
    await pass(h, 40, async () => {
      if (h.eventsOf('job.requeued').length === 0) {
        return false;
      }
      aliveAtRetry ??= isAlive(helper);

      return true;
    });
    assert.equal(h.eventsOf('job.requeued').length, 1);
    assert.equal(aliveAtRetry, false, 'the helper ended before the retry');
    assert.ok(isAlive(earlier), 'a process from before the job is left');
    assert.ok(isAlive(other), 'a process of another job is left');

    await agentOf(h, job.id, first);
    const [, second] = await helpersIn(file, 2);
    assert.ok(isAlive(second), 'the helper of the running attempt is left');

    await pass(h, 40, async () => h.eventsOf('job.parked').length > 0);
    const parked = await waitForState(h.services, job.id, ['parked', 'failed']);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.failureKind, 'stalled');
    assert.equal(isAlive(second), false, 'no helper is left after the park');
    assert.ok(isAlive(earlier) && isAlive(other));
  });
});

/**
 * A stopped job as `endLeftovers` sees it, with this test as its wrapper.
 *
 * @param {Partial<TrackedJob> & { launcher?: string, startTime?: number | null }} [job]
 * - What differs from a detached job that was stopped as hung
 * @returns {Promise<{ runtime: ExecutorRuntime, item: TrackedJob }>} Both
 */
const stopped = async ({ launcher = 'detached', startTime, ...job } = {}) => {
  const began = await processStartTime(process.pid);
  const item = /** @type {TrackedJob} */ (
    /** @type {unknown} */ ({
      id: `job-${process.pid}-${Date.now()}`,
      stopping: 'stalled',
      pid: {
        pid: process.pid,
        startTime: startTime === undefined ? began : startTime,
      },
      state: { launcher },
      ...job,
    })
  );
  const runtime = /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      timings: { cancelGraceMs: 300 },
      log: { warn() {}, info() {} },
    })
  );

  return { runtime, item };
};

describe('ending what a stopped job left', () => {
  it('kills a process that does not end when asked', async t => {
    const { runtime, item } = await stopped();
    if (item.pid?.startTime === null) {
      t.skip(skip || 'cannot read the process start time from /proc');

      return;
    }
    const deaf = await bystander(t, { jobId: item.id, deaf: true });
    const plain = await bystander(t, { jobId: item.id });

    await endLeftovers(runtime, item);

    assert.equal(isAlive(deaf), false);
    assert.equal(isAlive(plain), false);
    assert.ok(isAlive(process.pid));
  });

  for (const [name, job] of /** @type {const} */ ([
    ['a cancelled job', { stopping: 'cancelled' }],
    ['a job that timed out', { stopping: 'timeout' }],
    ['a job with an agent user', { launcher: 'isolated' }],
    ['a job whose start is not known', { startTime: null }],
  ])) {
    it(`leaves the processes of ${name}`, async t => {
      const { runtime, item } = await stopped(job);
      const left = await bystander(t, { jobId: item.id });

      await endLeftovers(runtime, item);

      assert.ok(isAlive(left));
    });
  }

  it('also ends them under systemd, and after a wrapper that died', async t => {
    for (const [job, wrapper] of /** @type {const} */ ([
      [{ launcher: 'systemd' }, {}],
      [{ launcher: 'systemd', stopping: null }, { died: true }],
      [{ stopping: null }, { died: true }],
    ])) {
      const { runtime, item } = await stopped(job);
      if (item.pid?.startTime === null) {
        t.skip(skip || 'cannot read the process start time from /proc');

        return;
      }
      const left = await bystander(t, { jobId: item.id });

      await endLeftovers(runtime, item, wrapper);

      assert.equal(isAlive(left), false);
    }
  });

  it('leaves a process that carries no job id or started before the job', async t => {
    const none = await bystander(t);
    const { runtime, item } = await stopped();
    const before = await bystander(t, { jobId: item.id });
    const began = await processStartTime(before);
    if (began === null) {
      t.skip(skip || 'cannot read the process start time from /proc');

      return;
    }
    const later = { ...item.pid, startTime: began + 1 };

    await endLeftovers(
      runtime,
      /** @type {TrackedJob} */ ({ ...item, pid: later })
    );

    assert.ok(isAlive(none));
    assert.ok(isAlive(before));
  });
});

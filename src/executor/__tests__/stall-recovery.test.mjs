import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { basename } from 'node:path';
import { describe, it } from 'node:test';

import { unavailable } from '#core/errors.mjs';
import {
  createExecutorHarness,
  isAlive,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { STALL_SAMPLE_MS } from '../stall.mjs';
import {
  agentOf,
  enqueueSleeper,
  pass,
  quiet,
} from './fixtures/quiet-jobs.mjs';

describe('a job whose agent hangs', () => {
  it('is stopped with its processes, run again and parked after its last attempt with one alert', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueSleeper(h, {
      sleepMs: 120_000,
      maxAttempts: 2,
      stallTimeoutMin: 1,
    });
    const executor = h.executor({ sampleJobActivity: quiet });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const first = await agentOf(h, job.id);

    await pass(h, 40, async () => h.eventsOf('job.requeued').length > 0);
    await waitUntil(async () => !isAlive(first), {
      what: 'the hung agent to be stopped',
    });
    const [requeued] = h.eventsOf('job.requeued');
    assert.equal(requeued.data.reason, 'retry');
    assert.match(
      String(requeued.data.error),
      /^stalled: no output and no processor use for 1 min, so Vespiary stopped it\./
    );
    assert.deepEqual(h.eventsOf('job.parked'), []);

    const second = await agentOf(h, job.id, first);
    const logs = await readdir(h.paths.job(job.id).dir);
    const output = basename(h.paths.job(job.id).output);
    assert.ok(
      logs.some(name => name.startsWith(`${output}.`)),
      `the log of the first attempt is kept: ${logs.join(', ')}`
    );

    await pass(h, 40, async () => h.eventsOf('job.parked').length > 0);
    const parked = await waitForState(h.services, job.id, ['parked', 'failed']);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.attempts, 2);
    assert.equal(parked.failureKind, 'stalled');
    assert.match(parked.error ?? '', /raise swarm\.stallTimeoutMin$/);
    assert.equal(h.eventsOf('job.parked').length, 1);
    assert.equal(h.eventsOf('job.parked')[0].data.reason, 'attempts');
    assert.equal(h.eventsOf('job.requeued').length, 1);
    await waitUntil(async () => !isAlive(second), {
      what: 'the second agent to be stopped',
    });
  });

  it('is left to finish when it only takes long and its processes work', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueSleeper(h, {
      sleepMs: 4000,
      maxAttempts: 1,
      stallTimeoutMin: 1,
    });
    let cpuUsec = 0;
    const executor = h.executor({
      sampleJobActivity: async () => {
        cpuUsec += 10e6;

        return { cpuUsec, ioBytes: 1 };
      },
    });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    await agentOf(h, job.id);

    await pass(h, 40, async () => {
      const now = await h.services.jobs.get(job.id);

      return now.state !== 'running';
    });
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.ok(cpuUsec > 20e6, 'the job was looked at while it ran');
  });

  it('is left alone while a sub-job of it is not done', async t => {
    // One job at a time, so that the sub-job stays queued.
    const h = await createExecutorHarness({ maxConcurrentJobs: 1 });
    const job = await enqueueSleeper(h, {
      sleepMs: 120_000,
      maxAttempts: 1,
      stallTimeoutMin: 1,
    });
    const executor = h.executor({ sampleJobActivity: quiet });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const agent = await agentOf(h, job.id);
    const child = await h.services.queue.enqueue(
      { project: 'demo', title: 'Part', prompt: 'x', parent: job.id },
      { by: `job:${job.id}` }
    );

    await pass(h, 8);
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'running');
    assert.ok(isAlive(agent));

    await h.services.queue.cancel(child.id, { by: 'test' });
    await pass(h, 40, async () => {
      const now = await h.services.jobs.get(job.id);

      return now.state !== 'running';
    });
    const ended = await waitForState(h.services, job.id, ['parked', 'failed']);
    assert.equal(ended.failureKind, 'stalled');
  });

  it('does not keep the other jobs from being looked at while its primary does not answer', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueSleeper(h, {
      sleepMs: 120_000,
      maxAttempts: 1,
      stallTimeoutMin: 1,
    });
    const other = await h.services.queue.enqueue(
      { project: 'demo', title: 'Busy', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    const { queue } = h.services;
    const { waits } = queue;
    const answer = Promise.withResolvers();
    let asked = 0;
    queue.waits = async () => {
      asked += 1;
      await answer.promise;
      throw unavailable('no answer');
    };
    let looks = 0;
    const executor = h.executor({
      sampleJobActivity: async (/** @type {{ id: string }} */ item) => {
        if (item.id !== other.id) {
          return quiet();
        }
        looks += 1;

        return { cpuUsec: looks * 60e6, ioBytes: 1 };
      },
    });
    t.after(async () => {
      answer.resolve(undefined);
      queue.waits = waits;
      answer.resolve(null);
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    await waitForState(h.services, other.id, ['running']);
    await agentOf(h, job.id);
    await agentOf(h, other.id);

    await waitUntil(
      async () => {
        if (asked > 0) {
          return true;
        }
        await executor.beat();
        h.clock.advance(STALL_SAMPLE_MS);
        return false;
      },
      { intervalMs: 450, what: 'the quiet job to ask the primary' }
    );
    assert.equal(asked, 1);
    // Keep the request pending through two samples, so a pass already in
    // progress when the request started cannot satisfy the test by itself.
    for (let sample = 0; sample < 2; sample += 1) {
      const before = looks;
      await executor.beat();
      h.clock.advance(STALL_SAMPLE_MS);
      await waitUntil(() => looks > before, {
        what: 'the other job to be sampled while the primary is silent',
      });
    }
    assert.equal(asked, 1);
  });
});

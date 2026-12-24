import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { describe, it } from 'node:test';

import { readJson, writeJsonAtomic } from '#core/fs.mjs';
import {
  createExecutorHarness,
  isAlive,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { stateFile } from '../state.mjs';
import {
  agentOf,
  enqueueSleeper,
  pass,
  pidsOf,
  quiet,
  realTraffic,
} from './fixtures/quiet-jobs.mjs';

/** @import { Socket } from 'node:net' */
/** @import { TestContext } from 'node:test' */
/** @typedef {Awaited<ReturnType<typeof createExecutorHarness>>} Harness */

/** More each second than a waiting program moves, less than a model sends. */
const TRICKLE = { bytes: 64, everyMs: 50 };

/**
 * A server that is slow to answer: it holds every call until the test ends it.
 *
 * @param {TestContext} t - The test, which closes it
 * @returns {Promise<{ port: string, call: () => Promise<Socket> }>} Its port,
 * and the call the agent made
 */
const slowServer = async t => {
  /** @type {Socket[]} */
  const calls = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    calls.push(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    calls.forEach(socket => socket.destroy());
    server.close();
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );

  return {
    port: String(port),
    async call() {
      await waitUntil(async () => calls.length > 0, { what: 'the call' });

      return calls[0];
    },
  };
};

/**
 * Whether this host tells what bytes a process moved.
 *
 * @param {TestContext} t - The test, skipped where it does not
 * @returns {Promise<boolean>} True where it does
 */
const readsTraffic = async t => {
  try {
    await access('/proc/self/io');

    return true;
  } catch {
    t.skip('no /proc on this host');

    return false;
  }
};

/**
 * @param {Harness} h - The harness
 * @param {string} jobId - The job
 * @returns {Promise<void>} Once the job no longer runs
 */
const untilEnded = (h, jobId) =>
  pass(h, 40, async () => {
    const now = await h.services.jobs.get(jobId);

    return now.state !== 'running';
  });

describe('a job whose agent waits for a slow call without a word', () => {
  it('is left alone while the answer still arrives, and goes on after it', async t => {
    const can = await readsTraffic(t);
    if (!can) {
      return;
    }
    const h = await createExecutorHarness();
    const server = await slowServer(t);
    const job = await enqueueSleeper(h, {
      maxAttempts: 1,
      stallTimeoutMin: 2,
      env: { FAKE_AGENT_CALL: server.port },
    });
    const traffic = realTraffic();
    const executor = h.executor({ sampleJobActivity: traffic.sample });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const agent = await agentOf(h, job.id);
    const call = await server.call();
    const sending = setInterval(
      () => call.write(Buffer.alloc(TRICKLE.bytes)),
      TRICKLE.everyMs
    );
    t.after(() => clearInterval(sending));

    // Three times the looks after which a quiet job is stopped, however slow
    // this host is.
    await pass(h, 120, async () => traffic.looks() >= 12);
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'running', waiting.error ?? '');
    assert.ok(isAlive(agent), 'its agent still waits for the answer');
    assert.ok(traffic.looks() >= 12, `looked ${traffic.looks()} times`);

    clearInterval(sending);
    call.end();
    await untilEnded(h, job.id);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.deepEqual(h.eventsOf('job.requeued'), []);
  });

  it('is left alone when each silence ends before the limit, however long they are together', async t => {
    const can = await readsTraffic(t);
    if (!can) {
      return;
    }
    const h = await createExecutorHarness();
    const server = await slowServer(t);
    const job = await enqueueSleeper(h, {
      maxAttempts: 1,
      stallTimeoutMin: 3,
      env: { FAKE_AGENT_CALL: server.port },
    });
    const traffic = realTraffic();
    const executor = h.executor({ sampleJobActivity: traffic.sample });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const agent = await agentOf(h, job.id);
    const call = await server.call();

    // Four silences of a minute and a half, with a part of the answer between.
    for (let part = 0; part < 4; part += 1) {
      await pass(h, 3);
      call.write(Buffer.alloc(16 * 1024));
    }
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'running', waiting.error ?? '');
    assert.ok(isAlive(agent), 'its agent still waits for the answer');

    call.end();
    await untilEnded(h, job.id);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.deepEqual(h.eventsOf('job.requeued'), []);
  });

  it('is stopped when nothing arrives for as long as a job may be quiet, whatever its wrapper reads meanwhile', async t => {
    const can = await readsTraffic(t);
    if (!can) {
      return;
    }
    const h = await createExecutorHarness();
    const server = await slowServer(t);
    const job = await enqueueSleeper(h, {
      maxAttempts: 1,
      stallTimeoutMin: 1,
      env: {
        FAKE_AGENT_CALL: server.port,
        // The wrapper looks at what its agent wrote here again and again.
        FAKE_AGENT_STDERR: 'a warning the agent printed before it went quiet',
      },
    });
    const traffic = realTraffic();
    const executor = h.executor({ sampleJobActivity: traffic.sample });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const agent = await agentOf(h, job.id);
    await server.call();

    await untilEnded(h, job.id);
    const ended = await waitForState(h.services, job.id, ['parked', 'failed']);
    assert.equal(ended.failureKind, 'stalled', ended.error ?? '');
    await waitUntil(async () => !isAlive(agent), {
      what: 'the hung agent to be stopped',
    });
  });
});

/**
 * Runs a job, stops the executor and leaves what a stop for hanging keeps.
 *
 * @param {TestContext} t - The test
 * @returns {Promise<{ h: Harness, jobId: string, wrapper: number, agent: number }>}
 * The harness, the job and its processes, which still run
 */
const stoppedMidway = async t => {
  const h = await createExecutorHarness();
  const job = await enqueueSleeper(h, {
    sleepMs: 120_000,
    maxAttempts: 1,
    // Nothing is taken for hung after the restart: only what was kept counts.
    stallTimeoutMin: 0,
  });
  const first = h.executor({ sampleJobActivity: quiet });
  t.after(async () => {
    await first.stop();
    await h.cleanup();
  });
  await first.start();
  await waitForState(h.services, job.id, ['running']);
  const info = await pidsOf(h, job.id);
  await first.stop();
  const file = stateFile(h.paths, job.id);
  const state = await readJson(file, null);
  await writeJsonAtomic(file, { ...state, stalledMin: 45 });

  return { h, jobId: job.id, wrapper: info.pid, agent: info.agentPid };
};

/**
 * @param {TestContext} t - The test
 * @param {Harness} h - The harness
 * @param {string} jobId - The job
 * @returns {Promise<void>} Once a new executor ended the job as hung
 */
const endsAsStalled = async (t, h, jobId) => {
  const second = h.executor({ sampleJobActivity: quiet });
  t.after(() => second.stop());
  await second.start();
  const ended = await waitForState(h.services, jobId, ['parked', 'failed']);
  assert.equal(ended.failureKind, 'stalled', ended.error ?? '');
  assert.match(
    ended.error ?? '',
    /^stalled: no output and no processor use for 45 min, so Vespiary stopped it\./
  );
};

describe('a job stopped as hung while the daemon restarts', () => {
  it('is still stopped, and ends as hung', async t => {
    const { h, jobId, agent } = await stoppedMidway(t);
    assert.ok(isAlive(agent), 'the agent outlives the executor');

    await endsAsStalled(t, h, jobId);
    await waitUntil(async () => !isAlive(agent), {
      what: 'the hung agent to be stopped',
    });
  });

  it('ends as hung when its processes were gone before the daemon was back', async t => {
    const { h, jobId, wrapper, agent } = await stoppedMidway(t);
    // What the stop had sent when the daemon went down.
    process.kill(wrapper, 'SIGTERM');
    await waitUntil(async () => !isAlive(wrapper) && !isAlive(agent), {
      what: 'the job to stop',
    });

    await endsAsStalled(t, h, jobId);
  });
});

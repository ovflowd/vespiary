import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { writeJsonAtomic } from '#core/fs.mjs';
import { VERSION } from '#core/version.mjs';
import { finish } from '#executor/finish.mjs';
import { newTrackedJob } from '#executor/job-files.mjs';
import { retryUsage, saveUsage } from '#executor/job-usage.mjs';
import { heartbeat } from '#executor/monitor.mjs';
import { createRuntime } from '#executor/runtime.mjs';
import { freshState, loadState, saveState } from '#executor/state.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

import { createClusterModule } from '../index.mjs';
import { getRemoteQueue } from '../queue.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @param {number} inputTokens - Total so far */
const usage = inputTokens => [
  {
    model: 'claude-sonnet-4-6',
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: null,
  },
];

/**
 * Start a remote attempt and leave the wrapper's final status for finish().
 * @param {import('node:test').TestContext} t - Test cleanup
 * @param {number} live - Tokens reported before the wrapper exits
 * @param {'cancelled' | 'succeeded' | 'queued' | 'refresh'} [outcome] - How it ends
 */
const attemptFixture = async (t, live, outcome = 'cancelled') => {
  const primary = await startTestDaemon({ modules: [createClusterModule()] });
  t.after(() => primary.stop());
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  await createProject(primary.services, 'demo');
  const { token } = await primary.services.tokens.create({
    label: 'sat',
    role: 'node',
  });
  const nodeId = 'n_usage';
  Object.assign(h.ctx.config.cluster, {
    mode: 'satellite',
    primaryUrl: primary.url,
    nodeToken: token,
    transport: 'https',
  });
  const ctx = { ...h.ctx, nodeId };
  const client = getRemoteQueue(ctx);
  assert.ok(client);
  await client.join({ nodeId, name: 'sat', version: VERSION });
  const runtime = createRuntime(
    ctx,
    {},
    { release: item => runtime.tracked.delete(item.id) }
  );
  const { queue } = primary.services;
  await queue.enqueue(
    { project: 'demo', title: 'usage', prompt: 'p', maxAttempts: 2 },
    { by: 'test' }
  );
  const job = await client.lease({ capacity: 1 });
  assert.ok(job);
  const item = newTrackedJob(ctx.clock, job, freshState(job));
  runtime.tracked.set(job.id, item);
  item.state.phase = 'launched';
  await saveState(h.paths, item);
  await client.markRunning(job.id, item.token, {
    pid: 4242,
    attempt: item.state.attempt,
  });
  if (live) {
    await saveUsage(runtime, item, usage(live));
  }
  const totals = () => primary.services.usage.totals({ jobId: job.id });
  const before = await totals();
  assert.equal(before.inputTokens, live);
  if (outcome === 'cancelled') {
    await queue.cancel(job.id, { by: 'test' });
    if (live) {
      item.stopping = 'cancelled';
    } else {
      await heartbeat(runtime);
      assert.equal(item.stopping, 'lost');
    }
  } else if (outcome === 'refresh') {
    item.stopping = 'lost';
  }
  const stopped = item.stopping !== null;
  const files = h.paths.job(job.id);
  await mkdir(files.dir, { recursive: true });
  await writeJsonAtomic(files.status, {
    attempt: item.state.attempt,
    exitCode: stopped ? null : Number(outcome === 'queued'),
    signal: stopped ? 'SIGTERM' : null,
    reason: stopped ? 'cancelled' : 'exit',
    error: null,
    isError: false,
    sessionId: null,
    resultText: '',
    usage: usage(25),
    startedAt: 1,
    finishedAt: 2,
  });
  return { runtime, item, primary, totals, client };
};

describe('satellite usage across settlement', () => {
  for (const [outcome, scenario] of /** @type {const} */ ([
    ['succeeded', 'completion'],
    ['queued', 'a requeue'],
    ['refresh', 'a hook refresh'],
  ])) {
    it(`retries a failed final report after ${scenario}`, async t => {
      const { runtime, item, primary, totals, client } = await attemptFixture(
        t,
        10,
        outcome
      );
      const write = t.mock.method(runtime.usage, 'record');
      write.mock.mockImplementationOnce(async () => {
        throw new Error('offline');
      });
      await finish(runtime, item);
      assert.equal(item.state.usageRecorded, false);
      const job = await primary.services.jobs.get(item.id);
      const refresh = outcome === 'refresh';
      assert.equal(job.state, refresh ? 'running' : outcome);
      if (refresh) {
        const attempt = randomUUID();
        await client.markRunning(item.id, item.token, { attempt });
        await client.usage.record({
          jobId: item.id,
          provider: job.provider,
          role: 'swarm',
          snapshot: { attempt, leaseToken: item.token, entries: usage(5) },
        });
      }
      const conflict = { code: 'E_CONFLICT' };
      const report = {
        jobId: item.id,
        provider: job.provider,
        role: /** @type {const} */ ('swarm'),
        snapshot: {
          attempt: item.state.attempt,
          leaseToken: item.token,
          entries: usage(99),
        },
      };
      await assert.rejects(client.usage.record(report), conflict);
      write.mock.resetCalls();
      await retryUsage(runtime);
      await retryUsage(runtime);
      const final = await totals();
      assert.equal(final.inputTokens, refresh ? 30 : 25);
      assert.equal(final.records, refresh ? 2 : 1);
      assert.equal(write.mock.callCount(), 1);
      const replay = await saveUsage(runtime, item, usage(25), true);
      assert.equal(replay, true);
      if (refresh) {
        await assert.rejects(
          client.markRunning(item.id, item.token, {
            attempt: item.state.attempt,
          }),
          conflict
        );
      }
      await assert.rejects(
        client.usage.record({
          ...report,
          snapshot: { ...report.snapshot, final: true },
        }),
        conflict
      );
    });
  }

  it('acknowledges an already recorded final after a hook refresh', async t => {
    const { runtime, item, client, totals } = await attemptFixture(
      t,
      10,
      'refresh'
    );
    await finish(runtime, item);
    assert.equal(item.state.usageRecorded, true);
    await client.markRunning(item.id, item.token, { attempt: randomUUID() });
    const replay = await saveUsage(runtime, item, usage(25), true);
    assert.equal(replay, true);
    const final = await totals();
    assert.equal(final.inputTokens, 25);
    assert.equal(final.records, 1);
  });

  it('rejects legacy usage from another node for a cancelled job', async t => {
    const { primary, item, totals, client } = await attemptFixture(t, 0);
    const { token } = await primary.services.tokens.create({
      label: 'other',
      role: 'node',
    });
    const other = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await other.join({ nodeId: 'n_other', name: 'other', version: VERSION });
    for (const satellite of [other, client]) {
      await assert.rejects(
        satellite.usage.record({
          jobId: item.id,
          nodeId: 'n_usage',
          provider: 'codex',
          role: 'swarm',
          inputTokens: 7,
        }),
        { code: 'E_CONFLICT' }
      );
    }
    const final = await totals();
    assert.equal(final.inputTokens, 0);
  });
});

describe('cancelled satellite usage', () => {
  for (const live of [10, 0]) {
    it(`reconciles 25 final tokens after ${live} live tokens`, async t => {
      const { runtime, item, primary, totals } = await attemptFixture(t, live);
      await finish(runtime, item);
      const final = await totals();
      assert.equal(final.inputTokens, 25);
      assert.equal(final.records, 1);
      assert.equal(item.state.usageRecorded, true);
      const job = await primary.services.jobs.get(item.id);
      assert.equal(job.state, 'cancelled');
    });
  }

  it('only accepts the original node, lease and attempt, once', async t => {
    const { runtime, item, primary, totals, client } = await attemptFixture(
      t,
      0
    );
    const { token } = await primary.services.tokens.create({
      label: 'other',
      role: 'node',
    });
    const other = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await other.join({ nodeId: 'n_other', name: 'other', version: VERSION });
    const snapshot = {
      attempt: item.state.attempt,
      entries: usage(90),
      leaseToken: item.token,
      final: true,
    };
    const report = {
      provider: item.state.job.provider,
      role: 'swarm',
      jobId: item.id,
      nodeId: runtime.ctx.nodeId,
      snapshot,
    };
    const conflict = { code: 'E_CONFLICT' };
    await assert.rejects(other.usage.record(report), conflict);
    for (const change of [
      { leaseToken: 'stale' },
      { attempt: 'wrong' },
      { final: false },
    ]) {
      await assert.rejects(
        client.usage.record({
          ...report,
          snapshot: { ...snapshot, ...change },
        }),
        conflict
      );
    }
    await assert.rejects(
      client.usage.record({
        ...report,
        snapshot: { ...snapshot, leaseToken: undefined },
      }),
      { code: 'E_INVALID' }
    );
    await finish(runtime, item);
    await assert.rejects(client.usage.record(report), conflict);
    await assert.rejects(client.complete(item.id, item.token, {}), conflict);
    const final = await totals();
    assert.equal(final.inputTokens, 25);
    assert.equal(final.records, 1);
  });

  it('keeps a delayed final separate from a new lease on the same node', async t => {
    const { runtime, item, primary, totals, client } = await attemptFixture(
      t,
      10
    );
    await primary.services.queue.retry(item.id, { by: 'test' });
    const next = await client.lease({ capacity: 1 });
    assert.ok(next);
    const attempt = item.state.attempt;
    await client.markRunning(next.id, next.leaseToken, { attempt });
    await client.usage.record({
      jobId: next.id,
      provider: next.provider,
      role: 'swarm',
      snapshot: { attempt, leaseToken: next.leaseToken, entries: usage(5) },
    });
    await finish(runtime, item);
    const final = await totals();
    assert.equal(final.records, 2);
    assert.equal(final.inputTokens, 30);
    await client.heartbeat(next.id, next.leaseToken);
  });

  it('keeps the executor state if the pending report cannot be saved', async t => {
    const { runtime, item } = await attemptFixture(t, 0);
    runtime.usage = {
      record: async () => {
        throw new Error('offline');
      },
    };
    t.mock.method(runtime.ctx.services.kv, 'set', async () => {
      throw new Error('store unavailable');
    });
    await finish(runtime, item);
    const state = await loadState(runtime.paths, item.id);
    assert.equal(state?.usageRecorded, false);
    assert.equal(state?.attempt, item.state.attempt);
  });

  it('recovers a failed final write and a lost acknowledgement after restart', async t => {
    const { runtime, item, totals } = await attemptFixture(t, 10);
    runtime.usage = {
      record: async () => {
        throw new Error('offline');
      },
    };
    await finish(runtime, item);
    assert.equal(item.state.usageRecorded, false);
    assert.equal(runtime.tracked.size, 0);
    const restarted = createRuntime(runtime.ctx, {}, { release: () => {} });
    const usageService = restarted.usage;
    let writes = 0;
    restarted.usage = {
      record: async report => {
        const id = await usageService.record(report);
        writes++;
        if (writes === 1) {
          throw new Error('ack lost');
        }
        return id;
      },
    };
    await retryUsage(restarted);
    const first = await totals();
    assert.equal(first.inputTokens, 25);
    await retryUsage(restarted);
    await retryUsage(restarted);
    assert.equal(writes, 2);
    const final = await totals();
    assert.deepEqual(final, first);
  });
});

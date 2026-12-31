/** @import { ExecutorHarness, TestDaemon } from '#test/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from '#executor/types.d.ts' */
/** @import { RemoteLeasedJob, RemoteQueueClient } from '../types.d.ts' */
/** @import { UsageTotals } from '#services/usage-models.d.ts' */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { readTextFile } from '#core/fs.mjs';
import { VERSION } from '#core/version.mjs';
import { finish } from '#executor/finish.mjs';
import { newTrackedJob, readStatus } from '#executor/job-files.mjs';
import { retryUsage, saveUsage } from '#executor/job-usage.mjs';
import { launch } from '#executor/launch.mjs';
import { heartbeat, monitor } from '#executor/monitor.mjs';
import { createRuntime } from '#executor/runtime.mjs';
import { freshState, loadState, saveState } from '#executor/state.mjs';
import { createGitModule } from '#git/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createClusterModule } from '../index.mjs';
import { getRemoteQueue } from '../queue.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { TestContext } from 'node:test' */

/**
 * @param {number} inputTokens - Total so far
 * @returns {{ model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; costUsd: null; }[]}
 */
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
 * Set up a real satellite client and lease a job from its primary.
 * @param {TestContext} t - Test cleanup
 * @param {number} [leaseTtlMs] - Short lease for an explicit expiry
 * @returns {Promise<{ h: ExecutorHarness; runtime: ExecutorRuntime; job: RemoteLeasedJob; primary: TestDaemon; totals: () => Promise<UsageTotals>; client: RemoteQueueClient; }>}
 */
const satelliteFixture = async (t, leaseTtlMs) => {
  const primary = await startTestDaemon({
    modules: [createClusterModule(), createGitModule()],
    queue: { leaseTtlMs },
  });
  t.after(() => primary.stop());
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  await primary.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: h.paths.home,
  });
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
  const joining = createRemoteQueueClient({ primaryUrl: primary.url, token });
  await joining.join({ nodeId, name: 'sat', version: VERSION });
  const runtime = createRuntime(
    ctx,
    {
      wrapperArgv: (id, home) => [
        process.execPath,
        join(import.meta.dirname, '../../__tests__/fixtures/wrapper-entry.mjs'),
        id,
        home,
      ],
    },
    { release: item => runtime.tracked.delete(item.id) }
  );
  const { queue } = primary.services;
  await queue.enqueue(
    {
      project: 'demo',
      title: 'usage',
      prompt: 'p',
      provider: 'claude',
      maxAttempts: 2,
      mode: 'ro',
    },
    { by: 'test' }
  );
  const job = await client.lease({ capacity: 1 });
  assert.ok(job);
  const totals = () => primary.services.usage.totals({ jobId: job.id });
  return { h, runtime, job, primary, totals, client };
};

/**
 * Register an attempt and leave the wrapper's final status for finish().
 * @param {TestContext} t - Test cleanup
 * @param {number} live - Tokens reported before the wrapper exits
 * @param {'cancelled' | 'succeeded' | 'queued' | 'refresh'} [outcome] - How it ends
 * @returns {Promise<{ h: ExecutorHarness; runtime: ExecutorRuntime; item: TrackedJob; primary: TestDaemon; totals: () => Promise<UsageTotals>; client: RemoteQueueClient; }>}
 */
const attemptFixture = async (t, live, outcome = 'cancelled') => {
  const { h, runtime, job, primary, totals, client } =
    await satelliteFixture(t);
  const item = newTrackedJob(runtime.ctx.clock, job, freshState(job));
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
  const before = await totals();
  assert.equal(before.inputTokens, live);
  if (outcome === 'cancelled') {
    await primary.services.queue.cancel(job.id, { by: 'test' });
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
  return { h, runtime, item, primary, totals, client };
};

describe('satellite usage across settlement', () => {
  for (const outcome of ['cancelled', 'expired']) {
    it(`retries a replacement's final usage after its lease is ${outcome}`, async t => {
      const { h, runtime, item, primary, totals, client } =
        await attemptFixture(t, 10, 'refresh');
      await finish(runtime, item);
      assert.equal(item.state.usageRecorded, true);

      const pause = join(h.paths.home, 'pause');
      await writeFile(pause, '');
      t.after(() => rm(pause, { force: true }));
      await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause });
      const markRunning = runtime.queue.markRunning;
      /** @type {typeof markRunning} */
      const markRunningWithoutPid = async (id, token, info) => {
        if (typeof info?.pid === 'number') {
          throw new Error('process registration unavailable');
        }
        return markRunning(id, token, info);
      };
      t.mock.method(runtime.queue, 'markRunning', markRunningWithoutPid);
      const [job] = await client.leasedBy();
      assert.equal(job?.state, 'running');
      await launch(runtime, { ...item.state.job, ...job, restart: {} });
      const replacement = runtime.tracked.get(item.id);
      assert.ok(replacement?.pid);
      await waitUntil(
        async () => {
          const stdout = await readTextFile(h.paths.job(item.id).output);
          return stdout?.includes('"inputTokens":1500');
        },
        { what: 'the replacement to emit usage' }
      );
      const before = await totals();
      assert.equal(before.inputTokens, 25);

      if (outcome === 'expired') {
        const running = await primary.services.jobs.get(item.id);
        const { leaseExpiresAt } = running;
        assert.ok(leaseExpiresAt);
        t.mock.method(
          primary.daemon.ctx.clock,
          'now',
          () => leaseExpiresAt + 1
        );
        const { requeued } = await primary.services.queue.reclaimExpired();
        assert.deepEqual(requeued, [item.id]);
      } else {
        await primary.services.queue.cancel(item.id, { by: 'test' });
      }
      await heartbeat(runtime);
      assert.equal(replacement.stopping, 'lost');
      await waitUntil(() => readStatus(runtime.paths, replacement), {
        what: 'the replacement to stop',
      });
      const finalStatus = await readStatus(runtime.paths, replacement);
      assert.equal(finalStatus?.usage[0]?.inputTokens, 1500);

      const write = t.mock.method(runtime.usage, 'record');
      write.mock.mockImplementationOnce(async () => {
        throw new Error('usage unavailable');
      });
      await finish(runtime, replacement);
      assert.equal(replacement.state.usageRecorded, false);
      await retryUsage(runtime);
      await retryUsage(runtime);
      const final = await totals();
      assert.equal(final.inputTokens, 1525);
      assert.equal(final.records, 2);
      assert.equal(write.mock.callCount(), 2);

      const replay = await saveUsage(runtime, item, usage(25), true);
      assert.equal(replay, true);
      const afterReplay = await totals();
      assert.deepEqual(afterReplay, final);
    });
  }

  for (const [outcome, exitCode] of /** @type {const} */ ([
    ['succeeded', 0],
    ['queued', 1],
    ['expired', 0],
  ])) {
    it(`retries final usage after ${outcome} when launch registration failed`, async t => {
      const expired = outcome === 'expired';
      const { h, runtime, job, primary, totals, client } =
        await satelliteFixture(t, expired ? 1 : undefined);
      await h.agentEnv({ FAKE_AGENT_EXIT: String(exitCode) });
      t.mock.method(runtime.queue, 'markRunning', async () => {
        throw new Error('registration unavailable');
      });
      const write = t.mock.method(runtime.usage, 'record');
      write.mock.mockImplementationOnce(async () => {
        throw new Error('usage unavailable');
      });
      await launch(runtime, job);
      const pending = await primary.services.jobs.get(job.id);
      assert.equal(pending.state, 'leased', pending.error ?? undefined);
      const item = runtime.tracked.get(job.id);
      assert.ok(item);
      await waitUntil(() => readStatus(runtime.paths, item), {
        what: 'the fake agent to exit',
      });
      const status = await readStatus(runtime.paths, item);
      const stderr = await readFile(h.paths.job(job.id).stderr, 'utf8');
      assert.equal(status?.usage[0]?.inputTokens, 1500, stderr);
      if (expired) {
        const { requeued } = await primary.services.queue.reclaimExpired();
        assert.deepEqual(requeued, [job.id]);
        await heartbeat(runtime);
        assert.equal(item.stopping, 'lost');
      }
      await finish(runtime, item);
      const settled = await primary.services.jobs.get(job.id);
      assert.equal(settled.state, expired ? 'queued' : outcome);
      assert.equal(item.state.usageRecorded, false);
      const report = {
        jobId: job.id,
        provider: job.provider,
        role: 'swarm',
        snapshot: {
          attempt: randomUUID(),
          leaseToken: item.token,
          entries: usage(99),
          final: true,
        },
      };
      if (!expired) {
        await assert.rejects(client.usage.record(report), {
          code: 'E_CONFLICT',
        });
      }
      write.mock.resetCalls();
      await retryUsage(runtime);
      await retryUsage(runtime);
      const final = await totals();
      assert.equal(final.inputTokens, 1500);
      assert.equal(final.records, 1);
      assert.equal(write.mock.callCount(), 1);
      await assert.rejects(client.usage.record(report), { code: 'E_CONFLICT' });
    });
  }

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
    it(`retries a final after deleting history with ${live} live tokens`, async t => {
      const { runtime, item, primary, totals, client } = await attemptFixture(
        t,
        live
      );
      const deleted = await primary.services.jobs.remove(
        { ids: [item.id] },
        { by: 'test' }
      );
      assert.equal(deleted.deleted, 1);
      const write = t.mock.method(runtime.usage, 'record');
      write.mock.mockImplementationOnce(async () => {
        throw new Error('usage unavailable');
      });
      await finish(runtime, item);
      assert.equal(item.state.usageRecorded, false);
      const [report] = write.mock.calls[0].arguments;
      assert.ok(report.snapshot);
      for (const change of [
        { attempt: randomUUID() },
        { leaseToken: 'stale' },
        { final: false },
      ]) {
        await assert.rejects(
          client.usage.record({
            ...report,
            snapshot: { ...report.snapshot, ...change },
          }),
          { code: 'E_CONFLICT' }
        );
      }
      write.mock.resetCalls();
      await retryUsage(runtime);
      await retryUsage(runtime);
      const first = await totals();
      assert.equal(first.inputTokens, 25);
      assert.equal(first.records, 1);
      assert.equal(write.mock.callCount(), 1);
      const replay = await saveUsage(runtime, item, usage(25), true);
      assert.equal(replay, true);
      const final = await totals();
      assert.deepEqual(final, first);
    });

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

it('keeps the lease through a two-minute outage and fences before five minutes', async t => {
  const { h, runtime, job, primary } = await satelliteFixture(t);
  const item = newTrackedJob(h.clock, job, freshState(job));
  runtime.tracked.set(job.id, item);
  h.clock.advance(120_000);
  await monitor(runtime);
  assert.equal(item.stopping, null);
  await heartbeat(runtime);
  const renewed = item.renewedAt;
  const now = primary.daemon.ctx.clock.now();
  t.mock.method(
    primary.daemon.ctx.clock,
    'now',
    () => now + h.clock.now() - renewed
  );
  const down = t.mock.method(runtime.queue, 'heartbeat', async () => {
    throw new Error('offline');
  });
  h.clock.advance(120_000);
  await heartbeat(runtime);
  await monitor(runtime);
  const reclaimed = await primary.services.queue.reclaimExpired();
  assert.deepEqual(reclaimed, { requeued: [], parked: [] });
  assert.equal(item.renewedAt, renewed);
  assert.equal(item.stopping, null);
  down.mock.restore();
  await heartbeat(runtime);
  assert.equal(item.renewedAt, h.clock.now());
  h.clock.advance(288_000);
  await monitor(runtime);
  assert.equal(item.stopping, 'lost');
  const held = await primary.services.jobs.get(job.id);
  assert.equal(held.state, 'leased');
  h.clock.advance(12_001);
  const due = await primary.services.queue.reclaimExpired();
  assert.deepEqual(due.requeued, [job.id]);
});

it('uses the old one-minute fence when the primary omits the duration on renewal', async t => {
  const { h, runtime, job } = await satelliteFixture(t);
  const item = newTrackedJob(h.clock, job, freshState(job));
  runtime.tracked.set(job.id, item);
  t.mock.method(runtime.queue, 'heartbeat', async () => ({
    leaseExpiresAt: h.clock.now() + 900_000,
  }));
  await heartbeat(runtime);
  h.clock.advance(48_000);
  await monitor(runtime);
  assert.equal(item.stopping, 'lost');
});

it('an older node stops before a new primary can reassign its job', async t => {
  const { h, runtime, job, client, primary } = await satelliteFixture(t);
  assert.equal(job.leaseTtlMs, 300_000);
  const before = primary.daemon.ctx.clock.now();
  const beat = await client.heartbeat(job.id, job.leaseToken);
  assert.equal(beat.leaseTtlMs, 300_000);
  assert.ok(beat.leaseExpiresAt >= before + 300_000);
  // Model the previous executor, which always used its own 60-second TTL.
  const legacy = createRuntime(
    runtime.ctx,
    { leaseTtlMs: 60_000 },
    { release: () => {} }
  );
  const item = newTrackedJob(h.clock, job, freshState(job));
  legacy.tracked.set(job.id, item);
  h.clock.advance(48_000);
  await monitor(legacy);
  assert.equal(item.stopping, 'lost');
  t.mock.method(primary.daemon.ctx.clock, 'now', () => before + 60_001);
  const early = await primary.services.queue.reclaimExpired();
  assert.deepEqual(early.requeued, []);
  const held = await primary.services.jobs.get(job.id);
  assert.equal(held.leaseNode, job.leaseNode);
});

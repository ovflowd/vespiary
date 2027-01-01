import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';

import { createNodeMonitor } from '#cluster/health.mjs';
import { createExecutorHarness, createSourceRepo } from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { finish } from '../finish.mjs';
import { createRuntime } from '../runtime.mjs';
import { exitedJob, queueEdit } from './fixtures/exited-job.mjs';

/** @import { TestContext } from 'node:test' */

const GIB = 2 ** 30;

/**
 * A disk of 100 GiB whose free room a test sets.
 *
 * @returns {{ free: number, space: () => Promise<{ freeBytes: number, totalBytes: number }> }}
 */
const fakeDisk = (free = GIB / 2) => {
  const disk = {
    free,
    space: async () => ({ freeBytes: disk.free, totalBytes: 100 * GIB }),
  };
  return disk;
};

/** @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @param {string} kind
 * @returns {Array<{ data: Record<string, unknown> }>} */
const alerts = (h, kind) =>
  h.eventsOf('alert').filter(event => event.data.kind === kind);

/** A project with one queued job, cloned from a local repository.
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @returns {Promise<{ id: string }>} */
const queuedJob = async h => {
  const source = await createSourceRepo();
  h.track(source);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
  });
  return h.services.queue.enqueue(
    { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
    { by: 'test' }
  );
};

/**
 * A job whose wrapper died without a status, as on a disk without room.
 *
 * @param {TestContext} t
 * @param {{ free: number }} options
 * @returns {Promise<{ state: string, attempts: number, failureKind?: string, error: string | null }>}
 */
const died = async (t, { free }) => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  await queueEdit(h, false);
  const leased = await h.services.queue.lease({ nodeId: h.nodeId });
  assert.ok(leased);
  const disk = fakeDisk(free);
  const runtime = createRuntime(
    h.ctx,
    { diskSpace: disk.space },
    { release() {} }
  );
  Object.assign(runtime.flags, { running: true, ready: true });
  runtime.workspaces = /** @type {any} */ ({
    repair: async () => [],
    saveUnfinished: async () => {},
  });
  const project = await h.services.projects.get('demo');
  const item = await exitedJob(h, { ...leased, project }, 0);
  await rm(h.paths.job(item.id).status);
  runtime.tracked.set(item.id, item);
  await finish(runtime, item);
  return h.services.jobs.get(leased.id);
};

it('reports a job that dies on a full disk as that and keeps its attempt', async t => {
  const job = await died(t, { free: 1000 });
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 0);
  assert.equal(job.failureKind, 'disk');
  assert.match(job.error ?? '', /disk .* is full/);
  assert.doesNotMatch(job.error ?? '', /crash/);
});

it('counts the same end as an attempt on a disk with room', async t => {
  const job = await died(t, { free: 50 * GIB });
  assert.equal(job.attempts, 1);
  assert.equal(job.failureKind, 'process');
  assert.match(job.error ?? '', /crash/);
});

it('gives a job only so many free retries for a full disk', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  await queueEdit(h, false);
  const { queue } = h.services;
  /** @type {number[]} */
  const attempts = [];
  /** @type {unknown[]} */
  const reasons = [];
  for (let round = 0; round < 4; round += 1) {
    h.clock.advance(60_000);
    const leased = await queue.lease({ nodeId: h.nodeId });
    assert.ok(leased);
    const job = await queue.fail(leased.id, leased.leaseToken, {
      error: 'full',
      kind: 'disk',
      usageLimited: { availableAt: h.clock.now() },
    });
    attempts.push(job.attempts);
    reasons.push(h.eventsOf('job.requeued').at(-1)?.data.reason);
  }
  assert.deepEqual(attempts, [0, 0, 0, 1]);
  assert.deepEqual(reasons, ['disk', 'disk', 'disk', 'retry']);
});

it('leases nothing while the disk is almost full, says so once and goes on again', async t => {
  const h = await createExecutorHarness();
  const disk = fakeDisk();
  const executor = h.executor({ diskSpace: disk.space });
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  const job = await queuedJob(h);
  await executor.start();
  await waitUntil(() => alerts(h, 'executor.disk_full').length > 0);
  await new Promise(resolve => setTimeout(resolve, 400));

  const held = await h.services.jobs.get(job.id);
  assert.equal(held.state, 'queued');
  assert.equal(alerts(h, 'executor.disk_full').length, 1);
  assert.match(
    String(alerts(h, 'executor.disk_full')[0].data.text),
    /almost full/
  );

  disk.free = 50 * GIB;
  await waitUntil(async () => {
    const now = await h.services.jobs.get(job.id);
    return now.state === 'succeeded';
  });
  assert.equal(alerts(h, 'executor.disk_full_works').length, 1);
});

const pool = {
  max: GIB,
  used: 0,
  reserved: 0,
  hostFree: GIB,
  reserve: 0,
  enforcedMax: null,
  pressure: false,
};

it('tells why a job waits while its node has no room', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  await queuedJob(h);
  const { nodes, queue } = h.services;
  await nodes.register({
    id: h.nodeId,
    name: 'box',
    role: 'standalone',
    version: '1.0.0',
  });
  await nodes.heartbeat(h.nodeId, {
    stats: {
      pool: { ...pool, at: h.clock.now(), reason: 'Disk almost full' },
    },
  });
  const listed = await nodes.list();
  const holds = await queue.holds(listed);
  assert.match(Object.keys(holds.reasons).join(), /disk is almost full/);
});

it('raises the alert for a satellite that has no room', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const { nodes } = h.services;
  await nodes.register({
    id: 'n_sat',
    name: 'sat',
    role: 'satellite',
    version: '1.0.0',
  });
  h.clock.advance(1);
  await nodes.heartbeat('n_sat', { stats: { diskProblem: 'almost full' } });
  const monitor = createNodeMonitor(h.ctx);
  await monitor.check();
  await monitor.check();
  assert.equal(alerts(h, 'executor.disk_full').length, 1);
  await nodes.heartbeat('n_sat', { stats: { diskProblem: '' } });
  await monitor.check();
  assert.equal(alerts(h, 'executor.disk_full_works').length, 1);
});

/** @import { TrackedJob } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { unavailable } from '#core/errors.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

import { newTrackedJob } from '../job-files.mjs';
import { heartbeat } from '../monitor.mjs';
import { createRuntime } from '../runtime.mjs';
import { freshState } from '../state.mjs';

/**
 * An executor that holds the leases of some jobs, without running them.
 *
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} harness - The
 * daemon's services
 * @param {number} count - How many
 * @returns {Promise<{ runtime: ReturnType<typeof createRuntime>, items: TrackedJob[] }>}
 * The executor and its jobs
 */
const holding = async ({ ctx, services, clock }, count) => {
  await createProject(services);
  const runtime = createRuntime(ctx, {}, { /** Nothing. */ release() {} });
  const items = [];
  for (let index = 0; index < count; index++) {
    await services.queue.enqueue(
      { title: `Job ${index}`, project: 'demo', prompt: 'p' },
      { by: 'test' }
    );
    const job = await services.queue.lease({ nodeId: ctx.nodeId });
    assert.ok(job);
    const item = newTrackedJob(clock, job, freshState(job));
    runtime.tracked.set(item.id, item);
    items.push(item);
  }
  clock.advance(1_000);
  return { runtime, items };
};

describe('renewing the leases of a node', () => {
  it('writes once for all of them, and stops only the job that lost its own', async () => {
    await using harness = await createExecutorHarness();
    const { services, clock, store } = harness;
    const { runtime, items } = await holding(harness, 4);
    const [first, cancelled, ...others] = items;
    assert.ok(first && cancelled);
    await services.queue.cancel(cancelled.id, { by: 'test' });
    const all = mock.method(store, 'all');
    const run = mock.method(store, 'run');

    await heartbeat(runtime);

    const writes = [...all.mock.calls, ...run.mock.calls]
      .map(call => String(call.arguments[0]))
      .filter(sql => sql.startsWith('UPDATE'));
    assert.equal(writes.length, 1);
    assert.equal(cancelled.stopping, 'lost');
    for (const item of [first, ...others]) {
      const row = await store.get(
        'SELECT lease_expires_at FROM jobs WHERE id = ?',
        [item.id]
      );
      assert.equal(item.stopping, null);
      assert.equal(item.renewedAt, clock.now());
      assert.equal(
        Number(row?.lease_expires_at),
        clock.now() + Number(item.state.job.leaseTtlMs)
      );
    }
  });

  for (const [step, statement] of /** @type {const} */ ([
    ['reading', 'SELECT id, lease_token FROM jobs'],
    ['renewing', 'UPDATE jobs'],
  ])) {
    it(`renews each alone when ${step} them together fails`, async () => {
      await using harness = await createExecutorHarness();
      const { clock, store } = harness;
      const { runtime, items } = await holding(harness, 3);
      const all = store.all.bind(store);
      let failed = 0;
      store.all = async (sql, params) => {
        if (sql.startsWith(statement)) {
          failed += 1;
          throw unavailable('the store is busy');
        }
        return all(sql, params);
      };

      await heartbeat(runtime);

      assert.equal(failed, 1);
      for (const item of items) {
        assert.equal(item.stopping, null);
        assert.equal(item.renewedAt, clock.now());
      }
    });
  }

  it('counts a lease from before it was asked for', async () => {
    await using harness = await createExecutorHarness();
    const { clock, store } = harness;
    const { runtime, items } = await holding(harness, 2);
    const asked = clock.now();
    const all = store.all.bind(store);
    store.all = async (sql, params) => {
      const rows = await all(sql, params);
      // The answer took its time.
      clock.advance(5_000);
      return rows;
    };

    await heartbeat(runtime);

    assert.deepEqual(
      items.map(item => item.renewedAt),
      [asked, asked]
    );
  });

  it('asks a primary for each lease, as its protocol has it', async () => {
    await using harness = await createExecutorHarness();
    const { services, clock } = harness;
    const { runtime, items } = await holding(harness, 2);
    const primary = mock.fn(services.queue.heartbeat);
    // The client of a satellite has no other call.
    Object.assign(runtime, { queue: { heartbeat: primary } });

    await heartbeat(runtime);

    assert.equal(primary.mock.callCount(), 2);
    assert.ok(items.every(item => item.renewedAt === clock.now()));
  });
});

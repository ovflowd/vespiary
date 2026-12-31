import assert from 'node:assert/strict';
import os from 'node:os';
import { describe, it } from 'node:test';

import {
  KV_NODE_LIMITS,
  limitsProblem,
  nodeLimitsSchema,
} from '#config/node-limits.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { ownJobCapacity, viewedJobCapacity } from '../capacity.mjs';
import { jobCpu } from '../limits.mjs';
import {
  followLimits,
  limitsInForce,
  limitsReport,
  ownLimits,
} from '../node-limits.mjs';
import { updatePool } from '../pool/index.mjs';
import { createRuntime } from '../runtime.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */

const GIB = 1024 ** 3;

const UNIT = { memoryMax: 2 * GIB, tasksMax: 2048, cpuQuota: '150%' };

/** @returns {Promise<typeof UNIT>} What a fake systemd says of the unit */
const readUnit = () => Promise.resolve(UNIT);

/**
 * @param {Awaited<ReturnType<typeof createTestServices>>} test - The store
 * @param {{ agentUser?: string | null, capacity?: number | null }} [config] -
 * The node's config.yaml
 * @returns {any} A node, as the limits read it
 */
const nodeOf = (test, { agentUser = null, capacity = null } = {}) => ({
  services: test.services,
  nodeId: 'n1',
  config: { cluster: { capacity }, executor: { agentUser } },
});

describe('node limits', () => {
  it('refuses empty, negative and huge values', () => {
    const wrong = [
      { jobs: -1 },
      { jobs: 100_000 },
      { maxTotal: '0M' },
      { maxTotal: '0%' },
      { maxTotal: '-4G' },
      { reserveForHost: '100%' },
      { loadPerCpu: 0 },
      { memoryMax: '0G' },
      { cores: 0 },
      { cores: -2 },
      { tasksMax: 1 },
      { cpuQuota: '100%' },
    ];

    for (const values of wrong) {
      assert.equal(
        nodeLimitsSchema.safeParse(values).success,
        false,
        JSON.stringify(values)
      );
    }

    const machine = { memory: 16 * GIB, cpus: 4 };
    /** @type {[Record<string, unknown>, RegExp][]} */
    const tooMuch = [
      [{ maxTotal: '32G' }, /Memory for all jobs cannot be more than 16 GiB/],
      [{ maxTotal: '1%' }, /at least 0.5 GiB/],
      [{ memoryMax: '100M' }, /Memory per job must be at least/],
      [{ reserveForHost: '99%' }, /Memory left for the host/],
      [{ cores: 8 }, /Cores per job cannot be more than 4/],
    ];

    for (const [values, message] of tooMuch) {
      assert.match(String(limitsProblem(values, machine)), message);
    }

    const fine = { maxTotal: '90%', memoryMax: '8G', cores: 4, jobs: 0 };
    assert.equal(limitsProblem(fine, machine), null);
  });

  it('shows what a satellite reports as its job limit', () => {
    const row = /** @type {NodeInfo} */ (
      /** @type {unknown} */ ({
        capacity: 2,
        capabilities: ['agents'],
        stats: { nodeLimits: { applied: { jobs: 5 } } },
      })
    );
    const view = viewedJobCapacity(row, { settings: 3, runnerSlots: 1 });

    assert.equal(view.limit, 4);
    assert.equal(view.source, 'dashboard');
  });

  it('takes a new pool size and load limit at the next look, without a restart', async () => {
    await using harness = await createExecutorHarness();
    const runtime = createRuntime(
      harness.ctx,
      {
        getSlice: async () => null,
        sampleSlice: async () => [null, null, null],
        sampleCapacityHost: async () => ({
          memory: { total: 32 * GIB, available: 30 * GIB },
          psi: 0,
          cpus: 4,
          load: 7,
        }),
      },
      { release() {} }
    );
    const before = await updatePool(runtime, 4);
    assert.equal(before.slots.cpu, 0);
    assert.equal(before.reason, 'CPU load');

    await harness.services.kv.set(KV_NODE_LIMITS, harness.ctx.nodeId, {
      maxTotal: '8G',
      reserveForHost: '1G',
      loadPerCpu: 3,
      memoryMax: '2G',
    });
    const after = await updatePool(runtime, 4);
    assert.equal(after.slots.cpu, 5);
    assert.equal(after.max, 8 * GIB);
    assert.equal(after.reserve, GIB);
    assert.equal(after.ceiling, 2 * GIB);
    assert.equal(after.reason, null);
  });

  for (const driver of DRIVERS) {
    describe(driver, () => {
      it('runs with the dashboard over its own settings until they are cleared', async () => {
        await using test = await createTestServices({ driver });
        const ctx = nodeOf(test, { capacity: 2 });
        await test.services.settings.update('executor', {
          limits: { memoryMax: '4G' },
        });
        const own = await limitsInForce(ctx);
        assert.equal(own.limits.memoryMax, '4G');

        const values = { jobs: 6, maxTotal: '50%', memoryMax: '3G', cores: 1 };
        await followLimits(ctx, values);
        const set = await limitsInForce(ctx);
        assert.equal(set.memory.maxTotal, '50%');
        assert.equal(set.memory.reserveForHost, '10%');
        assert.equal(set.limits.memoryMax, '3G');
        assert.equal(set.limits.cpuCores, 1);
        const jobs = await ownJobCapacity(ctx);
        assert.equal(jobs.limit, 6);
        assert.equal(jobs.source, 'dashboard');

        await followLimits(ctx, {});
        const cleared = await limitsInForce(ctx);
        assert.equal(cleared.limits.memoryMax, '4G');
        const back = await ownJobCapacity(ctx);
        assert.equal(back.limit, 2);
        assert.equal(back.source, 'node');
      });

      it('holds a job under what the installed unit allows, and says so', async () => {
        await using test = await createTestServices({ driver });
        const ctx = nodeOf(test, { agentUser: 'agent' });
        await followLimits(ctx, {
          memoryMax: '3G',
          cores: 1,
          tasksMax: 4096,
        });
        const report = /** @type {any} */ (await limitsReport(ctx, readUnit));

        assert.deepEqual(report.above, ['memoryMax', 'tasksMax']);
        assert.equal(report.inForce.memoryMax, String(2 * GIB));
        assert.equal(report.inForce.cores, 1);
        assert.equal(report.inForce.tasksMax, 2048);
        assert.equal(report.own.tasksMax, 2048);
        assert.equal(report.unit, UNIT);
      });

      it('gives a job the cores set, over the own maximum of the node', async () => {
        await using test = await createTestServices({ driver });
        const ctx = nodeOf(test);
        await test.services.settings.update('executor', {
          limits: { cpuQuota: '100%' },
        });
        await followLimits(ctx, { cores: 2 });
        const raised = await limitsInForce(ctx);
        assert.equal(jobCpu(raised.limits, undefined, 16).cpuQuota, '200%');

        await followLimits(ctx, { cores: 0.5 });
        const lowered = await limitsInForce(ctx);
        assert.equal(jobCpu(lowered.limits, undefined, 16).cores, 0.5);
        assert.equal(lowered.limits.cpuQuota, '100%');

        await followLimits(ctx, { cores: 2 });
        const agent = nodeOf(test, { agentUser: 'agent' });
        const held = await limitsInForce(agent, readUnit);
        assert.equal(jobCpu(held.limits, undefined, 16).cpuQuota, '150%');
      });

      it('checks the values again on its own machine', async () => {
        await using test = await createTestServices({ driver });
        const ctx = nodeOf(test);
        const total = Math.ceil(os.totalmem() / GIB);
        await test.services.kv.set(KV_NODE_LIMITS, 'n1', {
          jobs: 9,
          maxTotal: `${total + 64}G`,
        });
        const refused = await ownLimits(ctx);
        assert.deepEqual(refused.set, {});
        assert.match(String(refused.problem), /cannot be more than/);
        const jobs = await ownJobCapacity(ctx);
        assert.equal(jobs.source, 'settings');

        await test.services.kv.set(KV_NODE_LIMITS, 'n1', { newer: true });
        const unread = await ownLimits(ctx);
        assert.match(String(unread.problem), /Update the node/);
      });
    });
  }
});

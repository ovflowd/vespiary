import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createTestServices } from '#test/services.mjs';

import { STALE_AFTER_MS } from '../constants.mjs';
import { clusterView, createNodeMonitor, nodeHealth } from '../health.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * @param {Awaited<ReturnType<typeof createTestServices>>} t
 * @param {{ leader: boolean }} state
 */
const contextFor = (t, state) =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      services: t.services,
      clock: t.clock,
      log: createLogger({ level: 'silent' }),
      nodeId: t.nodeId,
      isLeader: () => state.leader,
    })
  );

describe('node health', () => {
  it('classifies nodes by their last heartbeat', () => {
    const node = /** @type {any} */ ({
      lastSeenAt: 1_000,
      capabilities: ['agents'],
    });
    assert.equal(nodeHealth(node, 1_000 + STALE_AFTER_MS), 'online');
    assert.equal(nodeHealth(node, 1_001 + STALE_AFTER_MS), 'stale');
  });

  it('lets a node that only shares files fall asleep instead of going stale', () => {
    const laptop = /** @type {any} */ ({
      lastSeenAt: 1_000,
      capabilities: ['files'],
    });
    const runnerBox = /** @type {any} */ ({
      lastSeenAt: 1_000,
      capabilities: ['runners', 'files'],
    });
    assert.equal(nodeHealth(laptop, 1_000 + STALE_AFTER_MS), 'online');
    assert.equal(nodeHealth(laptop, 1_001 + STALE_AFTER_MS), 'asleep');
    assert.equal(nodeHealth(runnerBox, 1_001 + STALE_AFTER_MS), 'stale');
  });

  it('alerts once when a node goes stale and once when it is back, only while leader', async () => {
    const t = await createTestServices();
    const state = { leader: false };
    const ctx = contextFor(t, state);
    try {
      await t.services.nodes.register({
        id: 'n_one',
        name: 'one',
        role: 'member',
        version: '1.0.0',
      });
      await t.services.nodes.register({
        id: 'n_two',
        name: 'two',
        role: 'member',
        version: '1.0.0',
      });
      const monitor = createNodeMonitor(ctx);
      t.clock.advance(STALE_AFTER_MS + 1);
      await t.services.nodes.heartbeat('n_one');

      await monitor.check();
      assert.equal(t.eventsOf('alert').length, 0, 'followers do not watch');

      state.leader = true;
      await monitor.check();
      await monitor.check();
      const stale = t.eventsOf('alert').map(event => event.data);
      assert.deepEqual(
        stale.map(data => [data.kind, data.nodeId, data.level]),
        [['node.stale', 'n_two', 'warn']]
      );

      const view = await clusterView(ctx);
      assert.deepEqual(
        view.nodes.map(node => [node.id, node.health]),
        [
          ['n_one', 'online'],
          ['n_two', 'stale'],
        ]
      );

      const failover = createNodeMonitor(ctx);
      await failover.check();
      assert.equal(
        t.eventsOf('alert').length,
        1,
        'a new leader remembers what was already reported'
      );

      await t.services.nodes.heartbeat('n_two');
      await t.services.nodes.setDraining('n_two', true, { by: 'test' });
      await failover.check();
      const all = t
        .eventsOf('alert')
        .map(event => [event.data.kind, event.data.nodeId]);
      assert.deepEqual(all, [
        ['node.stale', 'n_two'],
        ['node.recovered', 'n_two'],
      ]);
      const drained = await clusterView(ctx);
      assert.equal(
        drained.nodes.find(node => node.id === 'n_two')?.health,
        'draining'
      );
    } finally {
      await t.cleanup();
    }
  });

  it('raises no alert for a files-only node that went quiet', async () => {
    const t = await createTestServices();
    const ctx = contextFor(t, { leader: true });
    try {
      await t.services.nodes.register({
        id: 'n_laptop',
        name: 'laptop',
        role: 'satellite',
        version: '1.0.0',
        platform: 'darwin',
        capabilities: ['files'],
      });
      t.clock.advance(STALE_AFTER_MS + 1);
      await createNodeMonitor(ctx).check();
      assert.equal(t.eventsOf('alert').length, 0);
      const view = await clusterView(ctx);
      assert.equal(view.nodes[0]?.health, 'asleep');
    } finally {
      await t.cleanup();
    }
  });
});

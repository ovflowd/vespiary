import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`nodes service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('registers, heartbeats, drains and removes', async () => {
      const node = await t.services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'member',
        labels: ['gpu'],
        version: '1',
      });
      assert.equal(node.draining, false);
      await t.services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'member',
        version: '2',
      });
      assert.equal(t.eventsOf('node.joined').length, 1);
      t.clock.advance(5000);
      await t.services.nodes.heartbeat('n1', { stats: { cpu: 3 } });
      const seen = await t.services.nodes.get('n1');
      assert.equal(seen.lastSeenAt, t.clock.now());
      assert.deepEqual(seen.stats, { cpu: 3 });
      assert.equal(seen.version, '2');
      const drained = await t.services.nodes.setDraining('n1', true, {
        by: 'admin',
      });
      assert.equal(drained.draining, true);
      const project = await createProject(t.services);
      await t.services.queue.enqueue(
        { project: project.id, title: 'x', prompt: 'y' },
        { by: 'a' }
      );
      await t.services.nodes.setDraining('n1', false, { by: 'admin' });
      await t.services.queue.lease({ nodeId: 'n1' });
      await assert.rejects(t.services.nodes.remove('n1', { by: 'admin' }), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(t.services.nodes.heartbeat('n_missing'), {
        code: 'E_NOT_FOUND',
      });
    });
  });
}

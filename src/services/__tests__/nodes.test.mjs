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

    // A rolling upgrade drains satellites before the primary restarts
    // (docs/deployment/bare-metal.md#several-nodes).
    it('keeps a drain when the node registers again, as after either side restarts', async () => {
      const node = {
        id: 'n1',
        name: 'box',
        role: /** @type {const} */ ('satellite'),
        version: '0.2.0',
      };
      await t.services.nodes.register(node);
      await t.services.nodes.setDraining('n1', true, { by: 'admin' });
      const project = await createProject(t.services);
      await t.services.queue.enqueue(
        { project: project.id, title: 'x', prompt: 'y' },
        { by: 'a' }
      );

      const rejoined = await t.services.nodes.register({
        ...node,
        version: '0.3.0',
      });

      assert.equal(rejoined.draining, true);
      assert.equal(rejoined.version, '0.3.0');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased, null);
    });

    it('reserves room for unique suffixes and keeps the chosen default on restart', async () => {
      const node = {
        name: 'A'.repeat(64),
        nameFromHost: true,
        role: /** @type {const} */ ('member'),
        version: '1',
      };
      const { register } = t.services.nodes;
      const first = await register({ ...node, id: 'n1' });
      const second = await register({ ...node, id: 'n2' });
      const third = await register({ ...node, id: 'n3' });

      assert.equal(first.name, node.name);
      assert.equal(second.name, `${'A'.repeat(62)}-2`);
      assert.equal(third.name, `${'A'.repeat(62)}-3`);

      const restarted = await register({ ...node, id: 'n2', name: 'new-host' });
      assert.equal(restarted.name, second.name);
      const renamed = await register({
        ...node,
        id: 'n2',
        name: 'My.Mac',
        nameFromHost: false,
      });
      assert.equal(renamed.name, 'My.Mac');
    });

    it('gives a node no name or id that means another node', async () => {
      const { register } = t.services.nodes;
      const node = {
        role: /** @type {const} */ ('satellite'),
        version: '1',
      };
      await register({ ...node, id: 'n_01bbbb', name: 'laptop' });
      const mini = { ...node, id: 'n_01aaaa', name: 'mini' };
      await register(mini);

      for (const name of ['laptop', 'LAPTOP', 'ｌaptop', 'n_01bbbb', 'n_new']) {
        const again = await register({ ...mini, name });
        assert.equal(again.name, 'mini', name);
      }
      const restarted = await register(mini);
      assert.equal(restarted.name, 'mini');
      const renamed = await register({ ...mini, name: 'studio' });
      assert.equal(renamed.name, 'studio');

      const twin = await register({ ...node, id: 'n_01cccc', name: 'laptop' });
      assert.equal(twin.name, 'laptop-2');
      const twinAgain = await register({
        ...node,
        id: 'n_01cccc',
        name: 'laptop',
      });
      assert.equal(twinAgain.name, 'laptop-2');

      // Stored by a version that took any name.
      await t.store.run("UPDATE nodes SET name = 'n_server' WHERE id = ?", [
        'n_01bbbb',
      ]);
      await assert.rejects(
        register({ ...node, id: 'n_server', name: 'server' }),
        { code: 'E_CONFLICT', message: /n_01bbbb/ }
      );
      const legacy = await register({
        ...node,
        id: 'n_01bbbb',
        name: 'n_server',
      });
      assert.equal(legacy.name, 'n_server');
    });

    it('gives two nodes that join at once different names', async () => {
      const nodes = await Promise.all(
        ['n1', 'n2', 'n3'].map(id =>
          t.services.nodes.register({
            id,
            name: 'box',
            role: 'satellite',
            version: '1',
          })
        )
      );

      assert.deepEqual(nodes.map(node => node.name).toSorted(), [
        'box',
        'box-2',
        'box-3',
      ]);
    });

    it('keeps capabilities across restarts and limits them to the platform', async () => {
      const linux = await t.services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'satellite',
        version: '1',
        platform: 'linux',
      });
      assert.deepEqual(linux.capabilities, ['agents']);
      assert.deepEqual(linux.supported, ['agents', 'runners', 'files']);

      const changed = await t.services.nodes.setCapabilities(
        'n1',
        { enable: ['files'], disable: ['agents'] },
        { by: 'admin' }
      );
      assert.deepEqual(changed.capabilities, ['files']);
      assert.equal(t.eventsOf('node.capabilities').length, 1);

      const restarted = await t.services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'satellite',
        version: '2',
        capabilities: ['agents'],
      });
      assert.deepEqual(restarted.capabilities, ['files'], 'the store wins');
      assert.equal(restarted.platform, 'linux', 'an older node keeps it');

      await t.services.nodes.setCapabilities(
        'n1',
        { enable: ['files'] },
        { by: 'admin' }
      );
      assert.equal(t.eventsOf('node.capabilities').length, 1, 'no change');
      await assert.rejects(
        t.services.nodes.setCapabilities(
          'n1',
          { enable: ['files'], disable: ['files'] },
          { by: 'admin' }
        ),
        { code: 'E_INVALID' }
      );

      // A Mac runs local-model jobs, but never hosts runners.
      const mac = await t.services.nodes.register({
        id: 'n2',
        name: 'laptop',
        role: 'satellite',
        version: '1',
        platform: 'darwin',
        capabilities: ['agents', 'runners', 'files'],
      });
      assert.deepEqual(mac.capabilities, ['agents', 'files']);
      assert.deepEqual(mac.supported, ['agents', 'files']);
      await assert.rejects(
        t.services.nodes.setCapabilities(
          'n2',
          { enable: ['runners'] },
          { by: 'admin' }
        ),
        {
          code: 'E_CONFLICT',
          message: /laptop \(darwin\) cannot serve runners/,
        }
      );

      const quietMac = await t.services.nodes.register({
        id: 'n4',
        name: 'studio',
        role: 'satellite',
        version: '1',
        platform: 'darwin',
      });
      assert.deepEqual(
        quietMac.capabilities,
        [],
        'a Mac takes jobs only when its config asks'
      );

      const windows = await t.services.nodes.register({
        id: 'n3',
        name: 'desktop',
        role: 'satellite',
        version: '1',
        platform: 'win32',
        capabilities: ['agents', 'files'],
      });
      assert.deepEqual(windows.capabilities, ['files']);
    });

    it('leases nothing to a node without agents', async () => {
      await t.services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'standalone',
        version: '1',
        capabilities: ['files'],
      });
      const project = await createProject(t.services);
      await t.services.queue.enqueue(
        { project: project.id, title: 'x', prompt: 'y' },
        { by: 'a' }
      );
      const none = await t.services.queue.lease({ nodeId: 'n1', capacity: 4 });
      assert.equal(none, null);
      await t.services.nodes.setCapabilities(
        'n1',
        { enable: ['agents'] },
        { by: 'admin' }
      );
      const leased = await t.services.queue.lease({
        nodeId: 'n1',
        capacity: 4,
      });
      assert.equal(leased?.title, 'x');
    });
  });
}

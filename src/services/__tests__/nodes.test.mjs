import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { overlap } from '#test/overlap.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { TOKEN_BINDINGS } from '../constants.mjs';

/** @import { TokenRole } from '../token-models.d.ts' */
/** @import { NodeInfo } from '../models.d.ts' */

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

    it('keeps both changes of capabilities made at once', async () => {
      const { nodes } = t.services;
      await nodes.register({
        id: 'n1',
        name: 'box',
        role: 'standalone',
        version: '1',
        platform: 'linux',
        capabilities: ['agents'],
      });
      const outcome = await overlap(
        t,
        () => nodes.setCapabilities('n1', { disable: ['agents'] }, { by: 'a' }),
        () => nodes.setCapabilities('n1', { enable: ['runners'] }, { by: 'b' })
      );
      assert.equal(outcome.status, 'fulfilled');
      const after = await nodes.get('n1');
      assert.deepEqual(after.capabilities, ['runners']);
    });

    it('records the last of two drain changes made at once', async () => {
      const { nodes } = t.services;
      await nodes.register({
        id: 'n1',
        name: 'box',
        role: 'standalone',
        version: '1',
      });
      await overlap(
        t,
        () => nodes.setDraining('n1', true, { by: 'a' }),
        () => nodes.setDraining('n1', false, { by: 'b' })
      );
      const after = await nodes.get('n1');
      assert.equal(after.draining, false);
      assert.deepEqual(
        t.eventsOf('node.draining').map(event => event.data.draining),
        [true, false]
      );
    });

    /**
     * @param {string} id - A satellite's node id
     * @returns {Promise<NodeInfo>} The registered node
     */
    const satellite = id =>
      t.services.nodes.register({
        id,
        name: id,
        role: 'satellite',
        version: '1',
      });

    it('ends the tokens of a removed node, by scope and by first join, and no other', async () => {
      const { nodes, tokens, kv } = t.services;
      /**
       * @param {string} [scope] - The scope it was made with
       * @returns {Promise<{ id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }>} The created token.
       */
      const nodeToken = scope =>
        tokens.create({ label: 'sat', role: 'node', scope });
      await satellite('n1');
      await satellite('n10');

      const scoped = await nodeToken('node:n1');
      const joined = await nodeToken();
      await kv.set(TOKEN_BINDINGS, joined.id, 'n1');
      const second = await nodeToken();
      await kv.set(TOKEN_BINDINGS, second.id, 'n1');
      const expired = await tokens.create({
        label: 'sat',
        role: 'node',
        scope: 'node:n1',
        ttl: 1000,
      });
      t.clock.advance(1001);
      const otherScope = await nodeToken('node:n10');
      const otherJoin = await nodeToken();
      await kv.set(TOKEN_BINDINGS, otherJoin.id, 'n10');
      const unused = await nodeToken();
      const admin = await tokens.create({
        label: 'api',
        role: 'admin',
        scope: 'node:n1',
      });

      /** @type {string[]} */
      const ended = [];
      t.events.onRevocation(key => ended.push(key));
      const revoked = await nodes.remove('n1', { by: 'admin' });

      const expected = [scoped.id, joined.id, second.id].toSorted();
      assert.equal(revoked, expected.length);
      const audit = await t.services.audit.list({ action: 'token.revoke' });
      assert.deepEqual(audit.map(entry => entry.target).toSorted(), expected);
      for (const { actor, via, data } of audit) {
        assert.deepEqual(
          { actor, via, data },
          {
            actor: 'vespiary',
            via: 'daemon',
            data: {
              label: 'sat',
              role: 'node',
              nodeId: 'n1',
              reason: 'its node was removed',
            },
          }
        );
      }
      assert.deepEqual(
        ended.toSorted(),
        expected.map(id => `token:${id}`)
      );
      const live = await tokens.list();
      assert.deepEqual(
        live.map(token => token.id).toSorted(),
        [expired, otherScope, otherJoin, unused, admin]
          .map(({ id }) => id)
          .toSorted()
      );
    });

    it('removes a member and this node itself, which have no token', async () => {
      const { nodes, tokens } = t.services;
      const unused = await tokens.create({ label: 'sat', role: 'node' });

      for (const id of ['n_member', t.nodeId]) {
        const member = { id, name: id, version: '1' };
        await nodes.register({ ...member, role: 'member' });
        const revoked = await nodes.remove(id, { by: 'admin' });
        assert.equal(revoked, 0);

        const back = await nodes.register({ ...member, role: 'member' });
        assert.equal(back.id, id, 'it registers again when it starts');
      }

      const live = await tokens.verify(unused.token);
      assert.ok(live, 'a token no node joined with stays');
    });

    it('revokes nothing when the removal is refused or rolled back', async () => {
      const { nodes, tokens } = t.services;
      await nodes.register({
        id: 'n1',
        name: 'box',
        role: 'satellite',
        version: '1',
      });
      const { token } = await tokens.create({
        label: 'sat',
        role: 'node',
        scope: 'node:n1',
      });
      const project = await createProject(t.services);
      await t.services.queue.enqueue(
        { project: project.id, title: 'x', prompt: 'y' },
        { by: 'a' }
      );
      await t.services.queue.lease({ nodeId: 'n1' });
      /** @type {string[]} */
      const ended = [];
      t.events.onRevocation(key => ended.push(key));

      await assert.rejects(nodes.remove('n1', { by: 'admin' }), {
        code: 'E_CONFLICT',
      });
      const held = await tokens.verify(token);
      assert.ok(held);

      await nodes.register({
        id: 'n2',
        name: 'idle',
        role: 'satellite',
        version: '1',
      });
      const idle = await tokens.create({
        label: 'sat',
        role: 'node',
        scope: 'node:n2',
      });
      await assert.rejects(
        t.services.kv.transaction(async () => {
          await nodes.remove('n2', { by: 'admin' });
          throw new Error('rolled back');
        }),
        /rolled back/
      );
      const back = await tokens.verify(idle.token);
      assert.ok(back);
      assert.deepEqual(ended, []);
      const audit = await t.services.audit.list({ action: 'token.revoke' });
      assert.deepEqual(audit, []);
    });

    it('gives a satellite a job or removes it, never both', async () => {
      const { jobs, nodes, queue } = t.services;
      const project = await createProject(t.services);

      for (let round = 0; round < 20; round += 1) {
        const id = `n_race${round}`;
        await nodes.register({ id, name: id, role: 'satellite', version: '1' });
        const queued = await queue.enqueue(
          { project: project.id, title: 'x', prompt: 'y' },
          { by: 'a' }
        );
        const remove = () => nodes.remove(id, { by: 'admin' });
        const lease = () => queue.lease({ nodeId: id, noFileProjects: true });
        const calls = round % 2 === 0 ? [remove, lease] : [lease, remove];

        const outcomes = await Promise.allSettled(calls.map(call => call()));

        const failed = outcomes.filter(({ status }) => status === 'rejected');
        const [refused] = /** @type {PromiseRejectedResult[]} */ (failed);
        const all = await nodes.list();
        const removed = !all.some(node => node.id === id);
        const job = await jobs.get(queued.id);
        assert.equal(failed.length, 1, `round ${round}`);
        assert.equal(
          refused?.reason.code,
          removed ? 'E_NOT_FOUND' : 'E_CONFLICT'
        );
        assert.equal(job.leaseNode, removed ? null : id);
        await queue.cancel(queued.id, { by: 'a' });
      }
    });

    it('keeps the tokens of a node it refuses to remove', async () => {
      const { nodes, tokens, queue } = t.services;
      await satellite('n1');
      const { token } = await tokens.create({
        label: 'sat',
        role: 'node',
        scope: 'node:n1',
      });
      const project = await createProject(t.services);
      await queue.enqueue(
        { project: project.id, title: 'x', prompt: 'y' },
        { by: 'a' }
      );
      await queue.lease({ nodeId: 'n1' });

      await assert.rejects(nodes.remove('n1', { by: 'admin' }), {
        code: 'E_CONFLICT',
      });
      const held = await tokens.verify(token);
      assert.ok(held);
    });

    it('leases nothing to a satellite that was removed, and still does to a node that never registered', async () => {
      const { nodes, queue, jobs } = t.services;
      const project = await createProject(t.services);
      const job = await queue.enqueue(
        { project: project.id, title: 'x', prompt: 'y' },
        { by: 'a' }
      );
      await satellite('n1');
      await nodes.remove('n1', { by: 'admin' });

      await assert.rejects(
        queue.lease({ nodeId: 'n1', noFileProjects: true }),
        { code: 'E_NOT_FOUND' }
      );
      const waiting = await jobs.get(job.id);
      assert.equal(waiting.state, 'queued');

      const local = await queue.lease({ nodeId: 'n_unregistered' });
      assert.equal(local?.id, job.id);
    });

    for (const first of /** @type {const} */ (['lease', 'removal'])) {
      it(`makes a satellite's lease and its removal wait for each other when the ${first} comes first`, async () => {
        const { nodes, queue, jobs, kv } = t.services;
        const project = await createProject(t.services);
        const job = await queue.enqueue(
          { project: project.id, title: 'x', prompt: 'y' },
          { by: 'a' }
        );
        await satellite('n1');
        const lease = () => queue.lease({ nodeId: 'n1', noFileProjects: true });
        const remove = () => nodes.remove('n1', { by: 'admin' });
        const [earlier, later] =
          first === 'lease' ? [lease, remove] : [remove, lease];
        const done = Promise.withResolvers();
        const commit = Promise.withResolvers();
        const open = kv.transaction(async () => {
          await earlier();
          done.resolve(undefined);
          await commit.promise;
        });
        await done.promise;

        const refused = assert.rejects(later(), {
          code: first === 'lease' ? 'E_CONFLICT' : 'E_NOT_FOUND',
        });
        // Long enough for the later one to get as far as it can.
        await sleep(200);
        commit.resolve(undefined);
        await open;
        await refused;

        const current = await jobs.get(job.id);
        assert.equal(current.state, first === 'lease' ? 'leased' : 'queued');
      });
    }

    it('lets no join that waits for its removal bring a node back', async () => {
      const { nodes, tokens, kv } = t.services;
      await satellite('n1');
      const { id } = await tokens.create({
        label: 'sat',
        role: 'node',
        scope: 'node:n1',
      });
      const done = Promise.withResolvers();
      const commit = Promise.withResolvers();
      const open = kv.transaction(async () => {
        await nodes.remove('n1', { by: 'admin' });
        done.resolve(undefined);
        await commit.promise;
      });
      await done.promise;

      const refused = assert.rejects(
        nodes.register(
          { id: 'n1', name: 'n1', role: 'satellite', version: '1' },
          { tokenId: id }
        ),
        { code: 'E_UNAUTHENTICATED' }
      );
      // Long enough for the join to get as far as it can.
      await sleep(200);
      commit.resolve(undefined);
      await open;
      await refused;

      const rows = await nodes.list();
      assert.deepEqual(rows, []);
    });

    it('keeps the labels of a satellite that joins again until an admin changes them', async () => {
      const { nodes, tokens } = t.services;
      const { id: tokenId } = await tokens.create({
        label: 'n1',
        role: 'node',
      });
      const node = {
        id: 'n1',
        name: 'box',
        role: /** @type {const} */ ('satellite'),
        version: '1',
      };
      await nodes.register({ ...node, labels: ['own'] }, { tokenId });

      const rejoined = await nodes.register(
        { ...node, labels: ['own', 'trusted'] },
        { tokenId }
      );
      assert.deepEqual(rejoined.labels, ['own']);

      const changed = await nodes.setLabels('n1', { labels: ['trusted'] });
      assert.deepEqual(changed.labels, ['trusted']);
      const back = await nodes.register(
        { ...node, labels: ['own'] },
        { tokenId }
      );
      assert.deepEqual(back.labels, ['trusted']);

      // A member writes its own row with the store's key, so its config counts.
      const member = { ...node, id: 'n2', name: 'two', role: 'member' };
      await nodes.register({
        ...member,
        role: 'member',
        labels: ['own'],
      });
      const restarted = await nodes.register({
        ...member,
        role: 'member',
        labels: ['trusted'],
      });
      assert.deepEqual(restarted.labels, ['trusted']);

      await assert.rejects(nodes.setLabels('n2', { labels: [] }), {
        code: 'E_CONFLICT',
        message: /cluster\.labels/,
      });
      const kept = await nodes.get('n2');
      assert.deepEqual(kept.labels, ['trusted']);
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

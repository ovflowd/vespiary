import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { overlap } from '#test/overlap.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`runners service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
      await t.services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'standalone',
        version: '1',
      });
    });
    afterEach(() => t.cleanup());

    it('names a pool after its node in characters a shell leaves alone', async () => {
      await t.services.nodes.register({
        id: 'n2',
        name: 'Mac Mini; $(id) `x`.lan',
        role: 'satellite',
        version: '1',
      });
      const pool = await t.services.runners.addPool({
        node: 'n2',
        kind: 'github',
        instances: 1,
        secret: 'github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAA',
        options: { scope: 'org:acme' },
      });

      assert.equal(pool.name, 'github-Mac-Mini-id-x-.lan');
    });

    it('adds a stopped pool with its slots and keeps the secret out of it', async () => {
      const pool = await t.services.runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 3,
        secret: 'the-secret',
      });
      assert.equal(pool.name, 'claude-box');
      assert.equal(pool.desired, 'stopped');
      assert.equal(pool.hasSecret, true);
      assert.equal(pool.options.hookConcurrency, 4);
      assert.doesNotMatch(JSON.stringify(pool), /the-secret/);
      const slots = await t.services.runners.listSlots(pool.id);
      assert.deepEqual(
        slots.map(slot => slot.n),
        [1, 2, 3]
      );
      const revealed = await t.services.runners.revealSecret(pool.id);
      assert.equal(revealed, 'the-secret');
      await assert.rejects(
        t.services.runners.addPool({
          node: 'n1',
          kind: 'claude',
          instances: 1,
        }),
        /exists/
      );
      await assert.rejects(
        t.services.runners.addPool({
          node: 'n1',
          kind: 'claude',
          name: 'other',
          instances: 1,
          options: { expectedSpawnSec: 30, hookTimeoutSec: 60 },
        }),
        /invalid claude runner options/
      );
      // The vendor gets the label as a flag of its own.
      await assert.rejects(
        t.services.runners.updatePool(pool.id, { label: 'Office runner' }),
        /one word/
      );
      const labelled = await t.services.runners.updatePool(pool.id, {
        label: ' office-1 ',
      });
      assert.equal(labelled.label, 'office-1');
    });

    it('stores no secret for a pool it refuses', async () => {
      const pool = { node: 'n1', kind: 'claude', instances: 1 };
      await t.services.runners.addPool({ ...pool, secret: 'first' });
      await assert.rejects(
        t.services.runners.addPool({ ...pool, secret: 'second' }),
        /exists/
      );
      const stored = await t.services.secrets.list();
      assert.equal(stored.length, 1);
    });

    it('keeps the secret of a removed pool unless told to delete it', async () => {
      const { id } = await t.services.runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 1,
        secret: 'the-secret',
      });
      const [stored] = await t.services.secrets.list();
      await t.services.runners.removePool(id);
      const kept = await t.services.secrets.resolve(stored?.ref);
      assert.equal(kept, 'the-secret');
    });

    it('adds a GitHub pool without MCP, checks its credential and counts live slots', async () => {
      await assert.rejects(
        t.services.runners.addPool({
          node: 'n1',
          kind: 'github',
          instances: 1,
          secret: '{"type":"app","appId":"x"}',
          options: { scope: 'org:acme' },
        }),
        /GitHub App .* or a token/
      );
      await assert.rejects(
        t.services.runners.addPool({
          node: 'n1',
          kind: 'github',
          instances: 1,
          options: { scope: 'acme' },
        }),
        /invalid github runner options/
      );
      const pool = await t.services.runners.addPool({
        node: 'n1',
        kind: 'github',
        instances: 2,
        mcp: true,
        secret: 'github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAA',
        options: { scope: 'org:acme', labels: ['gpu'] },
      });
      assert.equal(pool.name, 'github-box');
      assert.equal(pool.mcpEnabled, false);
      assert.equal(pool.options.group, 'Default');
      assert.equal(pool.options.jobTimeoutMin, 360);
      await assert.rejects(
        t.services.runners.setSecret(pool.id, '{"type":"token"}'),
        /GitHub App .* or a token/
      );
      const updated = await t.services.runners.updatePool(pool.id, {
        mcp: true,
        options: { memory: '8G' },
      });
      assert.equal(updated.mcpEnabled, false);
      assert.equal(updated.options.memory, '8G');
      const cleared = await t.services.runners.updatePool(pool.id, {
        options: { memory: null, group: null },
      });
      assert.equal('memory' in cleared.options, false, 'back to the install');
      assert.equal(cleared.options.group, 'Default');

      const none = await t.services.runners.slotsInUse('n1');
      assert.equal(none, 0);
      await t.services.runners.recordSlotStatus(pool.id, 1, {
        state: 'idle',
        activeState: 'active',
      });
      await t.services.runners.recordSlotStatus(pool.id, 2, {
        state: 'waiting',
        activeState: 'inactive',
      });
      const one = await t.services.runners.slotsInUse('n1');
      assert.equal(one, 1);
    });

    it('changes size, desired state and secret, and refuses to remove a running pool', async () => {
      const pool = await t.services.runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 1,
      });
      const bigger = await t.services.runners.updatePool(pool.id, {
        instances: 2,
        options: { minIdle: 1 },
      });
      assert.equal(bigger.options.minIdle, 1);
      const grown = await t.services.runners.listSlots(pool.id);
      assert.equal(grown.length, 2);
      const secret = await t.services.runners.setSecret(pool.name, 'new');
      assert.equal(secret.secretVersion, 1);
      await t.services.runners.setSecret(pool.name, 'newer');
      const newer = await t.services.runners.revealSecret(pool.id);
      assert.equal(newer, 'newer');

      await t.services.runners.setDesired(pool.id, { desired: 'running' });
      await assert.rejects(t.services.runners.removePool(pool.id), /stop/);
      const restarted = await t.services.runners.setDesired(pool.id, {
        restart: true,
      });
      assert.equal(restarted.restartGeneration, 1);
      await t.services.runners.setDesired(pool.id, {
        desired: 'drained',
        slot: 2,
      });
      const slots = await t.services.runners.listSlots(pool.id);
      assert.equal(slots[1]?.desired, 'drained');

      await t.services.runners.setDesired(pool.id, { desired: 'stopped' });
      const removed = await t.services.runners.removePool(pool.id, {
        deleteSecret: true,
      });
      assert.deepEqual(removed.tokenScopes, [
        `runner:${pool.id}/1`,
        `runner:${pool.id}/2`,
      ]);
      const left = await t.services.runners.listPools();
      assert.deepEqual(left, []);
      assert.ok(t.eventsOf('runner.updated').length >= 5);
    });

    it('holds jobs while a runner request is open, and settles them by the approval', async () => {
      await createProject(t.services);
      const none = await t.services.runners.exposure(60_000);
      assert.equal(none.tainted, false);
      const request = await t.services.requests.post({
        title: 'please',
        text: 'from a session',
        source: 'mcp',
        fromLabel: 'runner',
        accountRef: 'runner:rn_x/1#t_x',
      });
      const exposure = await t.services.runners.exposure(60_000);
      assert.deepEqual(exposure.requestIds, [request.id]);

      const held = await t.services.runners.holdJob(
        { project: 'demo', title: 'job', prompt: 'do' },
        { by: 'orchestrator' },
        { requestIds: exposure.requestIds, timeoutSec: 600 }
      );
      assert.equal(held.job.state, 'parked');
      assert.equal(held.job.metadata.parkReason, 'approval');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased, null, 'a held job is never leased');

      const pending = await t.services.runners.settleHeldJobs();
      assert.deepEqual(pending, { released: [], cancelled: [] });

      t.clock.advance(601_000);
      await t.services.approvals.expireDue();
      const expired = await t.services.runners.settleHeldJobs();
      assert.deepEqual(expired.cancelled, [held.job.id]);
    });

    it('stores, routes and prunes messages between sessions', async () => {
      const pool = await t.services.runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 2,
      });
      await t.services.runners.sendMessage({
        poolId: pool.id,
        from: 'claude-box/1',
        to: 'claude-box/2',
        text: 'direct',
      });
      await t.services.runners.sendMessage({
        poolId: pool.id,
        from: 'claude-box/2',
        to: null,
        text: 'to all',
      });
      const two = await t.services.runners.inbox({
        ref: 'claude-box/2',
        since: 0,
        limit: 10,
      });
      assert.deepEqual(
        two.map(message => message.text),
        ['direct']
      );
      const one = await t.services.runners.inbox({
        ref: 'claude-box/1',
        since: 0,
        limit: 10,
      });
      assert.deepEqual(
        one.map(message => message.text),
        ['to all']
      );
      t.clock.advance(1000);
      const pruned = await t.services.runners.pruneMessages(t.clock.now());
      assert.equal(pruned, 2);
    });

    it('keeps MCP access of a pool off beside another edit', async () => {
      const { runners, kv } = t.services;
      const pool = await runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 1,
      });
      const outcome = await overlap(
        t,
        () => runners.updatePool(pool.id, { mcp: false }),
        () =>
          kv.transaction(() => runners.updatePool(pool.id, { label: 'office' }))
      );
      assert.equal(outcome.status, 'fulfilled');
      const after = await runners.getPool(pool.id);
      assert.equal(after.mcpEnabled, false);
      assert.equal(after.label, 'office');
    });

    it('keeps public repositories of a pool off beside another edit', async () => {
      const { runners, kv } = t.services;
      const pool = await runners.addPool({
        node: 'n1',
        kind: 'github',
        instances: 1,
        options: { scope: 'repo:acme/app', allowPublic: true },
      });
      const outcome = await overlap(
        t,
        () => runners.updatePool(pool.id, { options: { allowPublic: false } }),
        () =>
          kv.transaction(() => runners.updatePool(pool.id, { instances: 2 }))
      );
      assert.equal(outcome.status, 'fulfilled');
      const after = await runners.getPool(pool.id);
      assert.equal(after.options.allowPublic, false);
      assert.equal(after.instances, 2);
    });

    it('accepts runner tokens after the migration', async () => {
      const created = await t.services.tokens.create({
        label: 'slot',
        role: 'runner',
        scope: 'runner:rn_x/1',
      });
      const verified = await t.services.tokens.verify(created.token);
      assert.equal(verified?.role, 'runner');
    });
  });
}

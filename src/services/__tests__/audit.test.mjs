import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`audit service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('pages only redacted installation events after pruning the audit log', async () => {
      const { audit } = t.services;
      const actions = [
        'account.create',
        'git.account.signin',
        'git.account.delete',
        'runner.pool.set',
        'source.remote.update',
        'messaging.channel.create',
        'models.finished',
        'login-tool.install',
        'updates.applied',
      ];
      for (const action of [...actions, 'token.create']) {
        await audit.record({
          action,
          actor: 'owner',
          via: 'cli',
          target: 'node:agent:claude',
          data: { secret: 'hidden' },
        });
      }
      await audit.prune(t.clock.now() + 1);
      const first = await audit.page({ area: 'integrations', limit: 3 });
      assert.ok(first.next);
      const second = await audit.page({
        area: 'integrations',
        before: first.next,
      });
      assert.equal(second.next, null);
      const rows = [...first.entries, ...second.entries];
      assert.deepEqual(
        rows.map(row => row.action),
        actions.toReversed()
      );
      assert.ok(rows.every(row => row.data.secret === '[redacted]'));
    });

    it('pages and streams both histories in publication order', async () => {
      const { audit } = t.services;
      for (const id of ['z', 'a', 'm']) {
        await t.store.run(
          "INSERT INTO audit (id,at,actor,via,action) VALUES (?,1,'owner','cli','account.create')",
          [id]
        );
      }
      for (const query of /** @type {const} */ ([
        {},
        { area: 'integrations' },
      ])) {
        const first = await audit.page({ ...query, limit: 1 });
        assert.equal(first.next, 'm');
        const next = await audit.page({ ...query, before: first.next });
        assert.deepEqual(
          next.entries.map(row => row.id),
          ['a', 'z']
        );
        const after = await audit.resumePosition('z', query);
        const through = await audit.latestPosition();
        const batch = await audit.published(query, { after, through }, 10);
        assert.deepEqual(
          batch.map(row => row.entry.id),
          ['a', 'm']
        );
      }
    });

    it('records redacted data, newest first', async () => {
      await t.services.audit.record({
        actor: 'cli',
        via: 'socket',
        action: 'account.create',
        target: 'ac_1',
        data: { secret: 'x', label: 'l' },
      });
      await t.services.audit.record({
        actor: 'cli',
        via: 'socket',
        action: 'token.create',
        target: 't_1',
      });
      const entries = await t.services.audit.list();
      assert.deepEqual(
        entries.map(entry => entry.action),
        ['token.create', 'account.create']
      );
      assert.deepEqual(entries[1]?.data, { secret: '[redacted]', label: 'l' });
      const filtered = await t.services.audit.list({ action: 'token.create' });
      assert.equal(filtered.length, 1);
    });

    it('finds an action by its code and by the words shown for it', async () => {
      const { audit } = t.services;
      for (const action of [
        'job.run-again',
        'job.rerun',
        'request.auto_answer',
        'login',
      ]) {
        await audit.record({ actor: 'cli', via: 'socket', action });
      }
      for (const [text, code] of [
        ['Job run again', 'job.run-again'],
        ['job.run-again', 'job.run-again'],
        ['request auto answer', 'request.auto_answer'],
        ['Login', 'login'],
      ]) {
        for (const query of [{ action: text }, { search: text }]) {
          const found = await audit.list(query);
          assert.deepEqual(
            found.map(entry => entry.action),
            [code]
          );
        }
      }
      const none = await audit.list({ action: 'run again' });
      assert.deepEqual(none, []);
    });

    it('finds an action by the title the dashboard has for it', async () => {
      const { audit } = t.services;
      for (const action of ['person.create', 'job.cancel', 'queue.cancel']) {
        await audit.record({ actor: 'cli', via: 'socket', action });
      }
      for (const [query, codes] of /** @type {const} */ ([
        [{ action: 'Added a person' }, ['person.create']],
        [{ action: 'cancelled a job' }, ['queue.cancel', 'job.cancel']],
        [{ action: 'cancelled' }, []],
        [{ search: 'cancelled' }, ['queue.cancel', 'job.cancel']],
      ])) {
        const found = await audit.list(query);
        assert.deepEqual(
          found.map(entry => entry.action),
          codes
        );
      }
      const { entries } = await t.services.logs.list({
        q: 'added a person',
        includeAudit: true,
      });
      assert.deepEqual(
        entries.map(entry => entry.type),
        ['person.create']
      );
    });

    it('bounds a poll at its last commit and resumes after retention', async () => {
      const { audit } = t.services;
      const entry = { actor: 'cli', via: 'socket', action: 'token.create' };
      const first = await audit.record(entry);
      const through = await audit.latestPosition();
      const second = await audit.record(entry);
      const batch = await audit.published({}, { after: 0, through }, 100);
      assert.deepEqual(
        batch.map(row => row.entry.id),
        [first]
      );

      await audit.prune(t.clock.now() + 1);
      const third = await audit.record(entry);
      const after = await audit.resumePosition(second);
      const latest = await audit.latestPosition();
      const resumed = await audit.published(
        {},
        { after, through: latest },
        100
      );
      assert.deepEqual(
        resumed.map(row => row.entry.id),
        [third]
      );
      assert.ok(latest > through);
    });
  });
}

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
  });
}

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

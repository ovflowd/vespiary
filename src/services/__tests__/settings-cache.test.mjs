import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  for (const where of ['here', 'on another server', 'past this service']) {
    it(`keeps no value that was read before a save ${where} (${driver})`, async context => {
      await using t = await createTestServices({ driver });
      const { settings } = t.services;
      const { get } = t.store;
      const read = Promise.withResolvers();
      const saved = Promise.withResolvers();
      let held = false;
      context.mock.method(
        t.store,
        'get',
        async (/** @type {Parameters<typeof get>} */ ...args) => {
          const row = await get(...args);

          if (!held && args[0].includes('FROM settings') && !t.store.inTx()) {
            held = true;
            read.resolve(undefined);
            await saved.promise;
          }

          return row;
        }
      );
      const slow = settings.get('swarm');
      await read.promise;

      if (where === 'here') {
        await settings.update('swarm', { maxAttempts: 7 });
      } else {
        await t.store.run(
          'INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, ?, ?)',
          ['swarm', JSON.stringify({ maxAttempts: 7 }), 1, 1]
        );
      }

      if (where === 'on another server') {
        t.events.emit('settings.changed', {
          id: 999,
          at: 0,
          type: 'settings.changed',
          nodeId: 'other',
          subjectKind: 'settings',
          subjectId: 'swarm',
          data: { section: 'swarm', version: 1 },
          remote: true,
        });
      } else if (where === 'past this service') {
        settings.invalidate();
      }

      saved.resolve(undefined);
      await slow;
      const { maxAttempts } = await settings.get('swarm');

      assert.equal(maxAttempts, 7);
    });
  }
}

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

/** @import { TestStore } from '#test/types.d.ts' */

const ID = '011_event_levels';
const BEFORE = MIGRATIONS.filter(migration => migration.id !== ID);

for (const driver of DRIVERS) {
  describe(`events get a level (${driver})`, () => {
    /** @type {TestStore} */
    let t;

    beforeEach(async () => {
      t = await createTestStore(driver, { migrate: false });
      await migrate(t.store, { migrations: BEFORE });
    });
    afterEach(() => t.cleanup());

    it('backfills the events written before that are not info, from their type and data', async () => {
      const events = /** @type {[string, Record<string, unknown>][]} */ ([
        ['job.progress', {}],
        ['job.queued', {}],
        ['approval.decided', {}],
        ['job.failed', {}],
        ['alert', { level: 'error' }],
        ['alert', { level: 'info' }],
        ['alert', {}],
        ['messaging.status', { status: 'error' }],
        ['messaging.status', { status: 'connected' }],
      ]);

      for (const [type, data] of events) {
        await t.store.run(
          'INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?)',
          [1, type, 'n1', JSON.stringify(data)]
        );
      }

      const applied = await migrate(t.store);
      assert.deepEqual(applied, [ID]);

      const rows = await t.store.all('SELECT level FROM events ORDER BY id');
      assert.deepEqual(
        rows.map(row => (row.level === null ? null : Number(row.level))),
        [10, null, 30, 40, 50, null, 40, 40, null]
      );
    });
  });
}

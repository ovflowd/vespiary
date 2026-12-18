import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

/** @import { TestStore } from '#test/types.d.ts' */

const ID = '012_request_closed';
const BEFORE = MIGRATIONS.filter(migration => migration.id !== ID);

/**
 * Inserts a request row as it was before the migration.
 *
 * @param {TestStore} t - The store
 * @param {string} id - The request id
 * @param {'open' | 'closed'} status - Its status
 * @returns {Promise<void>}
 */
const insertRequest = async (t, id, status) => {
  await t.store.run(
    `INSERT INTO requests (id, title, text, source, from_label, status, created_at, updated_at)
     VALUES (?, 't', 't', 'web', 'Alice', ?, 1, 50)`,
    [id, status]
  );
};

for (const driver of DRIVERS) {
  describe(`closed requests keep who closed them (${driver})`, () => {
    /** @type {TestStore} */
    let t;

    beforeEach(async () => {
      t = await createTestStore(driver, { migrate: false });
      await migrate(t.store, { migrations: BEFORE });
    });
    afterEach(() => t.cleanup());

    it('backfills closed requests from their last close event, or their last update', async () => {
      await insertRequest(t, 'rq_open', 'open');
      await insertRequest(t, 'rq_logged', 'closed');
      await insertRequest(t, 'rq_pruned', 'closed');

      for (const [at, by] of [
        [10, 'first'],
        [20, 'owner'],
      ]) {
        await t.store.run(
          `INSERT INTO events (at, type, node_id, subject_kind, subject_id, data)
           VALUES (?, 'request.closed', 'n1', 'request', 'rq_logged', ?)`,
          [at, JSON.stringify({ requestId: 'rq_logged', by })]
        );
      }

      const applied = await migrate(t.store);
      assert.deepEqual(applied, [ID]);

      const rows = await t.store.all(
        'SELECT id, closed_at, closed_by FROM requests ORDER BY id'
      );
      assert.deepEqual(
        rows.map(row => [
          row.id,
          row.closed_at === null ? null : Number(row.closed_at),
          row.closed_by,
        ]),
        [
          ['rq_logged', 20, 'owner'],
          ['rq_open', null, null],
          ['rq_pruned', 50, null],
        ]
      );
    });
  });
}

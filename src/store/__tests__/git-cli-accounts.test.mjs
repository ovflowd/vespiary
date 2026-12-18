import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

/** @import { TestStore } from '#test/types.d.ts' */

const ID = '014_git_cli_accounts';
const BEFORE = MIGRATIONS.filter(migration => migration.id !== ID);

/**
 * Inserts a git account row.
 *
 * @param {TestStore} t - The store
 * @param {string} id - The account id, also its label
 * @param {string} method - Its method
 * @returns {Promise<void>}
 */
const insertAccount = async (t, id, method) => {
  await t.store.run(
    `INSERT INTO git_accounts (id, label, host, host_type, method, secret_ref, is_default, last_check, created_at, updated_at)
     VALUES (?, ?, 'github.com', 'github', ?, 'secret:s1', 1, ?, 1, 2)`,
    [id, id, method, JSON.stringify({ status: 'ok', at: 1, detail: 'fine' })]
  );
};

for (const driver of DRIVERS) {
  describe(`git accounts take the cli method (${driver})`, () => {
    /** @type {TestStore} */
    let t;

    beforeEach(async () => {
      t = await createTestStore(driver, { migrate: false });
      await migrate(t.store, { migrations: BEFORE });
    });
    afterEach(() => t.cleanup());

    it('keeps every account and lets cli ones in', async () => {
      await insertAccount(t, 'ga_token', 'token');
      await assert.rejects(insertAccount(t, 'ga_early', 'cli'));

      const applied = await migrate(t.store);
      assert.deepEqual(applied, [ID]);

      await insertAccount(t, 'ga_cli', 'cli');
      await assert.rejects(insertAccount(t, 'ga_bad', 'magic'));
      const rows = await t.store.all(
        'SELECT id, method, secret_ref, is_default, last_check FROM git_accounts ORDER BY id'
      );
      assert.deepEqual(
        rows.map(row => [
          row.id,
          row.method,
          row.secret_ref,
          Number(row.is_default),
          typeof row.last_check === 'string'
            ? JSON.parse(row.last_check).detail
            : row.last_check.detail,
        ]),
        [
          ['ga_cli', 'cli', 'secret:s1', 1, 'fine'],
          ['ga_token', 'token', 'secret:s1', 1, 'fine'],
        ]
      );
    });
  });
}

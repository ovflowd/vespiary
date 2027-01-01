import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as migration from '#store/migrations/108_new_install_gate_repair.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { StoreDriver } from '#test/types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof createTestServices>>} TestServices */

/** @param {TestServices} t - Services
 * @param {StoreDriver} driver - Their store
 * @returns {Promise<number>} What the queue has once an upgrade ran again */
const attemptsAfterUpgrade = async (t, driver) => {
  await t.store.run(
    driver === 'postgres' ? migration.postgres : migration.sqlite
  );
  const queue = await t.services.settings.get('mergeQueue');

  return queue.gateRepairAttempts;
};

/** @param {TestServices} t - Services of a new installation */
const forgetDefault = async t => {
  await t.store.run("DELETE FROM settings WHERE key = 'mergeQueue'");
};

for (const driver of DRIVERS) {
  describe(`Repair of failed checks by default (${driver})`, () => {
    it('is two tries on a new installation, through other saves', async () => {
      await using t = await createTestServices({ driver });
      const fresh = await t.services.settings.get('mergeQueue');
      assert.equal(fresh.gateRepairAttempts, 2);
      const written = await t.services.settings.isWritten('mergeQueue');
      assert.equal(written, false);

      await t.services.settings.update('mergeQueue', { historyDays: 10 });
      const saved = await t.services.settings.get('mergeQueue');
      assert.equal(saved.gateRepairAttempts, 2);
    });

    it('stays off on an installation with people', async () => {
      await using t = await createTestServices({ driver });
      await forgetDefault(t);
      await t.services.people.create({ name: 'Ada', roles: ['owner'] });

      const attempts = await attemptsAfterUpgrade(t, driver);

      assert.equal(attempts, 0);
    });

    it('leaves saved queue settings as they are', async () => {
      await using t = await createTestServices({ driver });
      await forgetDefault(t);
      await t.services.settings.update('mergeQueue', { historyDays: 10 });

      const attempts = await attemptsAfterUpgrade(t, driver);

      assert.equal(attempts, 0);
    });

    it('stays off where any other setting was saved', async () => {
      await using t = await createTestServices({ driver });
      await forgetDefault(t);
      await t.services.settings.update('instance', { name: 'hive' });

      const attempts = await attemptsAfterUpgrade(t, driver);

      assert.equal(attempts, 0);
    });
  });
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { overlap } from '#test/overlap.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { createNodeFiles } from '../primary.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * @param {TestServices} t - Services
 * @returns {Promise<ReturnType<typeof createNodeFiles>>} The file operations,
 * with one node that shares files
 */
const sharing = async t => {
  await t.services.nodes.register({
    id: 'n1',
    name: 'box',
    role: 'standalone',
    version: '1',
    platform: 'linux',
    capabilities: ['files'],
  });
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ services: t.services })
  );
  return createNodeFiles(ctx);
};

for (const driver of DRIVERS) {
  describe(`the file sharing policy of a node (${driver})`, () => {
    it('keeps both of the first changes made at once', async () => {
      await using t = await createTestServices({ driver });
      const files = await sharing(t);
      await Promise.all([
        files.setPolicy('n1', { writes: 'deny' }),
        files.setPolicy('n1', { outboxFetch: 'deny' }),
      ]);
      const after = await files.policyOf('n1');
      assert.equal(after.writes, 'deny');
      assert.equal(after.outboxFetch, 'deny');
    });

    it('keeps what one change closes beside another', async () => {
      await using t = await createTestServices({ driver });
      const files = await sharing(t);
      await files.setPolicy('n1', { readFetch: 'deny' });
      const outcome = await overlap(
        t,
        () => files.setPolicy('n1', { writes: 'deny' }),
        () => files.setPolicy('n1', { outboxFetch: 'deny' })
      );
      assert.equal(outcome.status, 'fulfilled');
      const after = await files.policyOf('n1');
      assert.equal(after.readFetch, 'deny');
      assert.equal(after.writes, 'deny');
      assert.equal(after.outboxFetch, 'deny');
    });
  });
}

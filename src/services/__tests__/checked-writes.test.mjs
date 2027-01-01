import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { asCaller, checkedWrites } from '../people-basics.mjs';

/**
 * Runs work as a request whose caller is checked by `check`.
 *
 * @param {() => Promise<void>} check - The caller's check
 * @param {() => Promise<unknown>} work - The request's work
 * @returns {Promise<unknown>} What it resolves to
 */
const request = (check, work) => {
  const done = Promise.withResolvers();
  asCaller(check, () => done.resolve(work()));

  return done.promise;
};

/** A caller whose access ended. */
const refuse = async () => {
  throw new Error('refused');
};

const WRITE = 'DELETE FROM link_codes WHERE code = ?';

for (const driver of DRIVERS) {
  describe(`the caller check of a request's writes (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    before(async () => {
      t = await createTestServices({ driver });
    });
    after(() => t.cleanup());

    it('is made until the request has written, not only read in a transaction', async () => {
      const store = checkedWrites(t.store);
      let checks = 0;
      /** @type {number[]} */
      const seen = [];
      await request(
        async () => void (checks += 1),
        async () => {
          await store.tx(() => store.get('SELECT 1 AS one'));
          seen.push(checks);
          await store.run(WRITE, ['none']);
          seen.push(checks);
          await store.run(WRITE, ['none']);
          await store.tx(() => store.run(WRITE, ['none']));
          seen.push(checks);
        }
      );
      assert.deepEqual(seen, [1, 2, 2]);
    });

    it('does not keep what already happened out of the audit log', async () => {
      await request(refuse, () =>
        t.services.audit.record({
          actor: 'test',
          via: 'web',
          action: 'node.files.put',
        })
      );
      const page = await t.services.audit.list({});
      assert.match(JSON.stringify(page), /"node\.files\.put"/);
    });
  });
}

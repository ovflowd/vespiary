import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`samples service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('records, lists the most recent window oldest first and prunes', async () => {
      for (let i = 0; i < 5; i++) {
        await t.services.samples.record({
          subjectKind: 'job',
          subjectId: 'j_1',
          at: 1000 + i,
          cpuPct: i,
          rssBytes: 1024,
        });
      }
      const recent = await t.services.samples.list({
        subjectKind: 'job',
        subjectId: 'j_1',
        limit: 3,
      });
      assert.deepEqual(
        recent.map(sample => sample.cpuPct),
        [2, 3, 4]
      );
      const pruned = await t.services.samples.prune(1003);
      assert.equal(pruned, 3);
    });
  });
}

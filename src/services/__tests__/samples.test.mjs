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

    it('records several with one statement, and reads unusable readings as unknown', async () => {
      let writes = 0;
      const { run } = t.store;
      t.store.run = (sql, params) => {
        writes += Number(sql.includes('INSERT INTO samples'));
        return run(sql, params);
      };
      const ids = await t.services.samples.recordAll(
        ['j_a', 'j_b', 'j_c'].map(subjectId => ({
          subjectKind: /** @type {const} */ ('job'),
          subjectId,
          at: 2000,
          data: { tasks: 3, tasksMax: 'max' },
        }))
      );
      assert.equal(writes, 1);
      assert.equal(new Set(ids).size, 3);
      const nothing = await t.services.samples.recordAll([]);
      assert.deepEqual(nothing, []);
      assert.equal(writes, 1);
      await t.store.run('UPDATE samples SET data = ? WHERE subject_id = ?', [
        '{"tasks":-1,"processes":"9","memoryMax":1e999,"other":"kept"}',
        'j_b',
      ]);
      const [a] = await t.services.samples.list({
        subjectKind: 'job',
        subjectId: 'j_a',
      });
      assert.deepEqual(a.data, { tasks: 3, tasksMax: null });
      const [b] = await t.services.samples.list({
        subjectKind: 'job',
        subjectId: 'j_b',
      });
      assert.deepEqual(b.data, {
        tasks: null,
        processes: null,
        memoryMax: null,
        other: 'kept',
      });
    });
  });
}

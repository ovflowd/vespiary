import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`work Vespiary started by itself (${driver})`, () => {
    it('marks it and all that continues it, and nothing else', async () => {
      await using t = await createTestServices({ driver });
      const { queue, projects } = t.services;
      await projects.create({ name: 'demo', sourceKind: 'path', source: '/x' });
      /** @param {object} [input] - More of the job
       * @param {string} [by] - Who queues it
       * @returns {Promise<any>} The job */
      const add = (input = {}, by = 'person:ada') =>
        queue.enqueue(
          { project: 'demo', title: 't', prompt: 'p', ...input },
          { by }
        );

      const own = await add({}, 'vespiary');
      assert.equal(own.metadata.selfStarted, true);
      const claimed = await add({ metadata: { selfStarted: true } });
      assert.equal(claimed.metadata.selfStarted, undefined);

      /** @type {[string, object, string?][]} */
      const continued = [
        ['a child', { parentId: own.id }],
        ['a sub-job', { parent: own.id }],
        ['a follow-up', { followUpOf: own.id }],
        ['a rerun', { metadata: { rerunOf: own.id } }],
        ['a fix', { metadata: { fixOf: own.id } }],
        ['its agent', {}, `job:${own.id}`],
      ];
      for (const [how, input, by] of continued) {
        const next = await add(input, by);
        assert.equal(next.metadata.selfStarted, true, how);
        const later = await add({
          parentId: next.id,
          metadata: { selfStarted: false },
        });
        assert.equal(later.metadata.selfStarted, true, `after ${how}`);
      }

      const other = await add({ parentId: claimed.id });
      assert.equal(other.metadata.selfStarted, undefined);
    });

    it('knows a job queued before the mark by its creator', async () => {
      await using t = await createTestServices({ driver });
      const { queue, projects } = t.services;
      await projects.create({ name: 'demo', sourceKind: 'path', source: '/x' });
      const input = { project: 'demo', title: 't', prompt: 'p' };
      const own = await queue.enqueue(input, { by: 'vespiary' });
      await t.store.run("UPDATE jobs SET metadata='{}' WHERE id=?", [own.id]);

      const next = await queue.enqueue(
        { ...input, parentId: own.id },
        { by: 'person:ada' }
      );

      assert.equal(next.metadata.selfStarted, true);
    });
  });
}

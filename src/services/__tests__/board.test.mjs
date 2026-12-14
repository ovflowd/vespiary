import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`board service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('publishes the orchestrator status text', async () => {
      const empty = await t.services.board.get();
      assert.deepEqual(empty, { text: '', updatedAt: null, updatedBy: null });
      await t.services.board.set('working on #12', { by: 'orch' });
      const board = await t.services.board.set('working on #13', {
        by: 'orch',
      });
      assert.equal(board.text, 'working on #13');
      const read = await t.services.board.get();
      assert.deepEqual(read, board);
      assert.equal(t.eventsOf('board.updated').length, 2);
    });
  });
}

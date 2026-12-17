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

    it("joins the orchestrators' sections into one board", async () => {
      const alone = await t.services.board.set(
        'main alone',
        { by: 'token:orchestrator' },
        { section: 'main' }
      );
      assert.equal(alone.text, 'main alone', 'one section is the board');
      await t.services.board.set(
        'second here',
        { by: 'token:orchestrator:second' },
        { section: 'second' }
      );
      const both = await t.services.board.set(
        'main again',
        { by: 'token:orchestrator' },
        { section: 'main' }
      );
      assert.equal(
        both.text,
        '## Orchestrator `main`\n\nmain again\n\n## Orchestrator `second`\n\nsecond here'
      );
      await t.services.board.dropSection('second', { by: 'cli' });
      const dropped = await t.services.board.get();
      assert.equal(dropped.text, 'main again');
      await t.services.board.set('a human wrote this', { by: 'cli' });
      const after = await t.services.board.set(
        'second back',
        { by: 'token:orchestrator:second' },
        { section: 'second' }
      );
      assert.equal(after.text, 'second back', "a human's write drops them");
    });
  });
}

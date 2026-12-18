import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { sectionLimit } from '../board.mjs';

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

    it('lists each section with when its orchestrator wrote it', async () => {
      const none = await t.services.board.sections();
      assert.deepEqual(none, []);
      const first = t.clock.now();
      await t.services.board.set(
        'second here',
        { by: 'token:orchestrator:second' },
        { section: 'second' }
      );
      t.clock.advance(60_000);
      await t.services.board.set(
        'main here',
        { by: 'token:orchestrator' },
        { section: 'main' }
      );
      const both = await t.services.board.sections();
      assert.deepEqual(both, [
        { id: 'main', text: 'main here', updatedAt: first + 60_000 },
        { id: 'second', text: 'second here', updatedAt: first },
      ]);

      await t.services.board.dropSection('second', { by: 'cli' });
      const left = await t.services.board.sections();
      assert.deepEqual(
        left.map(section => section.id),
        ['main']
      );
      const times = await t.store.get(
        "SELECT value FROM kv WHERE namespace = 'board' AND key = 'sectionTimes'"
      );
      assert.deepEqual(
        Object.keys(JSON.parse(String(times?.value))),
        ['main'],
        "a removed orchestrator's write time goes with its section"
      );
      await t.services.board.set('a human wrote this', { by: 'cli' });
      const whole = await t.services.board.sections();
      assert.deepEqual(whole, [], 'a whole board has no sections');
    });

    it('gives each section a share, so a long one never refuses the others', async () => {
      const long = 'x'.repeat(90_000);
      await t.services.board.set(
        long,
        { by: 'token:orchestrator' },
        { section: 'main' }
      );
      const shared = await t.services.board.set(
        'short',
        { by: 'token:orchestrator:second' },
        { section: 'second' }
      );
      assert.ok(shared.text.length <= 100_000);
      assert.match(shared.text, /trimmed to fit the shared board/);
      assert.match(shared.text, /## Orchestrator `second`\n\nshort$/);
      const limit = sectionLimit(['main', 'second']);
      await assert.rejects(
        t.services.board.set(
          'y'.repeat(limit + 1),
          { by: 'token:orchestrator:second' },
          { section: 'second' }
        ),
        error =>
          error instanceof VespiaryError &&
          error.code === 'E_INVALID' &&
          /2 orchestrators share the board/.test(error.message)
      );
      const full = await t.services.board.set(
        'y'.repeat(limit),
        { by: 'token:orchestrator:second' },
        { section: 'second' }
      );
      assert.ok(full.text.length <= 100_000);
    });

    it('writes sections serializably, so concurrent writers keep both', async () => {
      /** @type {unknown[]} */
      const isolation = [];
      const tx = t.store.tx.bind(t.store);
      t.store.tx = (fn, options) => {
        isolation.push(options?.serializable ?? false);

        return tx(fn, options);
      };
      await Promise.all([
        t.services.board.set('main here', { by: 'test' }, { section: 'main' }),
        t.services.board.set(
          'second here',
          { by: 'test' },
          { section: 'second' }
        ),
      ]);
      const both = await t.services.board.get();
      assert.match(both.text, /main here/);
      assert.match(both.text, /second here/);
      await t.services.board.dropSection('second', { by: 'test' });
      await t.services.board.pruneSections(['main'], { by: 'test' });
      t.store.tx = tx;

      assert.ok(isolation.length >= 4);
      assert.ok(isolation.every(Boolean), 'every section write serializable');
      await t.services.board.set(
        'second again',
        { by: 'test' },
        { section: 'second' }
      );
      const board = await t.services.board.get();
      assert.match(board.text, /main here/);
      assert.match(board.text, /second again/);
    });

    it('drops the sections of orchestrators no longer configured', async () => {
      for (const id of ['main', 'second', 'third']) {
        await t.services.board.set(
          `${id} here`,
          { by: 'test' },
          { section: id }
        );
      }
      const gone = await t.services.board.pruneSections(['main', 'third'], {
        by: 'test',
      });
      assert.deepEqual(gone, ['second']);
      const board = await t.services.board.get();
      assert.doesNotMatch(board.text, /second/);
      assert.match(board.text, /third here/);
      const none = await t.services.board.pruneSections(['main', 'third'], {
        by: 'test',
      });
      assert.deepEqual(none, []);
    });
  });
}

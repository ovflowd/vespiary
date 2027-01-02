import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { StoreDriver, TestServices } from '#test/types.d.ts' */
/** @import { Board, BoardQuery } from '../tasks/types.d.ts' */

/** The command on the server, which reads every project. */
const viewer = { by: 'cli', personId: null, scope: null };

/**
 * @param {TestServices} t - The services
 * @param {number} count - How many projects
 * @returns {Promise<string[]>} Their ids
 */
const projects = async (t, count) => {
  /** @type {string[]} */
  const ids = [];

  for (let index = 0; index < count; index += 1) {
    const project = await t.services.projects.create({
      name: `demo-${index}`,
      sourceKind: 'git',
      source: `https://github.com/acme/demo-${index}.git`,
      defaultBranch: 'main',
    });
    ids.push(project.id);
  }

  return ids;
};

/**
 * Every third task is done and every eleventh left out, and of the open ones
 * each column gets some.
 *
 * @param {TestServices} t - The services
 * @param {string[]} ids - The projects the tasks are dealt to
 * @param {[number, number]} range - The first and last number
 */
const fill = async (t, ids, [from, to]) => {
  for (const [index, project] of ids.entries()) {
    await t.store.run(
      `INSERT INTO tasks (id, project_id, title, rank, writers, created_by,
         created_at, updated_at, stage, state)
       WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL
         SELECT i + 1 FROM n WHERE i < ?)
       SELECT 'tk_' || i, ?, 'task ' || i, i, '[]', 'cli', 1, i,
         CASE WHEN i % 3 = 0 THEN 'done' WHEN i % 11 = 0 THEN 'dropped'
           ELSE 'open' END,
         CASE WHEN i % 3 = 0 THEN 'done' WHEN i % 11 = 0 THEN 'left-out'
           WHEN i % 7 = 0 THEN 'needs-you' WHEN i % 5 = 0 THEN 'running'
           ELSE 'todo' END
       FROM n WHERE i % ${ids.length} = ?`,
      [from, to, project, index]
    );
  }
};

/**
 * @param {TestServices} t - The services
 * @param {Board} board - A board
 * @param {BoardQuery[]} pages - What to read of it
 * @returns {Promise<{ seen: string[][], answers: any[] }>} The statements of
 * each page and what it answered
 */
const read = async (t, board, pages) => {
  const store = t.store;
  const { all, get } = store;
  /** @type {string[][]} */
  const seen = [];
  const answers = [];
  /**
   * @template {(...args: any[]) => any} T
   * @param {T} query - A query method
   * @returns {T} The same, noting what it is asked
   */
  const noted = query =>
    /** @type {T} */ (
      (sql, params) => {
        seen.at(-1)?.push(sql.replaceAll(/\?(?:,\s*\?)+/g, '?'));

        return query(sql, params);
      }
    );
  Object.assign(store, { all: noted(all), get: noted(get) });

  for (const query of pages) {
    seen.push([]);
    const answer = await t.services.tasks.boardTasks({ board, viewer }, query);
    answers.push(answer);
  }

  Object.assign(store, { all, get });

  return { seen, answers };
};

/**
 * @param {any} page - A page of a board
 * @returns {Record<string, number>} How many each column has
 */
const totals = page =>
  Object.fromEntries(
    page.columns.map((/** @type {any} */ column) => [column.name, column.total])
  );

for (const driver of /** @type {StoreDriver[]} */ (DRIVERS)) {
  describe(`task boards (${driver})`, () => {
    for (const size of [655, 656]) {
      it(`counts warnings on 50 all-project boards for ${size} readable projects`, async () => {
        await using t = await createTestServices({ driver });
        const ids = await projects(t, 2);
        await fill(t, ids, [1, 14]);
        const board = await t.services.tasks.addBoard({ name: 'All' }, viewer);
        const first = /** @type {string} */ (ids[0]);
        const scope = [
          first,
          ...Array.from({ length: size - 1 }, (_, index) => `extra-${index}`),
        ];
        const boards = [
          ...Array.from({ length: 50 }, (_, index) => ({
            ...board,
            id: `bd_${index}`,
          })),
          { ...board, filter: { q: 'unmatched' } },
        ];

        const counts = await t.services.tasks.boardWarnings(
          { ...viewer, scope },
          boards
        );

        assert.deepEqual(counts, [...Array(50).fill(1), 0]);
      });
    }

    it('answers one page per column of 10,000 tasks', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 10);
      const board = await t.services.tasks.addBoard({ name: 'All' }, viewer);
      const columns = /** @type {{ id: string }[]} */ (board.columns);
      const pages = /** @type {BoardQuery[]} */ ([
        { view: 'board' },
        { offset: 5 },
        { column: columns[3]?.id, sort: 'title' },
        { view: 'board', project: ids[0], q: 'task 1' },
      ]);

      await fill(t, ids, [1, 100]);
      const few = await read(t, board, pages);
      await fill(t, ids, [101, 10_000]);
      const many = await read(t, board, pages);

      // Which statements follow depends on what a page holds, never on how
      // many tasks there are.
      assert.deepEqual(
        many.seen.map(page => page.slice(0, 2)),
        few.seen.map(page => page.slice(0, 2))
      );
      assert.ok(many.seen.every(page => page.length <= 4));
      const [first, , done] = many.answers;
      const expected = { open: 0, needs: 0, running: 0, done: 0 };

      for (let i = 1; i <= 10_000; i += 1) {
        if (i % 3 === 0) {
          expected.done += 1;
        } else if (i % 11 === 0) {
          continue;
        } else if (i % 7 === 0) {
          expected.needs += 1;
        } else if (i % 5 === 0) {
          expected.running += 1;
        } else {
          expected.open += 1;
        }
      }

      assert.deepEqual(totals(first), {
        'To do': expected.open,
        'In progress': expected.running,
        'Needs you': expected.needs,
        Done: expected.done,
      });
      assert.equal(first.tasks.length, 100);
      assert.equal(first.unplaced, 0);
      assert.equal(done.total, expected.done);
      assert.equal(done.tasks.length, 25);
      assert.ok(
        done.tasks.every(
          (/** @type {any} */ task) =>
            task.columnId === columns[3]?.id && task.stage === 'done'
        )
      );
    });

    it('stands each state in the column that holds it', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 2);
      await fill(t, ids, [1, 66]);
      const board = await t.services.tasks.addBoard(
        {
          name: 'Own',
          columns: [
            { name: 'Closed', states: ['done', 'left-out'] },
            { name: 'Later' },
            { name: 'Busy', states: ['running', 'needs-you'] },
            { name: 'Never' },
          ],
        },
        viewer
      );
      const page = await t.services.tasks.boardTasks(
        { board, viewer },
        { limit: 100 }
      );
      const names = new Map(board.columns.map(item => [item.id, item.name]));

      for (const task of page.tasks) {
        const expected = /** @type {Record<string, string>} */ ({
          done: 'Closed',
          'left-out': 'Closed',
          running: 'Busy',
          'needs-you': 'Busy',
          todo: 'Later',
        })[task.state];
        assert.equal(names.get(task.columnId), expected, task.state);
      }

      assert.equal(page.total, 66);
      assert.equal(totals(page).Never, 0);
    });

    it('keeps a card where somebody put it while no column holds its state', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 1);
      await fill(t, ids, [1, 8]);
      const tasks = t.services.tasks;
      const board = await tasks.addBoard(
        {
          name: 'Own',
          columns: [
            { name: 'Now' },
            { name: 'Later' },
            { name: 'Busy', states: ['running'] },
            { name: 'Someday' },
          ],
        },
        viewer
      );
      const [now, later, busy, someday] = /** @type {any[]} */ (board.columns);
      const seen = { board, viewer };
      /** @returns {Promise<Record<string, string>>} The column of each task */
      const places = async () => {
        const page = await tasks.boardTasks(seen, { view: 'board' });
        const table = await tasks.boardTasks(seen, {});
        const found = Object.fromEntries(
          page.tasks.map(task => [
            task.id,
            board.columns.find(item => item.id === task.columnId)?.name ?? '',
          ])
        );
        assert.deepEqual(
          Object.fromEntries(
            table.tasks.map(task => [
              task.id,
              board.columns.find(item => item.id === task.columnId)?.name,
            ])
          ),
          found
        );

        return found;
      };
      const move = (/** @type {string} */ taskId, /** @type {any} */ column) =>
        tasks.placeCard(seen, { taskId, column: column.id });

      await move('tk_1', later);
      await move('tk_2', someday);
      await move('tk_4', later);
      await move('tk_4', now);
      const placed = await places();
      assert.deepEqual(
        [placed.tk_1, placed.tk_2, placed.tk_4, placed.tk_5],
        ['Later', 'Someday', 'Now', 'Busy']
      );
      const counted = await tasks.boardTasks(seen, { column: later.id });
      assert.deepEqual(
        [counted.total, counted.tasks.map(task => task.id)],
        [1, ['tk_1']]
      );

      // Work moves it while it runs, and it goes back where it was put.
      await t.store.run("UPDATE tasks SET state = 'running' WHERE id = 'tk_1'");
      const running = await places();
      assert.equal(running.tk_1, 'Busy');
      await assert.rejects(move('tk_1', later), { code: 'E_CONFLICT' });
      await t.store.run("UPDATE tasks SET state = 'todo' WHERE id = 'tk_1'");
      const stopped = await places();
      assert.equal(stopped.tk_1, 'Later');

      await assert.rejects(move('tk_2', busy), { code: 'E_CONFLICT' });
      await assert.rejects(move('tk_2', { id: 'bc_none' }), {
        code: 'E_INVALID',
      });
      // A done one and one that does not exist are not there to move.
      await assert.rejects(move('tk_3', later), { code: 'E_CONFLICT' });
      await assert.rejects(move('tk_none', later), { code: 'E_CONFLICT' });
    });

    it('moves only cards that are on a board filled by hand', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 1);
      await fill(t, ids, [1, 2]);
      const tasks = t.services.tasks;
      const board = await tasks.addBoard(
        {
          name: 'Picked',
          membership: 'added',
          columns: [{ name: 'Now' }, { name: 'Later' }],
        },
        viewer
      );
      const later = /** @type {{ id: string }} */ (board.columns[1]);
      const seen = { board, viewer };
      await tasks.putOnBoard(board, 'tk_1');

      await tasks.placeCard(seen, { taskId: 'tk_1', column: later.id });
      await assert.rejects(
        tasks.placeCard(seen, { taskId: 'tk_2', column: later.id }),
        { code: 'E_CONFLICT' }
      );

      const page = await tasks.boardTasks(seen, {});
      assert.deepEqual(
        page.tasks.map(task => [task.id, task.columnId]),
        [['tk_1', later.id]]
      );
    });

    it('does not undo with a move what happened meanwhile', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 1);
      await fill(t, ids, [1, 2]);
      const tasks = t.services.tasks;
      const columns = [{ name: 'Now' }, { name: 'Later' }];
      const picked = await tasks.addBoard(
        { name: 'Picked', membership: 'added', columns },
        viewer
      );
      const later = /** @type {{ id: string }} */ (picked.columns[1]);
      await tasks.putOnBoard(picked, 'tk_1');

      await Promise.all([
        tasks.placeCard(
          { board: picked, viewer },
          { taskId: 'tk_1', column: later.id }
        ),
        tasks.takeOffBoard(picked, 'tk_1'),
      ]);

      const page = await tasks.boardTasks({ board: picked, viewer }, {});
      assert.equal(page.total, 0);

      const found = await tasks.addBoard({ name: 'Found', columns }, viewer);
      const column = /** @type {{ id: string }} */ (found.columns[1]).id;
      await tasks.removeBoard(found.id);
      await assert.rejects(
        tasks.placeCard({ board: found, viewer }, { taskId: 'tk_1', column }),
        { code: 'E_NOT_FOUND' }
      );
    });

    it('does not count a moved card as one added by hand', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 1);
      await fill(t, ids, [1, 2]);
      const tasks = t.services.tasks;
      const made = await tasks.addBoard(
        { name: 'Own', columns: [{ name: 'Now' }, { name: 'Later' }] },
        viewer
      );
      const later = /** @type {{ id: string }} */ (made.columns[1]).id;
      /**
       * @param {Board} board - The board as stored
       * @param {'added' | 'matching'} membership - Which tasks it shows next
       * @returns {Promise<Board>} It, changed
       */
      const switched = async (board, membership) => {
        const changed = await tasks.updateBoard(
          { id: board.id, input: { revision: board.revision, membership } },
          viewer
        );

        return changed;
      };
      /**
       * @param {Board} board - The board
       * @returns {Promise<[string, string][]>} Its tasks and their columns
       */
      const shown = async board => {
        const page = await tasks.boardTasks({ board, viewer }, {});

        return page.tasks.map(task => [task.id, task.columnId]);
      };
      await tasks.placeCard(
        { board: made, viewer },
        { taskId: 'tk_1', column: later }
      );

      let board = await switched(made, 'added');
      const unadded = await shown(board);
      assert.deepEqual(unadded, []);
      const candidates = await tasks.boardCandidates({ board, viewer }, {});
      assert.deepEqual(
        candidates.tasks.map(task => task.id),
        ['tk_1', 'tk_2']
      );

      // Adding it finds the column it was put in.
      await tasks.putOnBoard(board, 'tk_1');
      const added = await shown(board);
      assert.deepEqual(added, [['tk_1', later]]);

      // What was added stays added, whatever moves while all are shown.
      board = await switched(board, 'matching');
      await tasks.placeCard(
        { board, viewer },
        { taskId: 'tk_1', column: later }
      );
      board = await switched(board, 'added');
      const kept = await shown(board);
      assert.deepEqual(kept, [['tk_1', later]]);
    });

    it('drops the cards of a deleted board and keeps its tasks', async () => {
      await using t = await createTestServices({ driver });
      const ids = await projects(t, 1);
      await fill(t, ids, [1, 12]);
      const tasks = t.services.tasks;
      const board = await tasks.addBoard(
        { name: 'Picked', membership: 'added' },
        viewer
      );
      const before = await tasks.boardCandidates({ board, viewer }, {});
      assert.equal(before.tasks.length, 7);
      assert.equal(before.more, false);
      await tasks.putOnBoard(board, 'tk_1');
      await tasks.putOnBoard(board, 'tk_3');
      await tasks.putOnBoard(board, 'tk_1');
      const page = await tasks.boardTasks({ board, viewer }, {});
      assert.deepEqual(
        page.tasks.map(task => task.id),
        ['tk_1', 'tk_3']
      );

      await tasks.removeBoard(board.id);

      const cards = await t.store.get('SELECT COUNT(*) AS n FROM board_cards');
      const kept = await t.store.get('SELECT COUNT(*) AS n FROM tasks');
      assert.deepEqual([Number(cards?.n), Number(kept?.n)], [0, 12]);
    });

    it('gives one maker fifty boards at most', async () => {
      await using t = await createTestServices({ driver });
      const tasks = t.services.tasks;

      for (let index = 0; index < 50; index += 1) {
        await tasks.addBoard({ name: `Board ${index}` }, viewer);
      }

      await assert.rejects(tasks.addBoard({ name: 'One more' }, viewer), {
        code: 'E_CONFLICT',
      });
      const other = { ...viewer, by: 'person:pe_other' };
      await tasks.addBoard({ name: 'Theirs' }, other);
      const own = await tasks.boards(viewer);
      const theirs = await tasks.boards(other);
      assert.deepEqual([own.length, theirs.length], [50, 1]);
    });
  });
}

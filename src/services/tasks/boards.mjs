/** Boards: a name, which tasks it shows and its columns. */

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromFlag, fromJson, toFlag, toJson } from '#store/columns.mjs';
import { assignments, forUpdate } from '#store/sql.mjs';

import {
  BOARDS_MAX,
  BOARD_COLUMNS_MAX,
  BOARD_LAYOUTS,
  BOARD_MEMBERSHIPS,
  BOARD_PROJECTS_MAX,
  BOARD_STATES,
  MAX_JOB_SEARCH,
} from '../constants.mjs';
import { seesProject } from '../read-scope.mjs';
import { findGoal } from './goal-rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Board, BoardColumn, BoardViewer, TaskDeps } from './types.d.ts' */

const column = z.strictObject({
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(40),
  states: z.array(z.enum(BOARD_STATES)).default([]),
});

const columns = z
  .array(column)
  .min(1)
  .max(BOARD_COLUMNS_MAX)
  .refine(list => {
    const names = list.map(item => item.name.toLowerCase());

    return new Set(names).size === names.length;
  }, 'Each column needs a name of its own')
  .refine(list => {
    const held = list.flatMap(item => item.states);

    return new Set(held).size === held.length;
  }, 'A state is held by one column at most');

const fields = {
  name: z.string().trim().min(1).max(60),
  shared: z.boolean(),
  membership: z.enum(BOARD_MEMBERSHIPS),
  projects: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(BOARD_PROJECTS_MAX)
    .nullable(),
  filter: z.strictObject({
    person: z.string().min(1).max(64).optional(),
    q: z.string().trim().max(MAX_JOB_SEARCH).optional(),
    goal: z.string().min(1).max(64).optional(),
  }),
  columns,
  layout: z.enum(BOARD_LAYOUTS),
};

export const boardInput = z.strictObject({
  name: fields.name,
  shared: fields.shared.default(false),
  membership: fields.membership.default('matching'),
  projects: fields.projects.default(null),
  filter: fields.filter.default({}),
  columns: fields.columns.optional(),
  layout: fields.layout.default('board'),
});

export const boardPatch = z
  .strictObject({
    revision: z.number().int().min(1),
    name: fields.name.optional(),
    shared: fields.shared.optional(),
    membership: fields.membership.optional(),
    projects: fields.projects.optional(),
    filter: fields.filter.optional(),
    columns: fields.columns.optional(),
    layout: fields.layout.optional(),
  })
  .refine(patch => Object.keys(patch).length > 1, 'Nothing to change');

/** The columns a new board starts with: those of the board without a name. */
const FIRST_COLUMNS = /** @type {Omit<BoardColumn, 'id'>[]} */ ([
  { name: 'To do', states: [] },
  { name: 'In progress', states: ['queued', 'running', 'review', 'landing'] },
  { name: 'Needs you', states: ['needs-you'] },
  { name: 'Done', states: ['done'] },
]);

/**
 * @param {Row} row - A stored board
 * @returns {Board} The board
 */
const toBoard = row => ({
  id: String(row.id),
  name: String(row.name),
  ownerId: String(row.owner_id),
  shared: fromFlag(row.shared),
  membership: /** @type {Board['membership']} */ (row.membership),
  projects: fromJson(row.projects, null),
  filter: fromJson(row.filter, {}),
  columns: fromJson(row.columns, []),
  layout: /** @type {Board['layout']} */ (row.layout),
  revision: Number(row.revision),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * A private board is its maker's alone. A shared one names its projects, and
 * only who can read every one of them sees it, its name included.
 *
 * @param {Board} board - A board
 * @param {BoardViewer} viewer - Who asks
 * @returns {boolean} Whether they see it
 */
const sees = (board, { by, scope }) =>
  board.shared
    ? scope === null ||
      Boolean(board.projects?.every(id => seesProject(scope, id)))
    : board.ownerId === by;

/**
 * @param {TaskDeps} deps - The store
 * @param {BoardViewer} viewer - Who asks
 * @returns {Promise<Board[]>} The boards they see, by name
 */
export const listBoards = async ({ store }, viewer) => {
  const rows = await store.all(
    `SELECT * FROM boards WHERE shared = 1 OR owner_id = ?
     ORDER BY LOWER(name), id`,
    [viewer.by]
  );

  return rows.map(toBoard).filter(board => sees(board, viewer));
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} id - The board
 * @param {BoardViewer} viewer - Who asks
 * @param {{ lock?: boolean }} [options] - With `lock`, its row is held until
 * the transaction ends
 * @returns {Promise<Board>} The board
 * @throws `E_NOT_FOUND`, also for one the viewer does not see
 */
export const findBoard = async ({ store }, id, viewer, { lock } = {}) => {
  const row = await store.get(
    `SELECT * FROM boards WHERE id = ?${lock ? forUpdate(store) : ''}`,
    [id]
  );
  const board = row && toBoard(row);

  if (!board || !sees(board, viewer)) {
    throw notFound(`board ${id} not found`);
  }

  return board;
};

/**
 * @param {Pick<Board, 'shared' | 'projects'>} board - A board to be stored
 * @returns {void}
 * @throws `E_INVALID`
 */
const assertNamesProjects = ({ shared, projects }) => {
  if (shared && !projects) {
    throw invalid('A shared board names its projects');
  }
};

/**
 * @param {TaskDeps} deps - The people and the goals
 * @param {Board['filter']} filter - What was asked
 * @param {BoardViewer} viewer - Who asks, who has to read the goal's project
 * @returns {Promise<Board['filter']>} It, with a person by their id and without
 * what narrows nothing
 */
const filterOf = async (deps, { person, q, goal }, viewer) => {
  const { people } = deps;
  let who = person;

  if (goal) {
    const found = await findGoal(deps, goal);

    if (!seesProject(viewer.scope, found.projectId)) {
      throw notFound(`goal ${goal} not found`);
    }
  }

  if (person && person !== 'me' && person !== 'nobody') {
    const known = await people.get(person);
    who = known.id;
  }

  return {
    ...(who && { person: who }),
    ...(q && { q }),
    ...(goal && { goal }),
  };
};

/**
 * A column keeps its id while it is edited, which is what places cards.
 *
 * @param {z.output<typeof columns>} asked - The columns asked for
 * @param {BoardColumn[]} known - Those the board has
 * @returns {BoardColumn[]} Them, each with an id
 */
const identified = (asked, known) => {
  const free = new Set(known.map(item => item.id));

  return asked.map(({ id, name, states }) => ({
    id: id && free.delete(id) ? id : newId(ID_PREFIX.boardColumn),
    name,
    states,
  }));
};

/**
 * @param {TaskDeps} deps - The store and people
 * @param {z.input<typeof boardInput>} input - The board
 * @param {BoardViewer} viewer - Who makes it
 * @returns {Promise<Board>} The stored board
 */
export const addBoard = async (deps, input, viewer) => {
  const data = parseInput(boardInput, input, 'board');
  assertNamesProjects(data);
  const filter = await filterOf(deps, data.filter, viewer);
  const list = identified(data.columns ?? columns.parse(FIRST_COLUMNS), []);
  const id = newId(ID_PREFIX.board);
  const now = deps.clock.now();

  return deps.tx.run(async () => {
    const own = await deps.store.get(
      'SELECT COUNT(*) AS n FROM boards WHERE owner_id = ?',
      [viewer.by]
    );

    if (Number(own?.n) >= BOARDS_MAX) {
      throw conflict(`You can have ${BOARDS_MAX} boards`);
    }

    await deps.store.run(
      `INSERT INTO boards (id, name, owner_id, shared, membership, projects,
         filter, columns, layout, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.name,
        viewer.by,
        toFlag(data.shared),
        data.membership,
        data.projects && toJson([...new Set(data.projects)]),
        toJson(filter),
        toJson(list),
        data.layout,
        now,
        now,
      ]
    );

    return findBoard(deps, id, viewer);
  });
};

/**
 * @param {TaskDeps} deps - The people and the goals
 * @param {Board} board - The stored board
 * @param {{ patch: Omit<z.output<typeof boardPatch>, 'revision'>, viewer: BoardViewer }}
 * change - What changes, and who changes it
 * @returns {Promise<Record<string, string | number | null>>} The columns to set
 */
const changedColumns = async (deps, board, { patch, viewer }) => {
  const { name, shared, membership, projects, filter, layout } = patch;
  let asked;

  if (filter) {
    // A goal the board has already needs no second look, and may be gone.
    const { goal, ...rest } = filter;
    const kept = goal !== undefined && goal === board.filter.goal;
    asked = await filterOf(deps, kept ? rest : filter, viewer);

    if (kept) {
      asked.goal = goal;
    }
  }

  return {
    ...(name !== undefined && { name }),
    ...(shared !== undefined && { shared: toFlag(shared) }),
    ...(membership !== undefined && { membership }),
    ...(projects !== undefined && {
      projects: projects && toJson([...new Set(projects)]),
    }),
    ...(asked && { filter: toJson(asked) }),
    ...(patch.columns && {
      columns: toJson(identified(patch.columns, board.columns)),
    }),
    ...(layout !== undefined && { layout }),
  };
};

/**
 * @param {Pick<Board, 'revision'>} board - The board as stored
 * @param {number} seen - The revision somebody read
 * @returns {void}
 * @throws `E_CONFLICT` when it changed since
 */
export const assertUnchanged = ({ revision }, seen) => {
  if (revision !== seen) {
    throw conflict('This board changed meanwhile. Read it again.');
  }
};

/**
 * Changes a board, unless it changed since it was read. Only its maker makes a
 * shared one private, as it is then theirs alone again.
 *
 * @param {TaskDeps} deps - The store and people
 * @param {{ id: string, input: z.input<typeof boardPatch> }} change - The
 * board and what changes
 * @param {BoardViewer} viewer - Who changes it
 * @returns {Promise<Board>} The changed board
 */
export const updateBoard = async (deps, { id, input }, viewer) => {
  const { revision, ...patch } = parseInput(boardPatch, input, 'board');

  return deps.tx.run(async () => {
    const board = await findBoard(deps, id, viewer, { lock: true });

    assertUnchanged(board, revision);

    if (patch.shared === false && board.shared && board.ownerId !== viewer.by) {
      throw forbidden('Only its maker can make a shared board private');
    }

    assertNamesProjects({ ...board, ...patch });
    const changed = await changedColumns(deps, board, { patch, viewer });
    const { set, params } = assignments(changed);
    await deps.store.run(
      `UPDATE boards SET ${set}, revision = revision + 1, updated_at = ? WHERE id = ?`,
      [...params, deps.clock.now(), id]
    );

    return findBoard(deps, id, viewer);
  });
};

/**
 * Deletes a board, and no task.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The board
 * @returns {Promise<void>}
 */
export const removeBoard = async ({ store }, id) => {
  await store.run('DELETE FROM boards WHERE id = ?', [id]);
};

/** The tasks a board shows, and those somebody added to one. */

import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { inProjects, textSearch, whereClause } from '#store/sql.mjs';

import { BOARD_STATES } from '../constants.mjs';
import { ORDERS, findTask, headsOf, toTask } from './rows.mjs';
import { listed } from './views.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { SqlCondition } from '../types.d.ts' */
/** @import { Board, BoardColumn, BoardQuery, BoardTask, BoardTaskPage, BoardViewer, TaskDeps, TaskProgress, TaskView } from './types.d.ts' */

/** The tasks one page of the ones to add holds. */
const CANDIDATES = 8;

export const boardCandidates = z.strictObject({
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

/**
 * @param {BoardColumn[]} columns - The columns of a board
 * @param {TaskProgress} state - A state
 * @returns {number} The column holding it, else -1
 */
const holding = (columns, state) =>
  columns.findIndex(column => column.states.some(held => held === state));

/**
 * Where a task stands: in the column holding its state, an open one else in the
 * first column that holds nothing. A closed task that no column holds is not on
 * the board.
 *
 * @param {BoardColumn[]} columns - The columns of a board
 * @param {Pick<TaskView, 'stage' | 'state'>} task - A task
 * @returns {number} Its column, or -1
 */
const columnOf = (columns, { stage, state }) => {
  if (stage === 'done') {
    return holding(columns, 'done');
  }

  if (stage === 'dropped') {
    return holding(columns, 'left-out');
  }

  const held = holding(columns, state);

  return held === -1
    ? columns.findIndex(column => column.states.length === 0)
    : held;
};

/**
 * @param {number} index - A column, or -1 for none
 * @returns {string} It in SQL
 */
const sqlColumn = index => (index === -1 ? 'NULL' : String(index));

/**
 * `columnOf` as SQL. Only numbers and the state names of the code are written
 * into it.
 *
 * @param {BoardColumn[]} columns - The columns of a board
 * @returns {string} The column of a row, or NULL
 */
const placeSql = columns => {
  const open = columns.flatMap((column, index) => {
    const states = BOARD_STATES.filter(
      state => state !== 'left-out' && column.states.includes(state)
    );
    const list = states.map(state => `'${state}'`).join(', ');

    return states.length ? [`WHEN state IN (${list}) THEN ${index}`] : [];
  });
  const free = columns.findIndex(column => column.states.length === 0);

  return `CASE WHEN stage = 'done' THEN ${sqlColumn(holding(columns, 'done'))}
    WHEN stage = 'dropped' THEN ${sqlColumn(holding(columns, 'left-out'))}
    ${open.join(' ')} ELSE ${sqlColumn(free)} END`;
};

/**
 * @param {BoardColumn[]} columns - The columns of a board
 * @returns {SqlCondition} The stages its columns can show, written out so that
 * the index of the open tasks serves a board of open ones
 */
const stagesOf = columns => {
  const closed = [
    holding(columns, 'done') !== -1 && 'done',
    holding(columns, 'left-out') !== -1 && 'dropped',
  ].filter(Boolean);
  const list = closed.map(stage => `'${stage}'`).join(', ');

  return [closed.length ? `stage IN ('open', ${list})` : "stage = 'open'"];
};

/**
 * @param {string | undefined} person - Whom a board is narrowed to
 * @param {string | null} viewer - Who reads it, when a person
 * @returns {SqlCondition} The tasks that keeps
 */
const personCondition = (person, viewer) => {
  if (!person) {
    return null;
  }

  if (person === 'nobody') {
    return ['person_id IS NULL'];
  }

  const id = person === 'me' ? viewer : person;

  return id ? ['person_id = ?', id] : ['1 = 0'];
};

/**
 * @param {Board} board - A board
 * @param {string[] | null} scope - What the viewer may read
 * @returns {string[] | null} The projects whose tasks it shows them
 */
const projectsOf = ({ projects }, scope) => {
  if (!projects) {
    return scope;
  }

  return scope ? projects.filter(id => scope.includes(id)) : projects;
};

/**
 * An orchestrator may search no words, its board's own included: the matches
 * would tell them.
 *
 * @param {Board} board - The board
 * @param {BoardViewer} viewer - Who reads it
 * @param {BoardQuery} query - What the page narrows it by
 * @returns {SqlCondition[]} The tasks on it
 */
const conditionsOf = (board, { scope, personId, blind }, query) => {
  const matching = board.membership === 'matching';
  const filter = matching ? board.filter : {};
  const texts = ['title', 'body'];

  return [
    inProjects('project_id', projectsOf(board, scope)),
    query.project ? ['project_id = ?', query.project] : null,
    matching
      ? null
      : [
          'id IN (SELECT task_id FROM board_cards WHERE board_id = ?)',
          board.id,
        ],
    personCondition(filter.person, personId),
    textSearch(texts, blind ? undefined : filter.q),
    textSearch(texts, blind ? undefined : query.q),
    stagesOf(board.columns),
  ];
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} place - The column of a row, in SQL
 * @param {SqlCondition[]} conditions - The tasks on the board
 * @returns {Promise<Map<number, number>>} How many each column has, and under
 * -1 the open ones that no column takes
 */
const countPlaces = async ({ store }, place, conditions) => {
  const { where, params } = whereClause(conditions);
  const rows = await store.all(
    `SELECT place, COUNT(*) AS n
     FROM (SELECT ${place} AS place FROM tasks ${where}) AS found
     GROUP BY place`,
    params
  );

  return new Map(
    rows.map(row => [
      row.place === null ? -1 : Number(row.place),
      Number(row.n),
    ])
  );
};

/**
 * @param {TaskDeps} deps - The store
 * @param {Board} board - The board
 * @param {Row[]} rows - Stored tasks on it
 * @returns {Promise<BoardTask[]>} Them as a list shows them, with their column
 */
const placed = async (deps, board, rows) => {
  const tasks = await listed(deps, rows);

  return tasks.map(task => ({
    ...task,
    columnId: /** @type {BoardColumn} */ (
      board.columns[columnOf(board.columns, task)]
    ).id,
  }));
};

/**
 * @param {Board} board - The board
 * @param {string | undefined} id - One of its columns
 * @returns {number | null} Its place, or null for all columns
 * @throws `E_INVALID`
 */
const chosenColumn = (board, id) => {
  if (id === undefined) {
    return null;
  }

  const index = board.columns.findIndex(column => column.id === id);

  if (index === -1) {
    throw invalid('This board has no such column');
  }

  return index;
};

/**
 * With `view` as `board`, the first tasks of every column, or of the one asked
 * for, without their texts. Else one page of the tasks of the board, or of one column of it.
 *
 * @param {TaskDeps} deps - The store
 * @param {{ board: Board, viewer: BoardViewer }} read - The board, as `viewer`
 * may see it
 * @param {BoardQuery} query - The filters and the page
 * @returns {Promise<BoardTaskPage>} The tasks, and how many each column has
 */
export const boardTasks = async (deps, { board, viewer }, query) => {
  const { sort = 'order', offset = 0, limit = 25 } = query;
  const only = chosenColumn(board, query.column);
  const place = placeSql(board.columns);
  const conditions = conditionsOf(board, viewer, query);
  const counts = await countPlaces(deps, place, conditions);
  const columns = board.columns.map((column, index) => ({
    ...column,
    total: counts.get(index) ?? 0,
  }));
  const total =
    only === null
      ? columns.reduce((sum, column) => sum + column.total, 0)
      : /** @type {{ total: number }} */ (columns[only]).total;
  const unplaced = counts.get(-1) ?? 0;
  const shown = [
    ...conditions,
    [only === null ? `${place} IS NOT NULL` : `${place} = ${only}`],
  ];

  if (query.view === 'board') {
    const rows = await headsOf(deps, {
      place,
      conditions: /** @type {SqlCondition[]} */ (shown),
      sort,
      limit,
    });
    const found = await placed(deps, board, rows);
    // A card shows no text, and a board has hundreds.
    const tasks = found.map(({ body: _body, ...card }) => card);

    return { columns, tasks, total, offset: 0, unplaced };
  }

  const { where, params } = whereClause(/** @type {SqlCondition[]} */ (shown));
  const rows = await deps.store.all(
    `SELECT * FROM tasks ${where} ORDER BY ${ORDERS[sort]} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  const tasks = await placed(deps, board, rows);

  return {
    columns,
    tasks,
    total,
    offset: Math.min(offset, total),
    unplaced,
  };
};

/**
 * @param {Board} board - A board
 * @returns {void}
 * @throws `E_CONFLICT` for one that finds its tasks itself
 */
const assertTakesCards = board => {
  if (board.membership !== 'added') {
    throw conflict('This board shows what its filter finds');
  }
};

/**
 * @param {TaskDeps} deps - The store
 * @param {{ board: Board, viewer: BoardViewer }} read - The board
 * @param {z.input<typeof boardCandidates>} query - The search and the page
 * @returns {Promise<{ tasks: { id: string, projectId: string, title: string }[], page: number, more: boolean }>}
 * The open tasks of its projects that are not on it
 */
export const candidatesFor = async (deps, { board, viewer }, query) => {
  const { q, page } = parseInput(boardCandidates, query, 'query');
  assertTakesCards(board);
  const { where, params } = whereClause([
    inProjects('project_id', projectsOf(board, viewer.scope)),
    ["stage = 'open'"],
    [
      'id NOT IN (SELECT task_id FROM board_cards WHERE board_id = ?)',
      board.id,
    ],
    textSearch(['title', 'body'], q),
  ]);
  const rows = await deps.store.all(
    `SELECT * FROM tasks ${where} ORDER BY ${ORDERS.order} LIMIT ? OFFSET ?`,
    [...params, CANDIDATES + 1, (page - 1) * CANDIDATES]
  );
  const tasks = rows.slice(0, CANDIDATES).map(row => {
    const { id, projectId, title } = toTask(row);

    return { id, projectId, title };
  });

  return { tasks, page, more: rows.length > CANDIDATES };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {Board} board - A board whose tasks are added by hand
 * @param {string} taskId - A task of one of its projects
 * @returns {Promise<void>} Once it is on the board, also when it was before
 */
export const putOnBoard = async (deps, board, taskId) => {
  assertTakesCards(board);
  const task = await findTask(deps, taskId);

  if (board.projects && !board.projects.includes(task.projectId)) {
    throw conflict('This board takes tasks of its own projects only');
  }

  await deps.store.run(
    'INSERT INTO board_cards (board_id, task_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
    [board.id, taskId]
  );
};

/**
 * @param {TaskDeps} deps - The store
 * @param {Board} board - A board whose tasks are added by hand
 * @param {string} taskId - A task on it
 * @returns {Promise<void>} Once it is off, which deletes no task
 */
export const takeOffBoard = async (deps, board, taskId) => {
  assertTakesCards(board);
  await deps.store.run(
    'DELETE FROM board_cards WHERE board_id = ? AND task_id = ?',
    [board.id, taskId]
  );
};

/** The tasks a board shows, and those somebody added to one. */

import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { inProjects, sqlList, textSearch, whereClause } from '#store/sql.mjs';

import { BOARD_STATES } from '../constants.mjs';
import { findBoard } from './boards.mjs';
import { ORDERS, findTask, goalCondition, headsOf, toTask } from './rows.mjs';
import { listed } from './views.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { SqlCondition } from '../types.d.ts' */
/** @import { Board, BoardColumn, BoardQuery, BoardTask, BoardTaskPage, BoardViewer, TaskDeps, TaskProgress, TaskView } from './types.d.ts' */

/** @typedef {{ sql: string, params: SqlValue[] }} Place */

/** The tasks one page of the ones to add holds. */
const CANDIDATES = 8;

export const boardPlace = z.strictObject({
  column: z.string().min(1).max(64),
});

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
 * @param {BoardColumn[]} columns - The columns of a board
 * @returns {number[]} Those that hold no state, which work moves nothing into
 */
const freeColumns = columns =>
  columns.flatMap((column, index) => (column.states.length ? [] : [index]));

/**
 * Where a task stands: in the column holding its state, an open one else in the
 * column somebody put it in, else in the first column that holds nothing. A
 * closed task that no column holds is not on the board.
 *
 * @param {BoardColumn[]} columns - The columns of a board
 * @param {Pick<TaskView, 'stage' | 'state'>} task - A task
 * @param {string | undefined} put - The column somebody put it in
 * @returns {number} Its column, or -1
 */
const columnOf = (columns, { stage, state }, put) => {
  if (stage === 'done') {
    return holding(columns, 'done');
  }

  if (stage === 'dropped') {
    return holding(columns, 'left-out');
  }

  const held = holding(columns, state);

  if (held !== -1) {
    return held;
  }

  const free = freeColumns(columns);

  return (
    free.find(index => columns[index]?.id === put) ??
    /** @type {number} */ (free[0] ?? -1)
  );
};

/**
 * @param {number} index - A column, or -1 for none
 * @returns {string} It in SQL
 */
const sqlColumn = index => (index === -1 ? 'NULL' : String(index));

/**
 * @param {Board} board - A board
 * @returns {Place} The column of an open row that no column holds
 */
const restSql = ({ id, columns }) => {
  const [first = -1, ...others] = freeColumns(columns);

  if (others.length === 0) {
    return { sql: sqlColumn(first), params: [] };
  }

  const cases = others.map(index => `WHEN ? THEN ${index}`).join(' ');

  return {
    sql: `CASE (SELECT column_id FROM board_cards
      WHERE board_id = ? AND task_id = tasks.id) ${cases} ELSE ${first} END`,
    params: [
      id,
      ...others.map(index => /** @type {BoardColumn} */ (columns[index]).id),
    ],
  };
};

/**
 * `columnOf` as SQL. Only numbers and the state names of the code are written
 * into it, and ids are bound to it.
 *
 * @param {Board} board - A board
 * @returns {Place} The column of a row, or NULL
 */
const placeSql = board => {
  const columns = board.columns;
  const open = columns.flatMap((column, index) => {
    const states = BOARD_STATES.filter(
      state => state !== 'left-out' && column.states.includes(state)
    );
    const list = states.map(state => `'${state}'`).join(', ');

    return states.length ? [`WHEN state IN (${list}) THEN ${index}`] : [];
  });
  const rest = restSql(board);

  return {
    sql: `CASE WHEN stage = 'done' THEN ${sqlColumn(holding(columns, 'done'))}
    WHEN stage = 'dropped' THEN ${sqlColumn(holding(columns, 'left-out'))}
    ${open.join(' ')} ELSE ${rest.sql} END`,
    params: rest.params,
  };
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
          'id IN (SELECT task_id FROM board_cards WHERE board_id = ? AND added = 1)',
          board.id,
        ],
    personCondition(filter.person, personId),
    goalCondition(filter.goal),
    textSearch(texts, blind ? undefined : filter.q),
    textSearch(texts, blind ? undefined : query.q),
    stagesOf(board.columns),
  ];
};

/**
 * @param {TaskDeps} deps - The store
 * @param {BoardViewer} viewer - The reader
 * @param {Board[]} boards - Boards visible to the reader
 * @returns {Promise<number[]>} Open tasks needing attention on each board
 */
export const boardWarnings = async ({ store }, viewer, boards) => {
  if (!boards.length || viewer.blind) {
    return [];
  }
  // The number of readable projects can make even 50 boards bind too much.
  // Keep below SQLite's parameter limit and the compound SELECT limit.
  const totals = [];
  let batch = [];
  let bindings = 0;
  for (const board of boards) {
    const query = whereClause([
      ...conditionsOf(board, viewer, {}),
      ["stage = 'open' AND state = 'needs-you'"],
    ]);
    if (
      batch.length &&
      (batch.length === 50 || bindings + query.params.length > 32_766)
    ) {
      const counts = await warningCounts(store, batch);
      totals.push(...counts);
      batch = [];
      bindings = 0;
    }
    batch.push(query);
    bindings += query.params.length;
  }
  const last = await warningCounts(store, batch);
  return [...totals, ...last];
};

/**
 * @param {TaskDeps['store']} store - The store
 * @param {ReturnType<typeof whereClause>[]} batch - One query per board
 * @returns {Promise<number[]>} Counts in the same order as the boards
 */
const warningCounts = async (store, batch) => {
  const counts = await store.all(
    batch
      .map(
        ({ where }, index) =>
          `SELECT ${index} AS position, COUNT(*) AS n FROM tasks ${where}`
      )
      .join(' UNION ALL '),
    batch.flatMap(query => query.params)
  );
  const byIndex = new Map(
    counts.map(row => [Number(row.position), Number(row.n)])
  );
  return batch.map((_, index) => byIndex.get(index) ?? 0);
};

/**
 * @param {TaskDeps} deps - The store
 * @param {Place} place - The column of a row, in SQL
 * @param {SqlCondition[]} conditions - The tasks on the board
 * @returns {Promise<Map<number, number>>} How many each column has, and under
 * -1 the open ones that no column takes
 */
const countPlaces = async ({ store }, place, conditions) => {
  const { where, params } = whereClause(conditions);
  const rows = await store.all(
    `SELECT place, COUNT(*) AS n
     FROM (SELECT ${place.sql} AS place FROM tasks ${where}) AS found
     GROUP BY place`,
    [...place.params, ...params]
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
 * @returns {Promise<Map<string, string>>} The columns somebody put some of them
 * in, read only where there is more than one to choose from
 */
const putColumns = async ({ store }, { id, columns }, rows) => {
  if (freeColumns(columns).length < 2 || rows.length === 0) {
    return new Map();
  }

  const ids = rows.map(row => String(row.id));
  const cards = await store.all(
    `SELECT task_id, column_id FROM board_cards
     WHERE board_id = ? AND task_id IN ${sqlList(ids)}`,
    [id, ...ids]
  );

  return new Map(
    cards.map(card => [String(card.task_id), String(card.column_id)])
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
  const put = await putColumns(deps, board, rows);

  return tasks.map(task => ({
    ...task,
    columnId: /** @type {BoardColumn} */ (
      board.columns[columnOf(board.columns, task, put.get(task.id))]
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
  const place = placeSql(board);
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
    [
      only === null ? `${place.sql} IS NOT NULL` : `${place.sql} = ${only}`,
      ...place.params,
    ],
  ];

  if (query.view === 'board') {
    const rows = await headsOf(deps, {
      place: place.sql,
      placeParams: place.params,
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
 * @returns {Promise<{ tasks: { id: string, projectId: string, title: string, issueLink: TaskView['issueLink'] }[], page: number, more: boolean }>}
 * The open tasks of its projects that are not on it
 */
export const candidatesFor = async (deps, { board, viewer }, query) => {
  const { q, page } = parseInput(boardCandidates, query, 'query');
  assertTakesCards(board);
  const { where, params } = whereClause([
    inProjects('project_id', projectsOf(board, viewer.scope)),
    ["stage = 'open'"],
    [
      'id NOT IN (SELECT task_id FROM board_cards WHERE board_id = ? AND added = 1)',
      board.id,
    ],
    textSearch(['title', 'body'], q),
  ]);
  const rows = await deps.store.all(
    `SELECT * FROM tasks ${where} ORDER BY ${ORDERS.order} LIMIT ? OFFSET ?`,
    [...params, CANDIDATES + 1, (page - 1) * CANDIDATES]
  );
  const found = rows.slice(0, CANDIDATES).map(toTask);
  const links = await deps.issues.taskLinks(found);
  const tasks = found.map(({ id, projectId, title }, index) => ({
    id,
    projectId,
    title,
    issueLink: links[index],
  }));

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
    `INSERT INTO board_cards (board_id, task_id, added) VALUES (?, ?, 1)
     ON CONFLICT (board_id, task_id) DO UPDATE SET added = 1`,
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

/**
 * Puts a card in a column that holds no state. Only what nobody started moves
 * by hand: work places the rest. It adds no task to a board filled by hand, so
 * one taken off meanwhile stays off.
 *
 * @param {TaskDeps} deps - The store
 * @param {{ board: Board, viewer: BoardViewer }} read - The board
 * @param {{ taskId: string, column: string }} card - A task on it and the
 * column it goes to
 * @returns {Promise<void>}
 * @throws `E_CONFLICT` for a column work moves cards into, and for a task that
 * was started or is not on the board
 */
export const placeCard = async (
  deps,
  { board: { id }, viewer },
  { taskId, column }
) =>
  deps.tx.run(async () => {
    // Read again and held, as it can change or go while this runs.
    const board = await findBoard(deps, id, viewer, { lock: true });
    const index = /** @type {number} */ (chosenColumn(board, column));

    if (!freeColumns(board.columns).includes(index)) {
      throw conflict('Only work moves cards into this column');
    }

    const { where, params } = whereClause([
      ...conditionsOf(board, viewer, {}),
      ['id = ?', taskId],
      ["stage = 'open' AND state = 'todo'"],
    ]);
    const found = await deps.store.get(`SELECT id FROM tasks ${where}`, params);

    if (!found) {
      throw conflict(
        'Only a task of this board that nobody started can be moved'
      );
    }

    await deps.store.run(
      `INSERT INTO board_cards (board_id, task_id, column_id, added)
       VALUES (?, ?, ?, 0)
       ON CONFLICT (board_id, task_id) DO UPDATE SET column_id = excluded.column_id`,
      [board.id, taskId, column]
    );
  });

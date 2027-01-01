import { notFound } from '#core/errors.mjs';
import { fromJson, num } from '#store/columns.mjs';
import {
  forUpdate,
  inProjects,
  sqlList,
  textSearch,
  whereClause,
} from '#store/sql.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { SqlCondition } from '../types.d.ts' */
/** @import { PlannedTask, TaskDeps, TaskProgress, TaskQuery } from './types.d.ts' */

/**
 * @param {Row} row - A stored task
 * @returns {PlannedTask & { writers: string[], rank: number }} The task, the
 * people whose words it has, and its place in the list
 */
export const toTask = row => ({
  id: String(row.id),
  projectId: String(row.project_id),
  title: String(row.title),
  body: String(row.body),
  stage: /** @type {PlannedTask['stage']} */ (row.stage),
  personId: row.person_id === null ? null : String(row.person_id),
  issue: fromJson(row.issue, null),
  jobId: row.job_id === null ? null : String(row.job_id),
  fromIssue: Boolean(row.from_issue),
  goalId: row.goal_id === null ? null : String(row.goal_id),
  needs: fromJson(row.needs, []),
  createdBy: String(row.created_by),
  doneBy: row.done_by === null ? null : String(row.done_by),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  revision: Number(row.revision),
  writers: fromJson(row.writers, []),
  rank: Number(row.rank),
});

/**
 * @param {TaskDeps} deps - The store
 * @param {string} id - The task
 * @param {{ lock?: boolean }} [options] - With `lock`, its row is held until
 * the transaction ends
 * @returns {Promise<ReturnType<typeof toTask>>} The task
 * @throws `E_NOT_FOUND`
 */
export const findTask = async ({ store }, id, { lock } = {}) => {
  const row = await store.get(
    `SELECT * FROM tasks WHERE id = ?${lock ? forUpdate(store) : ''}`,
    [id]
  );

  if (!row) {
    throw notFound(`task ${id} not found`);
  }

  return toTask(row);
};

export const ORDERS = {
  order: `CASE WHEN stage = 'open' THEN 0 ELSE 1 END,
    CASE WHEN stage = 'open' THEN project_id END,
    CASE WHEN stage = 'open' THEN rank END, updated_at DESC, id`,
  updated: 'updated_at DESC, id',
  title: 'LOWER(title), id',
};

/**
 * @param {string | undefined} goal - A goal, or `none` for the tasks of none
 * @returns {SqlCondition} The tasks that keeps
 */
export const goalCondition = goal => {
  if (!goal) {
    return null;
  }

  return goal === 'none' ? ['goal_id IS NULL'] : ['goal_id = ?', goal];
};

/**
 * @param {TaskQuery} query - Readable projects and filters
 * @returns {SqlCondition[]} The tasks they keep
 */
const filtersOf = ({ scope, project, goal, q }) => [
  inProjects('project_id', scope),
  project ? ['project_id = ?', project] : null,
  goalCondition(goal),
  textSearch(['title', 'body'], q),
];

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects and filters
 * @returns {Promise<{ open: number, done: number, leftOut: number }>} How many
 * tasks there are by stage
 */
export const stageCounts = async ({ store }, query) => {
  const { where, params } = whereClause(filtersOf(query));
  const counts = await store.get(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN stage = 'open' THEN 1 ELSE 0 END) AS open,
       SUM(CASE WHEN stage = 'done' THEN 1 ELSE 0 END) AS done
     FROM tasks ${where}`,
    params
  );
  const open = num(counts?.open) ?? 0;
  const done = num(counts?.done) ?? 0;

  return { open, done, leftOut: Number(counts?.total) - open - done };
};

/**
 * One page of tasks. By `order`, the open ones by project and place, then the
 * others, the latest first.
 *
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery & { stage?: PlannedTask['stage'], states?: readonly TaskProgress[] }} query
 * - Readable projects, filters and the page. With `states`, only open tasks
 * saved in one of them
 * @returns {Promise<{ rows: Row[], total: number, open: number, done: number, leftOut: number }>}
 * The page, how many match the stage, and how many there are by stage
 */
export const pageRows = async (deps, query) => {
  const { stage, states, sort = 'order', offset = 0, limit = 50 } = query;
  const counts = await stageCounts(deps, query);
  const { where, params } = whereClause([
    ...filtersOf(query),
    stage ? ['stage = ?', stage] : null,
    // Written out, so that the index of the open tasks serves it.
    states
      ? [`stage = 'open' AND state IN ${sqlList(states)}`, ...states]
      : null,
  ]);
  const rows = await deps.store.all(
    `SELECT * FROM tasks ${where} ORDER BY ${ORDERS[sort]} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  const { open, done, leftOut } = counts;
  const byStage = { open, done, dropped: leftOut };

  return {
    rows,
    total: stage ? byStage[stage] : open + done + leftOut,
    ...counts,
  };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects and filters
 * @returns {Promise<Map<string, number>>} How many open tasks each saved state
 * has
 */
export const stateCounts = async ({ store }, query) => {
  const { where, params } = whereClause([
    ...filtersOf(query),
    ["stage = 'open'"],
  ]);
  const rows = await store.all(
    `SELECT state, COUNT(*) AS n FROM tasks ${where} GROUP BY state`,
    params
  );

  return new Map(rows.map(row => [String(row.state), Number(row.n)]));
};

/**
 * The first tasks of every column, in one query.
 *
 * @param {TaskDeps} deps - The store
 * @param {{ place: string, placeParams?: SqlValue[], conditions: SqlCondition[], sort?: TaskQuery['sort'], limit: number }}
 * columns - The column of a row as SQL written in code and what is bound to it,
 * the tasks asked for, their order and how many a column shows
 * @returns {Promise<Row[]>} The tasks, those of one column in their order
 */
export const headsOf = async (
  { store },
  { place, placeParams = [], conditions, sort = 'order', limit }
) => {
  const { where, params } = whereClause(conditions);

  // Only ids are ranked: sorting would otherwise copy the texts of all.
  return store.all(
    `SELECT tasks.* FROM (
       SELECT id AS card, ROW_NUMBER() OVER (
         PARTITION BY ${place} ORDER BY ${ORDERS[sort]}) AS place
       FROM tasks ${where}
     ) AS ranked JOIN tasks ON tasks.id = ranked.card
     WHERE ranked.place <= ? ORDER BY ranked.place`,
    [...placeParams, ...params, limit]
  );
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects, filters, the sort and how many
 * a column shows
 * @param {Record<string, readonly TaskProgress[]>} columns - The states of each
 * column, as named in code
 * @returns {Promise<Row[]>} The first open tasks of every column
 */
export const columnHeads = async (deps, query, columns) => {
  const cases = Object.entries(columns)
    .map(
      ([id, states]) =>
        `WHEN state IN (${states.map(state => `'${state}'`).join(', ')}) THEN '${id}'`
    )
    .join(' ');
  const rows = await headsOf(deps, {
    place: `CASE ${cases} END`,
    conditions: [...filtersOf(query), ["stage = 'open'"]],
    sort: query.sort,
    limit: query.limit ?? 20,
  });

  return rows;
};

/**
 * Where the open tasks of some projects begin and end.
 *
 * @param {TaskDeps} deps - The store
 * @param {string[]} projects - Their ids
 * @returns {Promise<Map<string, { first: number, last: number }>>} The ranks by
 * project
 */
export const openEnds = async ({ store }, projects) => {
  if (projects.length === 0) {
    return new Map();
  }

  const rows = await store.all(
    `SELECT project_id, MIN(rank) AS first, MAX(rank) AS last FROM tasks
     WHERE stage = 'open' AND project_id IN ${sqlList(projects)}
     GROUP BY project_id`,
    projects
  );

  return new Map(
    rows.map(row => [
      String(row.project_id),
      { first: Number(row.first), last: Number(row.last) },
    ])
  );
};

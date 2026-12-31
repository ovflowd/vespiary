import { notFound } from '#core/errors.mjs';
import { fromJson, num } from '#store/columns.mjs';
import { forUpdate, inProjects, textSearch, whereClause } from '#store/sql.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { PlannedTask, TaskDeps, TaskQuery } from './types.d.ts' */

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

const ORDERS = {
  order: `CASE WHEN stage = 'open' THEN 0 ELSE 1 END,
    CASE WHEN stage = 'open' THEN project_id END,
    CASE WHEN stage = 'open' THEN rank END, updated_at DESC, id`,
  updated: 'updated_at DESC, id',
  title: 'LOWER(title), id',
};

/**
 * One page of tasks. By `order`, the open ones by project and place, then the
 * others, the latest first.
 *
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery & { stage?: PlannedTask['stage'] }} query - Readable
 * projects, filters and the page, without a `limit` for all
 * @returns {Promise<{ rows: Row[], total: number, open: number, done: number, leftOut: number }>}
 * The page, how many match, and how many there are by stage
 */
export const pageRows = async ({ store }, query) => {
  const { scope, project, q, stage, sort = 'order', offset = 0, limit } = query;
  const filters = [
    inProjects('project_id', scope),
    project
      ? /** @type {[string, string]} */ (['project_id = ?', project])
      : null,
    textSearch(['title', 'body'], q),
  ];
  const all = whereClause(filters);
  const counts = await store.get(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN stage = 'open' THEN 1 ELSE 0 END) AS open,
       SUM(CASE WHEN stage = 'done' THEN 1 ELSE 0 END) AS done
     FROM tasks ${all.where}`,
    all.params
  );
  const { where, params } = whereClause([
    ...filters,
    stage ? ['stage = ?', stage] : null,
  ]);
  const page = limit === undefined ? '' : 'LIMIT ? OFFSET ?';
  const rows = await store.all(
    `SELECT * FROM tasks ${where} ORDER BY ${ORDERS[sort]} ${page}`,
    limit === undefined ? params : [...params, limit, offset]
  );
  const open = num(counts?.open) ?? 0;
  const done = num(counts?.done) ?? 0;
  const every = Number(counts?.total);
  const byStage = { open, done, dropped: every - open - done };

  return {
    rows,
    total: stage ? byStage[stage] : every,
    open,
    done,
    leftOut: byStage.dropped,
  };
};

/**
 * Where the open tasks of each project begin and end.
 *
 * @param {TaskDeps} deps - The store
 * @returns {Promise<Map<string, { first: number, last: number }>>} The ranks by
 * project
 */
export const openEnds = async ({ store }) => {
  const rows = await store.all(
    `SELECT project_id, MIN(rank) AS first, MAX(rank) AS last FROM tasks
     WHERE stage = 'open' GROUP BY project_id`
  );

  return new Map(
    rows.map(row => [
      String(row.project_id),
      { first: Number(row.first), last: Number(row.last) },
    ])
  );
};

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

/**
 * One page of tasks: the open ones by project and place, then the others, the
 * latest first.
 *
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects, filters and the page
 * @returns {Promise<{ rows: Row[], total: number, open: number }>} The page
 */
export const pageRows = async ({ store }, query) => {
  const { scope, project, q, offset = 0, limit = 50 } = query;
  const { where, params } = whereClause([
    inProjects('project_id', scope),
    project ? ['project_id = ?', project] : null,
    textSearch(['title', 'body'], q),
  ]);
  const counts = await store.get(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN stage = 'open' THEN 1 ELSE 0 END) AS open
     FROM tasks ${where}`,
    params
  );
  const rows = await store.all(
    `SELECT * FROM tasks ${where}
     ORDER BY CASE WHEN stage = 'open' THEN 0 ELSE 1 END,
       CASE WHEN stage = 'open' THEN project_id END,
       CASE WHEN stage = 'open' THEN rank END, updated_at DESC, id
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return { rows, total: Number(counts?.total), open: num(counts?.open) ?? 0 };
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

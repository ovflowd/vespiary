import { notFound } from '#core/errors.mjs';
import { fromJson, num } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { toTask } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { TaskDeps, TaskGoal } from './types.d.ts' */
/** @typedef {TaskGoal & { writers: string[], taskCount: number, startedBy: string | null, startedToken: string | null }} StoredGoal */

/**
 * @param {Row} row - A stored goal
 * @returns {StoredGoal} The goal, with what only the services read
 */
export const toGoal = row => ({
  id: String(row.id),
  projectId: String(row.project_id),
  title: String(row.title),
  body: String(row.body),
  stage: /** @type {TaskGoal['stage']} */ (row.stage),
  reason: row.reason === null ? null : String(row.reason),
  startedAt: num(row.started_at),
  createdBy: String(row.created_by),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  revision: Number(row.revision),
  writers: fromJson(row.writers, []),
  taskCount: Number(row.task_count),
  startedBy: row.started_by === null ? null : String(row.started_by),
  startedToken: row.started_token === null ? null : String(row.started_token),
});

/**
 * @param {TaskDeps} deps - The store
 * @param {string} id - The goal
 * @param {{ lock?: boolean }} [options] - With `lock`, its row is held until
 * the transaction ends
 * @returns {Promise<StoredGoal>} The goal
 * @throws `E_NOT_FOUND`
 */
export const findGoal = async ({ store }, id, { lock } = {}) => {
  const row = await store.get(
    `SELECT * FROM task_goals WHERE id = ?${lock ? forUpdate(store) : ''}`,
    [id]
  );

  if (!row) {
    throw notFound(`goal ${id} not found`);
  }

  return toGoal(row);
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} id - A goal
 * @returns {Promise<Row[]>} Its tasks as stored, in their order
 */
export const goalTaskRows = async ({ store }, id) => {
  const rows = await store.all(
    'SELECT * FROM tasks WHERE goal_id = ? ORDER BY rank, id',
    [id]
  );

  return rows;
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} id - A goal
 * @returns {Promise<ReturnType<typeof toTask>[]>} Its tasks, in their order
 */
export const goalTasks = async (deps, id) => {
  const rows = await goalTaskRows(deps, id);

  return rows.map(toTask);
};

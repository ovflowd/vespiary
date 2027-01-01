/**
 * How far each task is, saved on it so that lists, columns and counts read no
 * job. A write here leaves `revision`, which Start compares, and `updated_at`,
 * which orders the done tasks.
 */

import { sqlList } from '#store/sql.mjs';

import { standings } from './standing.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Placed, Standing } from './standing.mjs' */
/** @import { TaskDeps } from './types.d.ts' */

/** What working out a task takes, and what was saved. No words of it. */
const COLUMNS = `id, project_id, stage, person_id, job_id, revision, state,
  state_reason, work_id, startable`;

/** Tasks worked out at once: a statement binds only so many values. */
const BATCH = 200;

/**
 * Also those without a job: a linked one may be gone, and a version from before
 * the states were saved may have taken a task from a person.
 */
const EVERY = `job_id IS NOT NULL OR state <> 'todo'
  OR (startable = 0 AND person_id IS NULL)
  OR id IN (SELECT task_id FROM jobs
    WHERE task_linked = 1 AND task_id IS NOT NULL)`;

/** Those with a job that changed since a time. */
const CHANGED = `id IN (SELECT task_id FROM jobs
  WHERE updated_at >= ? AND task_id IS NOT NULL)`;

/**
 * @param {Row} row - A row of `COLUMNS`
 * @returns {Placed} What `standings` reads
 */
const placeOf = row => ({
  id: String(row.id),
  projectId: String(row.project_id),
  stage: /** @type {Placed['stage']} */ (row.stage),
  personId: row.person_id === null ? null : String(row.person_id),
  jobId: row.job_id === null ? null : String(row.job_id),
});

/**
 * @param {Row[]} rows - Rows of `COLUMNS`
 * @param {Map<string, Standing>} at - How far each task is now
 * @returns {{ row: Row, now: Standing }[]} Those whose saved state is not that
 */
const behind = (rows, at) =>
  rows
    .map(row => ({
      row,
      now: /** @type {Standing} */ (at.get(String(row.id))),
    }))
    .filter(
      ({ row, now }) =>
        row.state !== now.state ||
        row.state_reason !== now.reason ||
        row.work_id !== now.workId ||
        Boolean(row.startable) !== now.startable
    );

/**
 * Saves how far a task is, unless it changed since it was read.
 *
 * @param {TaskDeps} deps - The store
 * @param {Row} row - The task as read
 * @param {Standing} now - How far it is
 * @returns {Promise<number>} How many rows it wrote
 */
const write = async ({ store, clock }, row, now) => {
  const { changes } = await store.run(
    `UPDATE tasks SET state = ?, state_reason = ?, work_id = ?, startable = ?,
       state_at = ? WHERE id = ? AND revision = ?`,
    [
      now.state,
      now.reason,
      now.workId,
      now.startable ? 1 : 0,
      clock.now(),
      row.id,
      row.revision,
    ]
  );

  return changes;
};

/**
 * Saves how far one task is, in the transaction that changed it.
 *
 * @param {TaskDeps} deps - The transaction
 * @param {string} id - The task
 * @returns {Promise<void>}
 */
export const refresh = async (deps, id) => {
  const rows = await deps.store.all(
    `SELECT ${COLUMNS} FROM tasks WHERE id = ?`,
    [id]
  );
  const at = await standings(deps, rows.map(placeOf));

  for (const { row, now } of behind(rows, at)) {
    await write(deps, row, now);
  }
};

/**
 * Marks a task done whose work landed, unless it changed since it was read.
 *
 * @param {TaskDeps} deps - The store
 * @param {Row} row - The task as read
 * @param {Standing} now - How far it is
 * @returns {Promise<number>} How many rows it wrote
 */
const finish = async ({ store, clock }, row, now) => {
  const at = clock.now();
  const { changes } = await store.run(
    `UPDATE tasks SET stage = 'done', done_by = 'vespiary', state = 'done',
       state_reason = NULL, work_id = ?, startable = 0, state_at = ?,
       revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?`,
    [now.workId, at, at, row.id, row.revision]
  );

  return changes;
};

/**
 * Saves how far some open tasks are, and marks those done whose work landed.
 *
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {Row[]} batch - Rows with the `id` of each
 * @param {{ done: number, saved: number }} written - Counts what it writes, also
 * when it fails halfway
 * @returns {Promise<void>}
 */
const settleBatch = async (deps, batch, written) => {
  const ids = batch.map(row => row.id);
  const rows = await deps.store.all(
    `SELECT ${COLUMNS} FROM tasks WHERE id IN ${sqlList(ids)} AND stage = 'open'`,
    ids
  );
  const at = await standings(deps, rows.map(placeOf));
  /**
   * @param {Row} row - A row of `COLUMNS`
   * @returns {boolean} Whether its work landed
   */
  const hasLanded = row => at.get(String(row.id))?.state === 'done';

  for (const row of rows.filter(hasLanded)) {
    const now = /** @type {Standing} */ (at.get(String(row.id)));
    const marked = await finish(deps, row, now);
    written.done += marked;
  }

  const others = rows.filter(row => !hasLanded(row));

  for (const { row, now } of behind(others, at)) {
    const wrote = await write(deps, row, now);
    written.saved += wrote;
  }
};

/**
 * Brings the saved state of open tasks with jobs up to date, and marks those
 * done whose work landed, while their jobs are still there to say so. Each write
 * stands alone: a transaction over many rows could deadlock with someone who
 * puts them in order. A batch that fails is tried again project by project, so
 * that one project's records do not hold back the others.
 *
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {{ since?: number }} [options] - With `since`, only the tasks with a job
 * that changed since then. A merge queue, an audit record or a deleted job
 * changes no job, so only all of them show those
 * @returns {Promise<number>} How many it marked done
 * @throws The first failure, once all others are done
 */
export const settle = async (deps, { since } = {}) => {
  const found = await deps.store.all(
    `SELECT id, project_id FROM tasks WHERE stage = 'open'
       AND (${since === undefined ? EVERY : CHANGED})
     ORDER BY project_id, id`,
    since === undefined ? [] : [since]
  );
  const written = { done: 0, saved: 0 };
  /** @type {unknown[]} */
  const failures = [];

  for (let from = 0; from < found.length; from += BATCH) {
    const batch = found.slice(from, from + BATCH);

    try {
      await settleBatch(deps, batch, written);
    } catch {
      for (const own of Map.groupBy(batch, row => row.project_id).values()) {
        try {
          await settleBatch(deps, own, written);
        } catch (error) {
          failures.push(error);
        }
      }
    }
  }

  if (written.done + written.saved > 0) {
    await deps.tx.changed('task');
  }

  if (failures.length > 0) {
    throw failures[0];
  }

  return written.done;
};

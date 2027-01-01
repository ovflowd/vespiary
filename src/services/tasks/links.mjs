/**
 * Adding jobs that exist to a task, and taking them out. What a job may do and
 * who asked for it do not change. A job added to a task from an issue then
 * waits for a person to approve its landing.
 */

import { z } from 'zod';

import { conflict, invalid, notFound } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList, textSearch, whereClause } from '#store/sql.mjs';

import { findTask } from './rows.mjs';
import { refresh } from './saved.mjs';
import { runsOf, standsForItself } from './standing.mjs';
import { holdIssueWork } from './words.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { PlannedTask, TaskDeps } from './types.d.ts' */

export const taskJob = z.strictObject({
  job: z.string().trim().min(1).max(64),
});

export const jobCandidates = z.strictObject({
  q: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});

/** The jobs of a page that could be linked. */
const CANDIDATES = 8;

/** How a job comes to serve or repeat another one, as at Start. */
const CONTINUES = "('parent', 'reviewOf', 'fixOf', 'rerunOf', 'retryOf')";

/**
 * A job with its reviews, fixes, reruns and sub-jobs.
 *
 * @param {TaskDeps} deps - The transaction
 * @param {Row} job - The job
 * @param {{ sql: string, params: SqlValue[] }} only - Which of the others
 * belong
 * @returns {Promise<string[]>} Their ids, the job's first
 */
const family = async ({ store }, job, only) => {
  const ids = new Set([String(job.id)]);
  let batch = [...ids];

  while (batch.length > 0) {
    const rows = await store.all(
      `SELECT id, metadata FROM jobs WHERE project_id = ? AND ${only.sql}
         AND (review_root IN ${sqlList(batch)} OR EXISTS (
           SELECT 1 FROM job_relations r WHERE r.job_id = jobs.id
             AND r.relation IN ${CONTINUES} AND r.related_id IN ${sqlList(batch)}))`,
      [job.project_id, ...only.params, ...batch, ...batch]
    );
    batch = rows
      .filter(row => !fromJson(row.metadata, {}).followups)
      .map(row => String(row.id))
      .filter(id => !ids.has(id));

    for (const id of batch) {
      ids.add(id);
    }
  }

  return [...ids];
};

/**
 * @param {TaskDeps} deps - The transaction
 * @param {PlannedTask} task - The task
 * @param {string} id - A job
 * @returns {Promise<Row>} The job, of the task's project, its row held until the
 * transaction ends
 * @throws `E_NOT_FOUND`, and `E_INVALID` for one that serves another job
 */
const jobOfProject = async ({ store }, { projectId }, id) => {
  const job = await store.get(
    `SELECT id, project_id, task_id, task_linked, kind, created_by, review_root,
       EXISTS (SELECT 1 FROM job_relations r
         WHERE r.job_id = jobs.id AND r.relation = 'parent') AS child
     FROM jobs WHERE id = ? AND project_id = ?${forUpdate(store)}`,
    [id, projectId]
  );

  if (!job) {
    throw notFound(`job ${id} not found in the project of this task`);
  }

  if (!standsForItself(job)) {
    throw invalid(
      'This job works for another one, as a review, a fix round or a sub-job does. Choose that one.'
    );
  }

  return job;
};

/**
 * @param {TaskDeps} deps - The transaction
 * @param {PlannedTask} task - Where the job is to go
 * @param {Row} job - The job
 * @returns {Promise<void>}
 * @throws `E_CONFLICT` when it counts for a task already
 */
const assertFree = async (deps, task, job) => {
  const row = await deps.store.get('SELECT id FROM tasks WHERE id = ?', [
    job.task_id,
  ]);

  if (!row) {
    return;
  }

  const owner = await findTask(deps, String(row.id));
  const runs = await runsOf(deps, [owner]);

  if (!runs.get(owner.id)?.some(run => run.id === job.id)) {
    return;
  }

  if (owner.id === task.id) {
    throw conflict('This job is part of the task already');
  }

  throw conflict('This job is part of another task already');
};

/**
 * @param {TaskDeps} deps - The transaction
 * @param {string} id - A task whose jobs changed
 */
const touch = async (deps, id) => {
  await deps.store.run(
    'UPDATE tasks SET revision = revision + 1, updated_at = ? WHERE id = ?',
    [deps.clock.now(), id]
  );
  await refresh(deps, id);
};

/**
 * Adds a job to a task, with what was done for that job so far. It holds the
 * task's row and the job's, not the project's: whoever changes a job takes its
 * row before the project's.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The task
 * @param {z.input<typeof taskJob>} input - The job
 * @returns {Promise<void>}
 */
export const link = async (deps, id, input) => {
  const { job: jobId } = parseInput(taskJob, input, 'link');

  await deps.tx.run(async () => {
    const task = await findTask(deps, id, { lock: true });
    const job = await jobOfProject(deps, task, jobId);
    await assertFree(deps, task, job);
    const ids = await family(deps, job, {
      sql: '(task_id IS NULL OR task_id = ?)',
      params: [id],
    });
    await deps.store.run(
      `UPDATE jobs SET task_id = ?, task_linked = 1 WHERE id IN ${sqlList(ids)}`,
      [id, ...ids]
    );

    if (task.fromIssue) {
      // Also the ones that count for another task.
      const all = await family(deps, job, { sql: '1 = 1', params: [] });
      await holdIssueWork(deps, all);
    }

    await touch(deps, id);
  });
};

/**
 * Takes a linked job out of a task again. The job Start queued stays.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The task
 * @param {string} jobId - The job
 * @returns {Promise<void>}
 */
export const unlink = async (deps, id, jobId) => {
  await deps.tx.run(async () => {
    const task = await findTask(deps, id, { lock: true });
    const job = await jobOfProject(deps, task, jobId);

    if (job.task_id !== id || !job.task_linked) {
      throw conflict('Only a job that was linked to this task can be unlinked');
    }

    const ids = await family(deps, job, {
      sql: '(task_id = ? AND task_linked = 1)',
      params: [id],
    });
    await deps.store.run(
      `UPDATE jobs SET task_id = NULL, task_linked = 0 WHERE id IN ${sqlList(ids)}`,
      ids
    );
    await touch(deps, id);
  });
};

/**
 * The jobs that can be linked to a task, the newest first: of its project,
 * standing for themselves and counting for no task.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The task
 * @param {z.input<typeof jobCandidates>} input - Search text and page
 * @returns {Promise<{ jobs: { id: string, title: string, state: string }[], page: number, more: boolean }>}
 * A page of them
 */
export const candidates = async (deps, id, input) => {
  const { q, page } = parseInput(jobCandidates, input, 'search');
  const { projectId } = await findTask(deps, id);
  const { where, params } = whereClause([
    ['project_id = ?', projectId],
    ["kind = 'agent'"],
    ["created_by <> 'merge-queue'"],
    ['(review_root IS NULL OR review_root = id)'],
    [
      `NOT EXISTS (SELECT 1 FROM job_relations r
         WHERE r.job_id = jobs.id AND r.relation = 'parent')`,
    ],
    // A job from before its task's last start counts for no task.
    [
      `(task_id IS NULL OR (task_linked = 0 AND EXISTS (SELECT 1 FROM tasks t
         WHERE t.id = jobs.task_id AND (t.job_id IS NULL OR jobs.id < t.job_id))))`,
    ],
    textSearch(['title', 'id'], q),
  ]);
  const rows = await deps.store.all(
    `SELECT id, title, state FROM jobs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, CANDIDATES + 1, (page - 1) * CANDIDATES]
  );

  return {
    jobs: rows.slice(0, CANDIDATES).map(row => ({
      id: String(row.id),
      title: String(row.title),
      state: String(row.state),
    })),
    page,
    more: rows.length > CANDIDATES,
  };
};

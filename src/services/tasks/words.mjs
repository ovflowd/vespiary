// Work on a task added from an issue, whose words anybody may have written.
// The mark stays on all work that continues it, so that only a person approves
// its landing. It is `true` where the job reads the issue, as untrusted data,
// and `'held'` where it is held the same but is told nothing of it: a job that
// was added to such a task, one that quotes such work, or one that repairs it.

import { hasErrorCode } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { lineageSources } from '../queue/self-started.mjs';

/** @import { Actor, QueueDeps, ServiceDeps } from '../types.d.ts' */
/**
 * Start of a task added from an issue says so.
 *
 * @typedef {Actor & { issueTask?: boolean }} Starter
 */

const HELD = 'held';

/**
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {unknown[]} ids - Jobs
 * @returns {Promise<true | 'held' | undefined>} The mark among them
 */
const markOf = async ({ store }, ids) => {
  if (ids.length === 0) {
    return;
  }

  const rows = await store.all(
    `SELECT metadata FROM jobs WHERE id IN ${sqlList(ids)}`,
    /** @type {string[]} */ (ids)
  );
  const marks = new Set(rows.map(row => fromJson(row.metadata, {}).issueTask));

  if (marks.has(true)) {
    return true;
  }

  return marks.has(HELD) ? HELD : undefined;
};

/** Only Vespiary sets the mark: what a caller sends is dropped.
 * @param {QueueDeps} deps - Transaction
 * @param {Parameters<typeof lineageSources>[0]} data - New job
 * @param {Starter} actor - Who queues it */
export const keepIssueWork = async (deps, data, actor) => {
  const { metadata } = data;
  delete metadata.issueTask;

  const inherited = await markOf(deps, lineageSources(data, actor.by));
  const mark = actor.issueTask || inherited;

  if (mark) {
    metadata.issueTask = mark;
  }
};

/** Hold jobs that were not told the issue.
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string[]} ids - The jobs */
export const holdIssueWork = async ({ store }, ids) => {
  const rows = await store.all(
    `SELECT id, metadata FROM jobs WHERE id IN ${sqlList(ids)}${forUpdate(store)}`,
    ids
  );

  for (const row of rows) {
    const metadata = fromJson(row.metadata, {});

    if (!metadata.issueTask) {
      await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        toJson({ ...metadata, issueTask: HELD }),
        row.id,
      ]);
    }
  }
};

/** A clean-up is told what reviewers and agents wrote about other work.
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string} job - The clean-up
 * @param {{ id: string, workId: string, reviewId: string }[]} items - What it
 * quotes */
export const keepQuotedIssueWork = async (deps, job, items) => {
  const ids = items.map(item => item.id);
  const rows = await deps.store.all(
    `SELECT filed_by FROM review_followups WHERE filed_by IS NOT NULL AND id IN ${sqlList(ids)}`,
    ids
  );
  const sources = [
    ...items.flatMap(item => [item.workId, item.reviewId]),
    ...rows.flatMap(row => String(row.filed_by).split(',')),
  ].filter(Boolean);
  const mark = await markOf(deps, [...new Set(sources)]);

  if (mark) {
    await holdIssueWork(deps, [job]);
  }
};

/** A red step on a commit that issue work landed is repaired as such work, and
 * so is what follows in the same repair.
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string} job - Job of a CI repair
 * @param {{ project: string, repair: string, sha: string }} red - Its repair and
 * the commit that is red */
export const keepRepairedIssueWork = async (
  deps,
  job,
  { project, repair, sha }
) => {
  const landed = await deps.store.all(
    `SELECT target, data FROM audit
     WHERE action IN ('merge.landed','merge.landed-equivalent')
       AND (data ->> 'new') = ?`,
    [sha]
  );
  const before = await deps.store.all(
    `SELECT id FROM jobs WHERE project_id = ? AND (metadata ->> 'ciRepair') = ?`,
    [project, repair]
  );
  const sources = [
    ...landed.flatMap(row => [
      row.target,
      ...(fromJson(row.data, {}).batch ?? []),
    ]),
    ...before.map(row => row.id),
  ];
  const mark = await markOf(deps, sources);

  if (mark) {
    await holdIssueWork(deps, [job]);
  }
};

/**
 * @param {{ get: (id: string) => Promise<{ metadata: Record<string, unknown> }> }} jobs
 * - Jobs
 * @param {string} id - A job
 * @returns {Promise<boolean>} Whether it is there and carries the mark now
 */
export const isIssueWork = async (jobs, id) => {
  try {
    const { metadata } = await jobs.get(id);

    return Boolean(metadata.issueTask);
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }

    return false;
  }
};

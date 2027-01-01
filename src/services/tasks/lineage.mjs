import { sqlList } from '#store/sql.mjs';

/** @import { QueueDeps } from '../types.d.ts' */

/**
 * A rerun, a fix, a review and a sub-job belong to the task of the job they
 * come from, within its project. A follow-up is work of its own, and so is the
 * job that cleans up after reviews, which continues the branch it is about.
 *
 * @param {Pick<QueueDeps, 'store'>} deps - The transaction
 * @param {{ id: string, project: string }} job - The job just queued
 * @param {{ parentId?: string | null, parent?: string, followUpOf?: string, metadata: Record<string, unknown> }} data
 * - What it was queued with
 * @returns {Promise<void>}
 */
export const keepTask = async ({ store }, { id, project }, data) => {
  const { parentId, parent, followUpOf, metadata } = data;
  const sources = [parentId, parent, metadata.rerunOf, metadata.fixOf].filter(
    source => typeof source === 'string'
  );

  if (followUpOf || metadata.followups || sources.length === 0) {
    return;
  }

  const source = await store.get(
    `SELECT task_id, task_linked FROM jobs
     WHERE id IN ${sqlList(sources)} AND project_id = ? AND task_id IS NOT NULL LIMIT 1`,
    [...sources, project]
  );

  if (source) {
    await store.run(
      'UPDATE jobs SET task_id = ?, task_linked = ? WHERE id = ?',
      [source.task_id, source.task_linked, id]
    );
  }
};

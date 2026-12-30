import { conflict } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { published } from './ci.mjs';
import { toJob } from './job-model.mjs';
import { lockJob, reload } from './queue/rows.mjs';

/** @import { Job, JobsDeps, ServiceDeps } from './types.d.ts' */

/**
 * Records a manual push without losing unrelated annotations or updating a
 * different attempt.
 *
 * @param {JobsDeps} deps - Store and clock
 * @param {Job} job - The attempt pushed
 * @param {string | null} error - Remote rejection, or null on success
 * @param {{branch:string|null,landedTip?:string,leftBehindTip?:string}} [sent] - Published branch
 * after recovery, and evidence about the branch it left
 * @returns {Promise<Job>} Updated job
 */
export const recordPush = async (deps, job, error, sent = job) => {
  const { branch, landedTip, leftBehindTip } = sent;
  return deps.tx.run(async () => {
    const row = await lockJob(deps, job.id);
    const current = toJob(row);
    if (
      current.state !== job.state ||
      current.attempts !== job.attempts ||
      current.branch !== job.branch ||
      current.metadata.commit !== job.metadata.commit ||
      current.metadata.pushed
    ) {
      throw conflict('job changed while pushing');
    }
    const metadata = {
      ...current.metadata,
      pushed: error === null,
      gitError: error,
      pushSkipped: null,
      ...(error === null &&
        branch && { mergeBranch: branch, landedTip, leftBehindTip }),
    };
    await deps.store.run(
      'UPDATE jobs SET metadata = ?, branch = ?, updated_at = ? WHERE id = ?',
      [toJson(metadata), branch, deps.clock.now(), job.id]
    );
    await published(deps, job.projectId, metadata);
    return reload(deps, job.id);
  });
};

/**
 * Update the host snapshot without overwriting a subsequent delivery.
 * @param {JobsDeps} deps - Services
 * @param {string} id - Job
 * @param {number} number - PR
 * @param {{state:'merged'|'closed',head?:string|null}} snapshot - Host state and head
 * @returns {Promise<boolean>} Whether the stored state changed.
 */
export const recordPullState = async (deps, id, number, { state, head }) =>
  deps.tx.run(async () => {
    const row = await lockJob(deps, id);
    const { metadata, projectId } = toJob(row);
    const prior = metadata.pullRequest;
    if (prior?.number !== number) {
      return false;
    }
    const mergedHead =
      state === 'merged' ? (prior.mergedHead ?? head) : undefined;
    if (
      prior.state === state &&
      prior.mergedHead === (mergedHead ?? undefined)
    ) {
      return false;
    }
    const pullRequest = { number, state, ...(mergedHead && { mergedHead }) };
    await deps.store.run(
      'UPDATE jobs SET metadata = ?, updated_at = ? WHERE id = ?',
      [toJson({ ...metadata, pullRequest }), deps.clock.now(), id]
    );
    await deps.tx.append(
      'job.updated',
      { kind: 'job', id },
      { jobIds: [id], projectIds: [projectId] }
    );
    return prior.state !== state;
  });

/**
 * Whether a branch has or had a pull request that Vespiary knows. Delivery keeps
 * a record of its own, so an open one counts after its job was deleted.
 * @param {ServiceDeps} deps - The store
 * @param {string} projectId - Project
 * @param {string[]} branches - Branch names
 * @returns {Promise<boolean>} True if one of them has
 */
export const hasPull = async ({ store }, projectId, branches) => {
  if (!branches.length) {
    return false;
  }
  const jobs = await store.all(
    `SELECT metadata FROM jobs WHERE project_id = ? AND branch IN ${sqlList(branches)}`,
    [projectId, ...branches]
  );
  if (jobs.some(row => fromJson(row.metadata, {}).pullRequest)) {
    return true;
  }
  const records = await store.all(
    "SELECT value FROM kv WHERE namespace = 'git-pulls'"
  );
  return records
    .map(row => fromJson(row.value, {}))
    .some(
      ({ project, branch }) =>
        project === projectId && branches.includes(branch)
    );
};

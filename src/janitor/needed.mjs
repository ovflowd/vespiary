/**
 * Worktrees that the janitor leaves whole: somebody is asked about their job,
 * or the merge queue holds it. Only a node with the store knows: a satellite's
 * own has neither.
 */

import { ID_PREFIX } from '#core/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { group } from '#git/queue/summary.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { JanitorPass } from './types.d.ts' */

/** @type {WeakMap<JanitorPass, Promise<Map<string, string>>>} */
const passes = new WeakMap();

/**
 * @param {unknown} value - A part of a merge queue entry
 * @returns {string[]} The job ids in it, whatever the field
 */
const jobIdsIn = value => {
  if (typeof value === 'string') {
    return value.startsWith(`${ID_PREFIX.job}_`) ? [value] : [];
  }
  return value && typeof value === 'object'
    ? Object.values(value).flatMap(jobIdsIn)
    : [];
};

/**
 * @param {Services} services - The services
 * @returns {Promise<string[]>} Jobs of every merge queue entry still open
 */
const queuedJobs = async ({ kv }) => {
  const keys = await kv.keys(QUEUE_NAMESPACE);
  /** @type {string[]} */
  const ids = [];
  for (const key of keys) {
    const stored = await kv.get(QUEUE_NAMESPACE, key);
    const entries = Array.isArray(stored?.entries) ? stored.entries : [];
    const open = entries.filter(
      (/** @type {any} */ entry) => group(entry) !== 'Retired'
    );
    ids.push(...open.flatMap(jobIdsIn));
  }
  return ids;
};

/**
 * @param {Services} services - The services
 * @returns {Promise<Map<string, string>>} Why, by job id
 */
const heldJobs = async services => {
  const asked = await services.approvals.pending();
  const queued = await queuedJobs(services);

  return new Map([
    ...queued.map(
      id => /** @type {const} */ ([id, 'the merge queue holds its job'])
    ),
    ...asked.map(
      approval =>
        /** @type {const} */ ([
          String(approval.jobId),
          'an approval about its job is open',
        ])
    ),
  ]);
};

/**
 * Why a job's worktree stays whole, beyond a job that runs or is queued.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} id - The job's id
 * @returns {Promise<string | null>} The reason, or null
 */
export const neededBy = async (pass, id) => {
  const held = passes.get(pass) ?? heldJobs(pass.services);
  passes.set(pass, held);
  const reasons = await held;
  const reason = reasons.get(id);
  if (reason) {
    return reason;
  }

  try {
    const job = await pass.services.jobs.get(id);

    return job.waits?.length ? 'its job waits for an answer' : null;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

import { conflict } from '#core/errors.mjs';

import { ACTIVE_STATES_SQL } from '../constants.mjs';

/** @import { QueueDeps } from '../types.d.ts' */

/**
 * What a held job waits for that its node cannot see from its processes: the
 * sub-jobs it started that are not done, and the approvals it asked a person
 * for: those filed for the job, and those its agent asked for with the job's
 * own token, which name no job. The node asks before it takes a quiet job for
 * a hung one.
 *
 * @param {QueueDeps} deps - The store and clock
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @returns {Promise<{ subJobs: number, approvals: number }>} How many of each
 * are open
 */
export const waits = async ({ store, clock }, id, token) => {
  // CROSS JOIN makes SQLite begin with the links: it would otherwise go
  // through each queued job.
  const row = await store.get(
    `SELECT
       (SELECT COUNT(*) FROM job_relations r CROSS JOIN jobs child
         WHERE child.id = r.job_id AND r.related_id = job.id AND r.relation = 'parent'
           AND child.state IN ('queued', 'leased', 'running')) AS sub_jobs,
       (SELECT COUNT(*) FROM approvals a
         WHERE a.state = 'pending' AND a.expires_at > ?
           AND (a.job_id = job.id OR (a.job_id IS NULL AND a.requester_id IN
             (SELECT t.id FROM api_tokens t WHERE t.scope = 'job:' || job.id)))) AS approvals
     FROM jobs job WHERE job.id = ? AND job.lease_token = ? AND job.state IN ${ACTIVE_STATES_SQL}`,
    [clock.now(), id, token]
  );
  if (!row) {
    throw conflict(`job ${id} lease lost`);
  }

  return { subJobs: Number(row.sub_jobs), approvals: Number(row.approvals) };
};

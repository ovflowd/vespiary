import { forUpdate } from '#store/sql.mjs';

import { cancel } from './approvals.mjs';
import { reply } from './request-thread.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/** Send a content-free alert when a human must unblock a job.
 * @param {ServiceDeps} deps - Transaction
 * @param {string} id - Request
 */
export const alertBlocker = async ({ tx }, id) => {
  await tx.append(
    'alert',
    { kind: 'request', id },
    {
      kind: 'request.blocker',
      level: 'warn',
      broadcast: true,
      requestId: id,
      text: 'A job is blocked and waits for an answer.',
    }
  );
};

/**
 * Close requests for jobs whose worker has gone, including legacy rows.
 * @param {ServiceDeps} deps - Store
 * @param {string} [jobId] - Job currently transitioning
 * @returns {Promise<number>} How many requests it closed
 */
export const closeObsolete = (deps, jobId) =>
  deps.tx.run(async () => {
    const { store } = deps;
    const rows = await store.all(
      `SELECT id,job_id,approval_ref FROM requests
    WHERE status = 'open' AND job_id IS NOT NULL
    ${jobId ? 'AND job_id = ?' : ''}
    AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id = requests.job_id
      AND state IN ('queued','leased','running')) ORDER BY id`,
      jobId ? [jobId] : []
    );
    let closed = 0;
    for (const row of rows) {
      if (row.approval_ref) {
        await store.get(
          `SELECT id FROM approvals WHERE ref = ?${forUpdate(store)}`,
          [row.approval_ref]
        );
      }
      const open = await store.get(
        `SELECT approval_ref FROM requests WHERE id = ? AND status = 'open'${forUpdate(store)}`,
        [row.id]
      );
      if (!open || open.approval_ref !== row.approval_ref) {
        continue;
      }
      await reply(
        deps,
        row.id,
        `Obsolete. Job ${row.job_id} is no longer active.`,
        { by: 'Vespiary', close: true, resolution: 'obsolete' }
      );
      if (row.approval_ref) {
        await cancel(deps, row.approval_ref, { by: 'Vespiary' });
      }
      closed++;
    }
    return closed;
  });

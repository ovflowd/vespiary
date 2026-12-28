import { fromJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

/** @import { QueueDeps } from '../types.d.ts' */

/** Cancel only waiting reviews pinned to the displaced work. Hold the row
 * lock through cancellation so a lease cannot race the state check.
 * @param {Pick<QueueDeps,'store'|'cancelJob'>} deps - Transaction
 * @param {string} project - Repository
 * @param {string} work - Superseded job
 * @param {string} head - Its reviewed commit */
export async function cancelReviews(deps, project, work, head) {
  const rows = await deps.store.all(
    `SELECT id,metadata FROM jobs WHERE project_id=? AND parent_id=? AND kind='review'
      AND mode='ro' AND state='queued' ORDER BY id${forUpdate(deps.store)}`,
    [project, work]
  );
  for (const row of rows) {
    if (fromJson(row.metadata, {}).reviewCommit === head) {
      await deps.cancelJob(row.id, {
        by: 'review-autopilot',
        reason: 'Reviewed head superseded',
      });
    }
  }
}

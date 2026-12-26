import { conflict } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { toJob } from '../job-model.mjs';
import { canDismiss } from './metrics.mjs';
import { manualCutoff, transition, withdrawOwnerRequest } from './state.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Deps} from './autopilot.mjs' */

/** A fix resumed later would commit with no loop left to review it.
 * @param {Deps} deps - Transaction
 * @param {string} root - Dismissed series */
async function retireWaiting(deps, root) {
  const children = await deps.store.all(
    `SELECT id FROM jobs WHERE review_root=? AND state IN ('queued','parked')${forUpdate(deps.store)}`,
    [root]
  );
  for (const { id } of children) {
    await deps.queue.cancel(String(id), {
      by: 'review-autopilot',
      reason: 'The review loop was dismissed',
    });
  }
}

/**
 * End a waiting loop without approving its work.
 * @param {Deps} deps - Transaction
 * @param {Row} row - Locked root
 * @param {string} id - Selected job
 * @returns {Promise<{ id: string, status: string }>} The stopped loop
 */
export async function dismissWaiting(deps, row, id) {
  const { review } = await deps.settings.get('swarm');
  if (row.id !== id || !canDismiss(row.review_status, review.paused)) {
    throw conflict('This review loop has changed. Refresh and try again.');
  }
  const data = fromJson(row.review_data, { workId: id, history: [] });
  await withdrawOwnerRequest(deps, data);
  data.dismissed = true;
  data.reason =
    'Dismissed without approval. Review findings remain in the job history.';
  await retireWaiting(deps, id);
  // A review queued by hand since the loop ended still counts.
  const cutoff = await manualCutoff(deps, id);
  await transition(deps, toJob(row), 'stopped', { data, cutoff });
  return { id, status: 'stopped' };
}

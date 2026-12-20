import { createAuditService } from '../audit.mjs';
import { forUpdate, sqlList, toJson } from '../utils.mjs';

/** @import {ServiceDeps,Job,SqlCondition} from '../types.d.ts' */

export const waiting = [
  'tie-break',
  'needs owner',
  'pending',
  'reviewing',
  'fixing',
  'needs owner decision',
];
const resumable = ['paused', 'fix failed', 'review cancelled'];
export const activeSeries = [...waiting, ...resumable];
export const manualReviewStatuses = ['stopped', 'blocked', 'superseded'];

/** Recover the cutoff for a loop ended by a daemon that did not write it.
 * @param {ServiceDeps} deps - Services
 * @param {string} id - Series root */
export function manualCutoff({ store, tx }, id) {
  return tx.run(async () => {
    const root = await store.get(
      `SELECT review_status,review_cutoff_at,updated_at FROM jobs WHERE id=?${forUpdate(store)}`,
      [id]
    );
    if (!root || !manualReviewStatuses.includes(root.review_status)) {
      return null;
    }
    if (root.review_cutoff_at !== null) {
      return Number(root.review_cutoff_at);
    }

    const status =
      store.driver === 'postgres'
        ? "data->>'status'"
        : "json_extract(data, '$.status')";
    const recorded = await store.get(
      `SELECT COALESCE(
        (SELECT MAX(at) FROM audit WHERE target=? AND action='review.transition' AND ${status}=?),
        (SELECT MAX(at) FROM events WHERE subject_kind='job' AND subject_id=? AND type='job.review' AND ${status}=?)
      ) AS cutoff`,
      [id, root.review_status, id, root.review_status]
    );
    const cutoff = recorded?.cutoff ?? null;
    if (cutoff === null) {
      return Number(root.updated_at);
    }
    await store.run('UPDATE jobs SET review_cutoff_at=? WHERE id=?', [
      cutoff,
      id,
    ]);
    return Number(cutoff);
  });
}

/** Persist a series transition in the same transaction as the queue change.
 * @param {ServiceDeps} deps - Services
 * @param {Job} root - Locked work
 * @param {string} status - New state
 * @param {{data?:Partial<import('./autopilot.mjs').Series>,message?:string}} [options] - Round data and notification */
export async function transition(deps, root, status, { data, message } = {}) {
  const now = deps.clock.now();
  await deps.store.run(
    'UPDATE jobs SET review_status=?, review_data=COALESCE(?,review_data), review_cutoff_at=?, updated_at=? WHERE id=?',
    [
      status,
      data ? toJson(data) : null,
      manualReviewStatuses.includes(status) ? now : null,
      now,
      root.id,
    ]
  );
  const subject = { kind: 'job', id: root.id };
  const fields = {
    jobId: root.id,
    projectId: root.projectId,
    status,
    round: data?.round,
    workId: data?.workId,
    reviewId: data?.reviewId,
    approvalId: data?.approvalId,
  };
  await createAuditService(deps).record({
    actor: 'review-autopilot',
    via: 'daemon',
    action: 'review.transition',
    target: root.id,
    data: fields,
  });
  await deps.tx.append('job.review', subject, fields);
  if (message) {
    await deps.tx.append('alert', subject, {
      ...fields,
      kind: 'review.autopilot',
      level: status === 'approved' ? 'info' : 'warn',
      text: `${root.id}: ${message}`,
    });
  }
}

// A manual review can finish before the daemon attaches it to the series.
/** @type {SqlCondition} */
export const outsideReview = [
  `NOT EXISTS (
    SELECT 1 FROM jobs root WHERE root.review_status IN ${sqlList(activeSeries)}
    AND (root.id=jobs.id OR root.id=jobs.review_root OR
      (jobs.kind='review' AND root.id IN (
        jobs.parent_id, (SELECT review_root FROM jobs parent WHERE parent.id=jobs.parent_id)
      )))
  )`,
  ...activeSeries,
];

/** @param {import('./autopilot.mjs').Context} ctx - Locked series
 * @param {string} status - New state
 * @param {string} [message] - Owner notification */
export function save({ deps, root, data, policy }, status, message) {
  data.limit = data.roundLimit ?? policy.maxRounds;
  data.round =
    data.history.filter(r => r.reviewedSha).length +
    Number(
      ['reviewing', 'tie-break'].includes(status) || Boolean(data.failures)
    );
  return transition(deps, root, status, { data, message });
}

import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { indexedBy } from './check-runs.mjs';

/** @import {Current, StoredAlert} from './alert-lifecycle.mjs' */
/** @import {ServiceDeps} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

/** @param {StoredAlert} alert - Alert in the event log
 * @returns {'publication' | 'review' | undefined} What failed. Older events
 * may have only the alert text. */
function stuckCause({ kind, data }) {
  if (
    kind !== 'job' ||
    data.kind !== 'review.autopilot' ||
    data.status !== 'stuck'
  ) {
    return;
  }
  const reason = String(data.reason ?? data.text ?? '');
  if (/^Could not publish /i.test(reason)) {
    return 'publication';
  }
  if (
    /^(?:Review (?:infrastructure failed|report refused|declined|format correction changed)|Invalid review output)\b/i.test(
      reason
    )
  ) {
    return 'review';
  }
}

/** @param {StoredAlert} alert - Alert in the event log
 * @returns {string[]} Work item to load alongside the series root */
export const reviewAlertWork = alert =>
  stuckCause(alert) && typeof alert.data.workId === 'string'
    ? [alert.data.workId]
    : [];

/** @param {ServiceDeps['store']} store - Current data
 * @param {StoredAlert[]} alerts - Open alerts about these jobs
 * @returns {Promise<Map<string, Row[]>>} Completed manual reviews by work item */
export async function readRecoveryReviews(store, alerts) {
  const failures = alerts.filter(alert => stuckCause(alert) === 'review');
  if (!failures.length) {
    return new Map();
  }
  const ids = [...new Set(failures.map(({ ref, data }) => data.workId ?? ref))];
  const rows = await store.all(
    `SELECT parent_id, project_id, metadata, created_at
     FROM jobs${indexedBy(store, 'jobs_parent')}
     WHERE parent_id IN ${sqlList(ids)} AND kind='review' AND mode='ro'
       AND state='succeeded' AND review_root IS NULL AND created_at >= ?`,
    [...ids, Math.min(...failures.map(({ at }) => at))]
  );
  return Map.groupBy(rows, row => String(row.parent_id));
}

/**
 * Says why a review loop alert no longer applies.
 *
 * @param {Row} job - Root of a review loop
 * @param {StoredAlert} alert - Alert about the loop
 * @param {Current} current - Current jobs and completed manual reviews
 * @returns {string | null} The resolution, or null while it applies
 */
export const loopOutcome = (job, alert, current) => {
  const { data } = alert;
  // Releases up to 0.3.0-rc.5 raised one for this.
  if (data.status === 'review cancelled') {
    return 'Cancelled on purpose';
  }
  const series = fromJson(job.review_data, {});
  const status =
    job.review_status === 'paused' ? series.pausedFrom : job.review_status;
  const moved =
    status !== data.status ||
    (status === 'approved' && series.approvedSha !== data.sha) ||
    (status === 'needs owner' && series.approvalId !== data.approvalId);
  if (moved) {
    return 'Review moved on';
  }
  return stuckOutcome(job, alert, series, current);
};

/** @param {Row} root - Review loop root
 * @param {StoredAlert} alert - Alert about the loop
 * @param {Record<string, any>} series - Current review data
 * @param {Current} current - Current jobs and completed manual reviews
 * @returns {string | null} The resolution, or null while it applies */
function stuckOutcome(root, alert, series, { subjects, reviews }) {
  const cause = stuckCause(alert);
  if (!cause) {
    return null;
  }
  const { data, at } = alert;
  const id = data.workId ?? root.id;
  if (
    (data.workId && series.workId !== id) ||
    (data.reason && series.reason !== data.reason)
  ) {
    return 'Review moved on';
  }
  const work = subjects.get('job')?.get(id);
  const { commit, pushed } = fromJson(work?.metadata, {});
  if (cause === 'publication') {
    return pushed === true ? 'Branch saved' : null;
  }
  if (
    typeof commit === 'string' &&
    reviews.get(id)?.some(review => {
      const { reviewCommit, reviewedSha, verdict } = fromJson(
        review.metadata,
        {}
      );
      return (
        review.project_id === root.project_id &&
        Number(review.created_at) >= at &&
        reviewCommit === commit &&
        reviewedSha === commit &&
        ['APPROVED', 'CHANGES REQUESTED'].includes(verdict)
      );
    })
  ) {
    return 'Reviewed successfully';
  }
  return null;
}

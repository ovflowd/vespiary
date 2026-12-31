import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

/** @import {Current, StoredAlert} from './alert-lifecycle.mjs' */
/** @import {ServiceDeps} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

/** @param {StoredAlert} alert - Alert in the event log
 * @returns {'publication' | 'review' | 'lockfile' | undefined} What failed. Older events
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
  if (
    /^Review setup failed after two retries\. The lockfile fix also failed\./i.test(
      reason
    )
  ) {
    return 'lockfile';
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
 * @param {Map<string, Row>} [jobs] - Series roots
 * @returns {Promise<Map<string, Row[]>>} Completed manual reviews by work item */
export async function readRecoveryReviews(store, alerts, jobs) {
  const failures = alerts.filter(alert =>
    ['review', 'lockfile'].includes(stuckCause(alert) ?? '')
  );
  if (!failures.length) {
    return new Map();
  }
  const ids = [
    ...new Set(
      failures.map(alert => {
        const series = fromJson(jobs?.get(alert.ref ?? '')?.review_data, {});
        return (
          lockfileAttempt(alert, series)?.workId ??
          alert.data.workId ??
          alert.ref
        );
      })
    ),
  ];
  const rows = await store.all(
    `SELECT parent_id, project_id, metadata, created_at FROM jobs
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

/** Older lockfile alerts named the writer. Use the reviewed work and exact
 * head from the final reviewer attempt in either format.
 * @param {StoredAlert} alert - Alert in the event log
 * @param {Record<string, any>} series - Current review data
 * @returns {{workId:string,head:string}|undefined} The reviewed checkout */
function lockfileAttempt(alert, series) {
  if (stuckCause(alert) !== 'lockfile') {
    return;
  }
  const last = series.history?.at(-1);
  if (
    last &&
    last.workId === series.lockfileFix &&
    typeof last.head === 'string'
  ) {
    return last;
  }
}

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
  const attempt = lockfileAttempt(alert, series);
  return reviewedOutcome(
    root,
    at,
    attempt?.head ?? commit,
    reviews.get(attempt?.workId ?? id)
  );
}

/** @param {Row} root - Review loop
 * @param {number} at - Failure time
 * @param {unknown} head - Pinned checkout
 * @param {Row[]|undefined} candidates - Manual reviews
 * @returns {string|null} Whether the pinned work was reviewed */
function reviewedOutcome(root, at, head, candidates) {
  if (
    typeof head === 'string' &&
    candidates?.some(review => {
      const { reviewCommit, reviewedSha, verdict } = fromJson(
        review.metadata,
        {}
      );
      return (
        review.project_id === root.project_id &&
        Number(review.created_at) >= at &&
        reviewCommit === head &&
        reviewedSha === head &&
        ['APPROVED', 'CHANGES REQUESTED'].includes(verdict)
      );
    })
  ) {
    return 'Reviewed successfully';
  }
  return null;
}

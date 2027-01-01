import { conflict, notFound } from '#core/errors.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { countPending, toApproval } from './approval-read.mjs';
import { DECISION_KIND } from './constants.mjs';
import { isChecksProposal, STALE_DECISION_MS } from './decision-input.mjs';

/** @import { ApprovalsDeps, Approval, ServiceDeps } from './types.d.ts' */
/** @import { DecisionDetail } from './decision-types.d.ts' */

/** @param {Approval} approval - A reserved decision approval
 * @returns {DecisionDetail} The stored detail, typed as a decision's. */
export const decisionDetail = approval =>
  /** @type {DecisionDetail} */ (/** @type {unknown} */ (approval.detail));

/** Resolve a job to its durable review series.
 * @param {Pick<ServiceDeps, 'store'>} deps - Job store
 * @param {string} id - Job within the work item
 * @returns {Promise<string>} Id of the review series, or of the job when it has
 * none.
 */
export const workRoot = async ({ store }, id) => {
  const row = await store.get(
    'SELECT COALESCE(review_series_id, id) AS series FROM jobs WHERE id = ?',
    [id]
  );
  if (!row) {
    throw notFound(`work item ${id} not found`);
  }
  return String(row.series);
};

/**
 * A deleted intermediate may have belonged to any earlier series in the
 * project. The owner can stop its surviving series separately.
 * @param {Pick<ServiceDeps, 'store'>} deps - Job and grant store
 * @param {string} root - Series the owner is trying to stop
 */
export const assertReviewStopScope = async ({ store }, root) => {
  const detached = await store.get(
    `SELECT j.id FROM legacy_review_series target
      JOIN legacy_review_series gap ON gap.project_id = target.project_id
        AND gap.missing_id > COALESCE(target.missing_id, target.series_id)
      JOIN jobs j ON j.id = gap.series_id OR j.review_series_id = gap.series_id
      LEFT JOIN review_extensions g ON g.job_id = gap.series_id
      WHERE target.series_id = ? AND g.cancelled_at IS NULL
      ORDER BY gap.missing_id DESC, j.id LIMIT 1`,
    [root]
  );
  if (detached) {
    throw conflict(
      `Review series ancestry could not be recovered for job ${detached.id}. Stop its series separately, then retry this decision.`
    );
  }
};

/**
 * Serialize review claims and starts with decisions, including series with no grant row yet.
 * @param {Pick<ServiceDeps, 'store'>} deps - Open transaction
 * @param {string} root - Durable series
 */
export const lockReviewSeries = async ({ store }, root) => {
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.review:' || ?))",
      [root]
    );
  }
};

/**
 * Skip a competing series during a queue scan so lock order follows no rank.
 * @param {Pick<ServiceDeps, 'store'>} deps - Open transaction
 * @param {string} root - Durable series
 * @returns {Promise<boolean>} False when another transaction holds the series.
 */
const tryReviewSeries = async ({ store }, root) => {
  if (store.driver !== 'postgres') {
    return true;
  }
  const result = await store.get(
    "SELECT pg_try_advisory_xact_lock(hashtext('vespiary.review:' || ?)) AS locked",
    [root]
  );
  return Boolean(result?.locked);
};

/** @param {string} series - SQL of a series id
 * @returns {string} SQL of when its owner stopped it, over its `own` grant */
const stoppedAt = series => `COALESCE(own.cancelled_at,
  (SELECT MAX(g.cancelled_at) FROM legacy_review_series gap
    JOIN legacy_review_series earlier ON earlier.project_id = gap.project_id
      AND COALESCE(earlier.missing_id, earlier.series_id) < gap.missing_id
    JOIN review_extensions g ON g.job_id = earlier.series_id
    WHERE gap.series_id = ${series}))`;

/** @param {Pick<ServiceDeps, 'store'>} deps - Store and per-series decisions
 * @param {string[]} ids - Other jobs that are shown
 * @returns {Promise<Set<string>>} Those of them and of the queued jobs that are
 * reviews of a series the owner stopped, asked at once */
export const stoppedReviews = async ({ store }, ids) => {
  const shown = ids.length ? ` OR j.id IN ${sqlList(ids)}` : '';
  const rows = await store.all(
    `SELECT j.id FROM jobs j
      LEFT JOIN review_extensions own
        ON own.job_id = COALESCE(j.review_series_id, j.id)
      WHERE j.kind = 'review' AND (j.state = 'queued'${shown})
        AND ${stoppedAt('COALESCE(j.review_series_id, j.id)')} IS NOT NULL`,
    ids
  );
  return new Set(rows.map(row => String(row.id)));
};

/** @param {Pick<ServiceDeps, 'store'>} deps - Store and per-series decisions
 * @param {string} id - Job within the work item
 * @param {boolean|'try'} [lock] - Serialize with decisions within an open transaction
 * @returns {Promise<{ root: string, extra: number, cancelled: boolean }>} Extra
 * rounds the owner granted and whether the series was stopped. */
export const reviewGrants = async (deps, id, lock = false) => {
  const root = await workRoot(deps, id);
  if (lock === 'try') {
    const acquired = await tryReviewSeries(deps, root);
    if (!acquired) {
      return { root, extra: 0, cancelled: true };
    }
  } else if (lock) {
    await lockReviewSeries(deps, root);
  }
  const grants = await deps.store.get(
    `SELECT own.rounds, ${stoppedAt('roots.id')} AS cancelled_at
      FROM (SELECT CAST(? AS TEXT) AS id) roots
      LEFT JOIN review_extensions own ON own.job_id = roots.id`,
    [root]
  );
  return {
    root,
    extra: Number(grants?.rounds ?? 0),
    cancelled:
      grants?.cancelled_at !== null && grants?.cancelled_at !== undefined,
  };
};

/** @param {ApprovalsDeps} deps - Global settings and per-item grants
 * @param {string} id - Job within the work item
 * @returns {Promise<{ maxRounds: number, root: string, extra: number,
 * cancelled: boolean }>} The grants with the total round limit. */
export const reviewAllowance = async (deps, id) => {
  const grants = await reviewGrants(deps, id);
  const defaults = await deps.settings.get('swarm');
  return { ...grants, maxRounds: defaults.review.maxRounds + grants.extra };
};

/** @param {ServiceDeps} deps - Approval store
 * @param {{ projectIds?:readonly string[]|null }} [scope] - Visible projects
 * @returns {Promise<number>} How many pending decisions have gone stale. */
export const staleDecisions = (deps, scope = {}) =>
  countPending(deps, { ...scope, staleDecisions: true });

/** @param {ApprovalsDeps} deps - Approval store, clock and live settings */
export const remindDecisions = async deps => {
  const { notifications } = await deps.settings.get('messaging');
  if (!notifications?.reminderMinutes) {
    return;
  }

  const now = deps.clock.now();
  await deps.tx.run(async () => {
    const rows = await deps.store.all(
      `SELECT * FROM approvals WHERE kind = ? AND state = 'pending'
      AND created_at <= ? AND expires_at > ? AND (reminded_at IS NULL OR reminded_at <= ?)${forUpdate(deps.store)}`,
      [DECISION_KIND, now - STALE_DECISION_MS, now, now - 4 * STALE_DECISION_MS]
    );
    for (const row of rows) {
      const approval = toApproval(row);
      if (isChecksProposal(approval)) {
        continue;
      }
      await deps.store.run(
        'UPDATE approvals SET reminded_at = ? WHERE id = ?',
        [now, approval.id]
      );
      await deps.tx.append(
        'approval.requested',
        { kind: 'approval', id: approval.id },
        {
          ref: approval.ref,
          approvalId: approval.id,
          jobId: approval.jobId,
          kind: approval.kind,
          reminder: true,
        }
      );
    }
  });
};

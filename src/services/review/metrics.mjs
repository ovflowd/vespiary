import { trend } from '#src/review/convergence.mjs';
import { fromJson } from '#store/columns.mjs';
import { inProjects, sqlList, whereClause } from '#store/sql.mjs';

import { refusedReview, waiting } from './state.mjs';

/** @import {Deps,Series} from './autopilot.mjs' */
/** @import {ServiceDeps} from '../types.d.ts' */

export const needsAction = [
  'stuck',
  'fix failed',
  'needs owner',
  'needs owner decision',
];

/** Whether the loop can be dismissed without interrupting an active round.
 * @param {string|null} status - Stored review status
 * @param {boolean} paused - Whether all reviews are held
 * @returns {boolean} True when it waits for a person, or is pending while
 * paused. */
export const canDismiss = (status, paused) =>
  needsAction.includes(status ?? '') || (status === 'pending' && paused);

/** @param {ServiceDeps} deps - Services
 * @param {readonly string[]|null} projects - Visible projects
 * @returns {Promise<number>} Series that need someone to act. */
export async function waitingCount({ store }, projects) {
  const { where, params } = whereClause([
    [`review_status IN ${sqlList(needsAction)}`, ...needsAction],
    inProjects('project_id', projects),
  ]);
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM jobs ${where}`,
    params
  );
  return Number(row?.n);
}

/** @param {Partial<Series>} data - Stored work item
 * @returns {{ counts: number[], trend: 'flat' | 'converging' | 'diverging' }}
 * Blockers per reviewed round and their direction. */
export function seriesMetrics(data) {
  const counts = (data.history ?? [])
    .filter(item => item.reviewedSha)
    .map(item => item.blockers.length);
  return { counts, trend: trend(counts) };
}

/** What every visible series came to, newest first. The store keeps these
 * numbers next to the rounds (migration 104), which would take too long to read.
 * @param {ServiceDeps} deps - Services
 * @param {readonly string[]|null} projects - Visible projects
 * @returns {Promise<{ approved: boolean, counts: number[], reports: number,
 * declined: number }[]>} Blockers per reviewed round, finished reports, and
 * those whose reviewer declined. */
async function outcomes({ store }, projects) {
  const { where, params } = whereClause([
    ['review_status IS NOT NULL'],
    inProjects('project_id', projects),
  ]);
  const row = await store.get(
    `SELECT string_agg('[' || CASE review_status WHEN 'approved' THEN 1 ELSE 0 END || ','
       || COALESCE(review_counts, '[[],0,0]') || ']', ',' ORDER BY updated_at DESC, id) AS outcomes
     FROM jobs ${where}`,
    params
  );
  /** @type {[number, [number[], number, number]][]} */
  const stored = JSON.parse(`[${row?.outcomes ?? ''}]`);
  return stored.map(([approved, [counts, reports, declined]]) => ({
    approved: approved === 1,
    counts,
    reports,
    declined,
  }));
}

/** @param {Deps} deps - Services
 * @param {readonly string[]|null} projects - Visible projects
 * @returns {Promise<{ paused: boolean, items: any[], stuck: number, converging:
 * number, roundsToApproval: number[], blockersPerRound: number[], refusedPer100:number|null, approvalRate:
 * number | null }>} Every series with totals across them. */
export async function reviewMetrics(deps, projects) {
  const { review } = await deps.settings.get('swarm');
  const { paused } = review;
  const loops = [...new Set([...needsAction, ...waiting])];
  const { where, params } = whereClause([
    [`review_status IN ${sqlList(loops)}`, ...loops],
    inProjects('project_id', projects),
  ]);
  const rows = await deps.store.all(
    `SELECT id, project_id, title, review_status, review_data FROM jobs ${where} ORDER BY updated_at DESC,id`,
    params
  );
  const items = rows.map(row => {
    const data = /** @type {Series} */ (fromJson(row.review_data, {}));
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      title: String(row.title),
      status: String(row.review_status),
      needsAction: needsAction.includes(row.review_status),
      dismissible: canDismiss(row.review_status, paused),
      ...(refusedReview(row.review_status, data) && {
        refusedReviewId: data.reviewId,
      }),
      unpublished:
        row.review_status === 'stuck' &&
        /^Could not publish /i.test(data.reason ?? ''),
      findings:
        data.history?.findLast(round => round.reviewedSha)?.blockers.length ??
        0,
      ...seriesSummary(data),
    };
  });
  const all = await outcomes(deps, projects);
  const reviewed = all.filter(
    ({ approved, counts }) => approved || counts.length > 0
  );
  const approvals = all.filter(({ approved }) => approved);
  const reports = all.reduce((sum, series) => sum + series.reports, 0);
  const refused = all.reduce((sum, series) => sum + series.declined, 0);
  return {
    paused,
    items: items.toSorted(
      (a, b) =>
        Number(b.needsAction) - Number(a.needsAction) ||
        Number(b.dismissible) - Number(a.dismissible)
    ),
    stuck: items.filter(item => item.needsAction).length,
    converging: items.filter(
      item => waiting.includes(item.status) && item.trend === 'converging'
    ).length,
    roundsToApproval: approvals.map(({ counts }) => counts.length),
    blockersPerRound: all.flatMap(({ counts }) => counts),
    refusedPer100: reports ? (100 * refused) / reports : null,
    approvalRate: reviewed.length ? approvals.length / reviewed.length : null,
  };
}

/** @param {Partial<Series>} data - Stored work item
 * @returns {ReturnType<typeof seriesMetrics> & Pick<Series, 'policy' | 'round'
 * | 'limit'>} Round position together with the blocker trend. */
export function seriesSummary(data) {
  const { policy, round, limit } = data;
  return { policy, round, limit, ...seriesMetrics(data) };
}

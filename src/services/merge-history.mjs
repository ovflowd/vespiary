import { hash } from 'node:crypto';

import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { parseReview, toJob } from './job-model.mjs';
import { setValue } from './kv.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import { Job, ServiceDeps } from './types.d.ts' */

const namespace = 'merge.rejections';

/** @param {ServiceDeps['store']} store - Job store
 * @param {Row} row - Stored review
 * @returns {Promise<Job>} Review with recovered evidence */
export async function readReview(store, row) {
  const job = toJob(row);
  // Legacy reviews may lack verdicts or pins. Even numbered approvals
  // may have been parsed before an upgrade while enrollment was pending.
  if (
    job.state === 'succeeded' &&
    !(row.review_root && job.metadata.classifiedReview === true) &&
    (job.metadata.verdict === 'APPROVED' ||
      Number(row.review_attempt) === 0 ||
      job.metadata.reviewCommit === undefined)
  ) {
    const evidence = await store.get(
      `SELECT jobs.metadata, job_results.text FROM jobs
       LEFT JOIN job_results ON job_results.job_id = ? WHERE jobs.id = ?`,
      [job.id, row.parent_id]
    );
    const parsed = parseReview(
      { ...row, reviewFiles: job.metadata.reviewFiles },
      evidence?.text ?? job.resultSummary ?? '',
      fromJson(evidence?.metadata, {}).commit,
      job.metadata.baseCommit
    );
    Object.assign(job.metadata, parsed);
  }
  return job;
}

/** Store only opaque markers, never deleted report text or branch names.
 * @param {string} project - Project id
 * @param {unknown[]} work - Related work ids
 * @param {unknown[]} heads - Reviewed commits
 * @param {string | null} branch - Work branch
 * @returns {string[]} Project-scoped lookup keys */
function keys(project, work, heads, branch) {
  const values = [
    ...work.map(id => ['work', id]),
    ...heads.map(head => ['head', head]),
    ['branch', branch?.replace(/-r\d+$/, '')],
  ];
  return [
    ...new Set(
      values
        .filter(([, value]) => value)
        .map(pair => hash('sha256', JSON.stringify([project, ...pair])))
    ),
  ];
}

// A stored rejection always counts. Recover older verdicts before accepting
// a missing decision as clear, including when removing the original report.
const reviews = `SELECT v.*, w.branch AS work_branch, w.metadata ->> 'commit' AS work_head,
       w.review_series_id AS work_series, w.review_root AS work_root
  FROM jobs v LEFT JOIN jobs w ON w.id=v.parent_id AND w.project_id=v.project_id
 WHERE v.kind='review' AND v.state='succeeded' AND v.created_by <> 'review-triage'`;

/** @param {ServiceDeps['store']} store - Job store
 * @param {Row} row - Review and its work
 * @returns {Promise<boolean>} Whether a person must decide */
async function requiresDecision(store, row) {
  const saved = fromJson(row.metadata, {}).verdict;
  if (saved === 'CHANGES REQUESTED') {
    return true;
  }
  const review = await readReview(store, row);
  return (
    review.metadata.verdict === 'CHANGES REQUESTED' ||
    (!saved && review.metadata.verdict !== 'APPROVED')
  );
}

/** Keep the restriction when either side of the join disappears.
 * @param {ServiceDeps} deps - Transaction deleting the jobs
 * @param {string[]} ids - Jobs being removed */
export async function preserveHistory(deps, ids) {
  const list = sqlList(ids);
  const rows = await deps.store.all(
    `${reviews} AND (v.id IN ${list} OR v.parent_id IN ${list})`,
    [...ids, ...ids]
  );
  for (const row of rows) {
    const blocked = await requiresDecision(deps.store, row);
    if (blocked) {
      const metadata = fromJson(row.metadata, {});
      for (const key of keys(
        row.project_id,
        [
          row.parent_id,
          row.review_series_id,
          row.review_root,
          row.work_series,
          row.work_root,
        ],
        [
          metadata.reviewedSha,
          metadata.baseCommit,
          metadata.reviewCommit,
          row.work_head,
        ],
        row.work_branch
      )) {
        await setValue(deps, { namespace, key, value: true });
      }
    }
  }
}

/** @param {ServiceDeps['store']} store - Job store
 * @param {Job} latest - Current review
 * @param {string} id - Reviewed work
 * @param {string} head - Published commit
 * @returns {Promise<boolean>} Whether earlier reviews allow standing approval */
export async function clearHistory(store, latest, id, head) {
  const work = await store.get(
    `SELECT j.id, j.branch, j.created_by, COALESCE(j.review_series_id,j.id) AS series,
            COALESCE(j.review_root,j.id) AS root, r.review_data
       FROM jobs j LEFT JOIN jobs r ON r.id=COALESCE(j.review_root,j.id)
      WHERE j.id=? AND j.project_id=?`,
    [id, latest.projectId]
  );
  if (
    !work ||
    (latest.createdBy === 'merge-queue' && work.created_by !== 'merge-queue')
  ) {
    return false;
  }
  const { history = [] } = fromJson(work.review_data, {});
  const requested = 'CHANGES REQUESTED';
  if (
    history.some(
      (/** @type {{verdict:string}} */ round) => round.verdict === requested
    )
  ) {
    return false;
  }
  const prior = await relatedReviews(store, latest, work, head);
  for (const row of prior) {
    const blocked = await requiresDecision(store, row);
    if (blocked) {
      return false;
    }
  }
  const markers = keys(
    latest.projectId,
    [id, work.series, work.root],
    [head],
    work.branch
  );
  const retained = await store.get(
    `SELECT key FROM kv WHERE namespace=? AND key IN ${sqlList(markers)} LIMIT 1`,
    [namespace, ...markers]
  );
  return !retained;
}

/** @param {ServiceDeps['store']} store - Job store
 * @param {Job} latest - Current review
 * @param {Row} work - Work and series
 * @param {string} head - Published commit
 * @returns {Promise<Row[]>} Other reviews of this head or series */
function relatedReviews(store, latest, work, head) {
  // Older rounds can share only the branch name. A separate submission
  // of the same head can have an entirely different series.
  const branch = work.branch?.replace(/-r\d+$/, '') ?? null;
  const round =
    store.driver === 'postgres'
      ? "regexp_replace(w.branch, '-r[0-9]+$', '') = ?"
      : "(w.branch = ? OR (w.branch GLOB '*[0-9]' AND rtrim(w.branch, '0123456789') = ?))";

  return store.all(
    `${reviews} AND v.project_id=? AND v.id<>?
        AND (v.parent_id IN (?, ?, ?) OR v.review_series_id=? OR v.review_root=?
          OR w.review_series_id=? OR w.review_root=?
          OR v.metadata ->> 'reviewedSha' = ? OR w.metadata ->> 'commit' = ?
          OR v.metadata ->> 'baseCommit' = ? OR v.metadata ->> 'reviewCommit' = ?
          OR ${round})`,
    [
      latest.projectId,
      latest.id,
      work.id,
      work.series,
      work.root,
      work.series,
      work.root,
      work.series,
      work.root,
      head,
      head,
      head,
      head,
      branch,
      ...(store.driver === 'postgres' ? [] : [branch && `${branch}-r`]),
    ]
  );
}

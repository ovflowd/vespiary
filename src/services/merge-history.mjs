import { hash } from 'node:crypto';

import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { parseReview, toJob } from './job-model.mjs';
import { setValue } from './kv.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import { Job, ServiceDeps } from './types.d.ts' */
/** @import { Round } from './review/prompts.mjs' */

const namespace = 'merge.rejections';
const requested = 'CHANGES REQUESTED';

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

/** Whoever queues or moves a review by hand writes what it is asked or picks
 * who answers, so only Vespiary's reviews and a person's copy of one count.
 * @param {Job} review - Stored review
 * @returns {boolean} Whether who queued it lets it count */
export const commissioned = ({ createdBy, metadata }) =>
  !metadata.ownWork &&
  !metadata.byHand &&
  (createdBy === 'review-autopilot' ||
    createdBy === 'merge-queue' ||
    (/^person:[^:]+$/.test(createdBy) && !metadata.tokenId));

/** @param {Row} work - Work with the loop of its first round
 * @param {{latest:Job,id:string,head:string}} approval - Current review
 * @returns {boolean} Whether that loop approved exactly this commit with this
 * review, and neither a person nor a triage let a blocker through */
function loopApproved(work, { latest, id, head }) {
  const data = fromJson(work.review_data, {});
  const last = data.history?.at(-1);
  const found = [
    work.review_status,
    data.approvedSha,
    data.workId,
    data.reviewId,
    last?.reviewId,
    last?.reviewedSha,
    last?.verdict,
    last?.blockers.length,
  ];
  const wanted = ['approved', head, id, latest.id, latest.id, head];
  return (
    !data.ownerDecision &&
    !data.triagedBy &&
    [...wanted, 'APPROVED', 0].every((value, i) => found[i] === value)
  );
}

/** Nothing was fixed on the published commit itself, so only a dispute, which
 * the loop has another model rule on, clears a rejection of it.
 * @param {Round} round - A review of the loop
 * @param {string} head - Published commit
 * @returns {boolean} Whether each of its blockers, if any, was answered */
const answered = ({ verdict, reviewedSha, responses }, head) =>
  verdict !== requested ||
  Boolean(
    responses &&
    (reviewedSha !== head ||
      responses.every(item => item.status === 'disputed'))
  );

/** Whoever asks for a review writes its prompt, and could so tell the fix what
 * to do or wave it through.
 * @param {Job} review - Stored review
 * @returns {boolean} Whether no person or program wrote what it was asked */
const askedByVespiary = review =>
  commissioned(review) && !review.createdBy.startsWith('person:');

/** The reviews of the rounds that the work's own loop got past.
 * @param {ServiceDeps['store']} store - Job store
 * @param {Row} work - Work with the loop of its first round
 * @param {{latest:Job,id:string,head:string,fixRounds?:boolean}} approval - Current
 * review, and whether rounds the loop got past are fine
 * @returns {Promise<Set<unknown>>} None where that cannot be shown of every round */
async function passedRounds(store, work, approval) {
  if (!approval.fixRounds || !loopApproved(work, approval)) {
    return new Set();
  }
  /** @type {{history:Round[]}} */
  const { history } = fromJson(work.review_data, {});
  const rounds = history.filter(round => round.reviewedSha);
  if (!rounds.every(round => answered(round, approval.head))) {
    return new Set();
  }
  const ids = new Set(rounds.map(round => round.reviewId));
  const rows = await store.all(
    `SELECT * FROM jobs WHERE kind='review' AND project_id=? AND id IN ${sqlList([...ids])}`,
    [approval.latest.projectId, ...ids]
  );
  const counts =
    rows.length === ids.size && rows.every(row => askedByVespiary(toJob(row)));
  return counts ? ids : new Set();
}

/** @param {ServiceDeps['store']} store - Job store
 * @param {Job} latest - Current review
 * @param {{id:string,head:string,fixRounds?:boolean}} work - Reviewed work, its
 * published commit and whether rounds its own loop got past are fine
 * @returns {Promise<boolean>} Whether earlier reviews allow an approval that
 * no person gives for this work */
export async function clearHistory(store, latest, { id, head, fixRounds }) {
  const work = await store.get(
    `SELECT j.id, j.branch, j.created_by, COALESCE(j.review_series_id,j.id) AS series,
            COALESCE(j.review_root,j.id) AS root, r.review_data, r.review_status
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
  const approval = { latest, id, head, fixRounds };
  const passed = await passedRounds(store, work, approval);
  const { history = [] } = fromJson(work.review_data, {});
  if (
    history.some(
      (/** @type {{verdict:string,reviewId:string}} */ round) =>
        round.verdict === requested && !passed.has(round.reviewId)
    )
  ) {
    return false;
  }
  const prior = await relatedReviews(store, latest, work, head);
  for (const row of prior) {
    if (passed.has(row.id)) {
      continue;
    }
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

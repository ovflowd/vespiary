/** @import { Queryable } from '../types.d.ts' */

export const id = '063_merge_queue';
export const sqlite = 'SELECT 1;';
export const postgres = sqlite;

/** Invalidate patch-only decisions. The leased worker verifies live refs and
 * records retirements with the normal audit service on its first pass.
 * @param {Queryable} db - Migration transaction */
export async function backfill(db) {
  await restoreApprovals(db);
  const rows = await db.all(
    "SELECT key,value FROM kv WHERE namespace='merge.queue'"
  );
  for (const row of rows) {
    if (!row.value.startsWith('{')) {
      continue;
    }
    const lane = JSON.parse(row.value);
    if (
      !Array.isArray(lane.entries) ||
      lane.entries.some((/** @type {any} */ e) => !e?.id)
    ) {
      continue;
    }
    delete lane.sweepAt;
    const seen = new Map();
    for (const entry of lane.entries) {
      delete entry.inspected;
      const prior = seen.get(entry.id);
      if (
        !prior ||
        entry.inFlight ||
        ['unknown: verify', 'needs verification'].includes(entry.state) ||
        (!prior.inFlight &&
          !['unknown: verify', 'needs verification'].includes(prior.state) &&
          prior.reviewedAt <= entry.reviewedAt)
      ) {
        seen.set(entry.id, entry);
      }
    }
    lane.entries = [...seen.values()];
    await db.run(
      "UPDATE kv SET value=? WHERE namespace='merge.queue' AND key=?",
      [JSON.stringify(lane), row.key]
    );
  }
}

/**
 * @param {any} value - SQLite text or PostgreSQL JSON
 * @returns {ReturnType<typeof JSON.parse> | null}
 * Decoded legacy data, or null when a JSON string is malformed.
 */
function decode(value) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return null;
  }
}

/** Restore only the daemon's own classified verdict, never an override.
 * @param {Queryable} db - Migration transaction */
async function restoreApprovals(db) {
  const roots = await db.all(
    "SELECT id,review_data FROM jobs WHERE review_status='approved'"
  );
  for (const root of roots) {
    const data = decode(root.review_data);
    const round = Array.isArray(data?.history) && data.history.at(-1);
    const head = data?.approvedSha;
    if (!matches(data, round, head) || !approved(round)) {
      continue;
    }
    const row = await db.get(
      `SELECT r.metadata, w.metadata AS work FROM jobs r
       JOIN jobs w ON w.id=r.parent_id AND w.project_id=r.project_id
       WHERE r.id=? AND r.review_root=? AND w.id=? AND r.kind='review'
       AND r.mode='ro' AND r.state='succeeded' AND r.created_by<>'review-triage'`,
      [data.reviewId, root.id, data.workId]
    );
    if (!row) {
      continue;
    }
    const m = decode(row.metadata);
    const work = decode(row.work);
    if (
      work?.commit !== head ||
      m?.reviewCommit !== head ||
      m.baseCommit !== head ||
      m.mergeSource !== work.mergeSource ||
      m.classifiedReview === true
    ) {
      continue;
    }
    await db.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify({
        ...m,
        classifiedReview: true,
        verdict: 'APPROVED',
        reviewedSha: head,
        reviewBlocked: false,
        blockers: [],
        minors: round.minors,
      }),
      data.reviewId,
    ]);
  }
}

/** @param {any} data - Persisted series
 * @param {any} round - Final decision
 * @param {any} head - Approved revision
 * @returns {boolean}
 * Whether the event and review round refer to the same pinned revision.
 */
function matches(data, round, head) {
  return (
    typeof head === 'string' &&
    /^[a-f0-9]{40}$/.test(head) &&
    typeof data.reviewId === 'string' &&
    typeof data.workId === 'string' &&
    round?.reviewId === data.reviewId &&
    round.workId === data.workId &&
    round.head === head &&
    round.reviewedSha === head
  );
}

/**
 * @param {any} round - Final decision
 * @returns {boolean} Whether the round records an uncontested approval.
 */
function approved(round) {
  return (
    round.policy === 'converge' &&
    round.verdict === 'APPROVED' &&
    Array.isArray(round.blockers) &&
    round.blockers.length === 0 &&
    Array.isArray(round.findings) &&
    round.findings.every((/** @type {any} */ item) => item?.blocks === false)
  );
}

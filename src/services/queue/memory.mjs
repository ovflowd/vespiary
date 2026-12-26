import { randomUUID } from 'node:crypto';

import { fromJson } from '#store/columns.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { JobResult, LeaseRequest, ServiceDeps } from '../types.d.ts' */

export const DEFAULT_JOB_MEMORY = 1.5 * 2 ** 30;
const PROFILE_WINDOW = 24;
const HISTORY_LIMIT = 2048;
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;

/**
 * Key observations by the target actually selected for the attempt.
 * @param {Row} row - Job row
 * @returns {string} A key shared by comparable jobs.
 */
const profile = row => {
  const hint = fromJson(row.metadata, {}).memoryKind;
  const prefix = /^(fix|bugfix|design)\b/i
    .exec(String(row.title))?.[1]
    ?.toLowerCase();
  const inferred = prefix === 'bugfix' ? 'fix' : (prefix ?? 'build');
  const workload = ['fix', 'design', 'build'].includes(hint) ? hint : inferred;
  const kind = row.kind === 'review' ? 'review' : workload;
  return JSON.stringify([row.project_id, row.mode, kind, row.provider]);
};

/**
 * The nearest-rank p90 from the most recent observations.
 * @param {ServiceDeps} deps - Queue storage
 * @param {Row} row - Candidate after provider routing
 * @param {NonNullable<LeaseRequest['memory']>} offer - Node headroom
 * @param {Map<string, number>} [learned] - What this lease has read already
 * @returns {Promise<number>} Expected memory use, capped by what the node can
 * offer.
 */
export const estimateMemory = async (
  { store, clock },
  row,
  offer,
  learned = new Map()
) => {
  const key = profile(row);
  let estimate = learned.get(key) ?? DEFAULT_JOB_MEMORY;
  if (offer.auto && !learned.has(key)) {
    const samples = await store.all(
      `SELECT peak FROM job_memory_history WHERE profile = ? AND at >= ?
       ORDER BY at DESC, sample_id DESC LIMIT ${PROFILE_WINDOW}`,
      [key, clock.now() - MAX_AGE]
    );
    const sorted = samples
      .map(sample => Number(sample.peak))
      .toSorted((a, b) => a - b);
    estimate = sorted[Math.ceil(sorted.length * 0.9) - 1] ?? estimate;
    learned.set(key, estimate);
  }
  return Math.min(
    offer.ceiling,
    Math.max(estimate, Number(row.memory_retry ?? 0))
  );
};

/**
 * Serialize pruning with other writers on PostgreSQL.
 * @param {ServiceDeps['store']} store - Queue storage inside a transaction
 */
const lockHistory = async store => {
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.job-memory-history'))"
    );
  }
};

/**
 * Keep the real peak and teach admission about the larger OOM reservation.
 * @param {ServiceDeps} deps - Queue storage inside a transaction
 * @param {Row} row - Held job
 * @param {JobResult['memory']} sample - Measured attempt outcome
 * @returns {Promise<number | undefined>} The reservation for a first OOM retry,
 * if one is due.
 */
export const recordMemory = async ({ store, clock }, row, sample) => {
  if (!sample) {
    return;
  }
  const now = clock.now();
  const ceiling = Number(row.memory_ceiling ?? DEFAULT_JOB_MEMORY);
  const estimate = Number(row.memory_estimate ?? DEFAULT_JOB_MEMORY);
  const retry = Math.min(ceiling, Math.max(sample.peak, estimate * 2));
  await store.run('UPDATE jobs SET memory_peak = ? WHERE id = ?', [
    Math.max(sample.peak, Number(row.memory_peak ?? 0)),
    row.id,
  ]);
  if (sample.peak === 0 && !sample.oom) {
    return;
  }
  await lockHistory(store);
  const key = profile(row);
  await store.run(
    'INSERT INTO job_memory_history (sample_id, profile, at, peak) VALUES (?, ?, ?, ?)',
    [
      randomUUID(),
      key,
      now,
      sample.oom ? Math.max(sample.peak, retry) : sample.peak,
    ]
  );
  await store.run(
    `DELETE FROM job_memory_history WHERE profile = ? AND sample_id NOT IN
      (SELECT sample_id FROM job_memory_history WHERE profile = ?
       ORDER BY at DESC, sample_id DESC LIMIT ${PROFILE_WINDOW})`,
    [key, key]
  );
  await store.run(
    `DELETE FROM job_memory_history WHERE sample_id NOT IN
      (SELECT sample_id FROM job_memory_history ORDER BY at DESC, sample_id DESC LIMIT ${HISTORY_LIMIT})`
  );
  return sample.oom && row.memory_retry === null ? retry : undefined;
};

/**
 * Report stale profiles for the local administrator.
 * @param {ServiceDeps} deps - Queue storage
 * @returns {Promise<{ profiles: number, stale: number }>} How many profiles
 * exist and how many have expired.
 */
export const memoryHistoryStatus = async ({ store, clock }) => {
  const rows = await store.all(
    'SELECT MAX(at) AS last FROM job_memory_history GROUP BY profile'
  );
  const cutoff = clock.now() - MAX_AGE;
  return {
    profiles: rows.length,
    stale: rows.filter(row => Number(row.last) < cutoff).length,
  };
};

/**
 * Discard learned samples while preserving the bounded OOM retry allowance.
 * @param {ServiceDeps} deps - Queue storage
 * @returns {Promise<{ removed: number }>} How many samples were deleted.
 */
export const resetMemoryHistory = ({ store, tx }) =>
  tx.run(async () => {
    await lockHistory(store);
    const result = await store.run('DELETE FROM job_memory_history');
    return { removed: result.changes };
  });

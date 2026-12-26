/** @import { Queryable } from '../types.d.ts' */

export const id = '060_review_convergence_mode';
export const sqlite = 'SELECT 1;';
export const postgres = sqlite;

const modes = new Set(['strict', 'converge']);

// Frozen copy of activeSeries in services/review/state.mjs at this version.
const open = new Set([
  'tie-break',
  'triage',
  'needs owner',
  'pending',
  'reviewing',
  'fixing',
  'needs owner decision',
  'paused',
  'fix failed',
  'review cancelled',
]);

/**
 * Reads a JSON column: postgres hands back parsed values, SQLite text.
 *
 * @param {unknown} value - The column value
 * @returns {any} The parsed value, or null
 */
const parse = value => {
  if (typeof value !== 'string') {
    return value ?? null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

/**
 * The convergence mode a setting names, if it names a valid one.
 *
 * @param {any} review - A review settings object
 * @returns {string | undefined} The mode
 */
const modeOf = review =>
  modes.has(review?.convergence) ? review.convergence : undefined;

/**
 * @param {any} data - Stored series
 * @returns {any[]} Its recorded rounds
 */
const rounds = data => (Array.isArray(data.history) ? data.history : []);

/**
 * Whether a stored mode is the strict default that versions before the mode
 * was configurable wrote on every save, rather than a mode the chain ran in.
 *
 * @param {any} data - Stored series
 * @returns {boolean} True when no round of the chain ran in converge mode
 */
const strictByDefault = data =>
  data.policy === 'strict' &&
  !rounds(data).some(
    round => round?.policy === 'converge' || Array.isArray(round?.findings)
  );

/**
 * The series to store for a chain, or null to leave it as it is.
 *
 * @param {any} row - Job row with the project's overrides
 * @param {string} instance - Instance convergence mode
 * @returns {any} The updated series, or null
 */
const migrated = (row, instance) => {
  const data = parse(row.review_data);
  if (!data || typeof data !== 'object') {
    return null;
  }
  if (!open.has(row.review_status)) {
    return modes.has(data.policy) ? null : { ...data, policy: 'strict' };
  }
  const mode = modeOf(parse(row.provider_overrides)?.review) ?? instance;
  if (
    mode === data.policy ||
    (modes.has(data.policy) && !strictByDefault(data))
  ) {
    return null;
  }
  const pending =
    mode === 'converge' &&
    data.reviewId &&
    !rounds(data).some(round => round?.reviewId === data.reviewId);
  return {
    ...data,
    policy: mode,
    ...(pending && { strictReviewId: data.reviewId }),
  };
};

/**
 * Moves open review chains that ran strict only because no mode was recorded
 * to the configured mode, and records strict, the mode they ran in, on closed
 * chains without one so a manual replacement review keeps its format. A
 * strict reviewer still running keeps its strict report format.
 *
 * @param {Queryable} db - Migration transaction
 * @returns {Promise<void>}
 */
export async function backfill(db) {
  const swarm = await db.get("SELECT value FROM settings WHERE key = 'swarm'");
  const instance = modeOf(parse(swarm?.value)?.review) ?? 'converge';
  const rows = await db.all(
    `SELECT jobs.id, jobs.review_status, jobs.review_data,
       projects.provider_overrides
     FROM jobs LEFT JOIN projects ON projects.id = jobs.project_id
     WHERE jobs.review_data IS NOT NULL`
  );
  for (const row of rows) {
    const data = migrated(row, instance);
    if (!data) {
      continue;
    }
    await db.run('UPDATE jobs SET review_data = ? WHERE id = ?', [
      JSON.stringify(data),
      row.id,
    ]);
  }
}

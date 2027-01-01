import { z } from 'zod';

import { POOL_REASON } from '#executor/pool/reasons.mjs';

import { STALE_AFTER_MS } from './constants.mjs';

/** Only aggregate fields belong in node stats, which every reader can see. */
const amount = z.number().nonnegative();
export const poolReading = z.object({
  at: amount,
  max: amount,
  used: amount,
  reserved: amount,
  free: amount.optional(),
  hostFree: amount,
  reserve: amount,
  enforcedMax: amount.nullable(),
  pressure: z.boolean(),
  // A newer satellite can know more reasons: only the reason is left out then.
  reason: z.union([
    z.enum(Object.values(POOL_REASON)),
    z.null(),
    z.string().transform(() => null),
  ]),
});

/** A satellite dates its reading by its own clock, which can be off. Date it by
 * this one when it arrives, as old as it was when the host was sampled, and let
 * a reading that comes again keep that date, so it still goes stale.
 * @param {Record<string,unknown>} stats - Heartbeat stats
 * @param {unknown} previous - Pool stored from the last heartbeat
 * @param {number} now - Server time
 * @returns {Record<string, unknown>}
 * A leader-timestamped pool reading that retains the original sample time.
 */
export function datePool(stats, previous, now) {
  const takenAt = poolReading.safeParse(stats.pool).data?.at;
  if (takenAt === undefined) {
    return stats;
  }
  const known = /** @type {{at?:number,takenAt?:number}} */ (previous ?? {});
  const age = Math.max(0, Number(stats.at) - takenAt) || 0;
  const at = known.takenAt === takenAt ? known.at : now - age;
  const pool = /** @type {object} */ (stats.pool);
  return { ...stats, pool: { ...pool, at, takenAt } };
}

/** @param {unknown} value - Scheduler reading from a heartbeat
 * @param {number} now - Server time
 * @returns {{ at: number; max: number; used: number; reserved: number; hostFree: number; reserve: number; enforcedMax: number | null; pressure: boolean; reason: 'Disk almost full' | 'Memory pressure' | 'Job held by its memory limit' | 'CPU load' | 'Concurrent job limit' | 'Job starting' | 'Job resuming' | 'Paused for memory' | 'Insufficient memory' | 'Insufficient CPU' | null; free?: number | undefined; } | null}
 * Null once the sample is outside the freshness window.
 */
export function recentPool(value, now) {
  const reading = poolReading.safeParse(value).data;
  return reading && Math.abs(now - reading.at) <= STALE_AFTER_MS
    ? reading
    : null;
}

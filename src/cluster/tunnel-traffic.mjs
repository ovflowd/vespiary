import { callSlot, countCall } from './tunnel-stats.mjs';

/** @import { CallCounts, LinkStats } from './types.d.ts' */

const DAY = 1440;

/** Make one minute of counters, also used to sum a window.
 * @param {number} minute - Unix minute
 * @returns The empty counters
 */
const bucket = minute => ({
  minute,
  bytesIn: 0,
  bytesOut: 0,
  total: 0,
  errors: 0,
  calls: /** @type {Map<string, CallCounts>} */ (new Map()),
  requests: /** @type {Map<string, CallCounts>} */ (new Map()),
});

/** Count across all links so reconnects and per-node eviction never reset a window.
 * @param {{now(): number}} clock - Hub clock
 * @returns The traffic recorder
 */
export const createTraffic = clock => {
  /** @type {ReturnType<typeof bucket>[]} */
  const minutes = [];
  /** Current minute, recycling the same slot after a day.
   * @returns The active bucket
   */
  const current = () => {
    const minute = Math.floor(clock.now() / 60000);
    const index = minute % DAY;
    if (minutes[index]?.minute !== minute) {
      minutes[index] = bucket(minute);
    }
    return minutes[index];
  };

  /** Sum the current minute and its predecessors.
   * @param {number} length - Minutes
   * @returns Totals and bounded call rows
   */
  const sum = length => {
    const now = current().minute;
    const result = bucket(now);
    for (const part of minutes) {
      if (!part || part.minute <= now - length || part.minute > now) {
        continue;
      }
      result.bytesIn += part.bytesIn;
      result.bytesOut += part.bytesOut;
      result.total += part.total;
      result.errors += part.errors;
      for (const kind of /** @type {const} */ (['calls', 'requests'])) {
        for (const [key, counts] of part[kind]) {
          const row = callSlot(result[kind], key);
          row.total += counts.total;
          row.failed += counts.failed;
          row.timedOut += counts.timedOut;
        }
      }
    }
    return {
      bytesIn: result.bytesIn,
      bytesOut: result.bytesOut,
      total: result.total,
      errors: result.errors,
      calls: Object.fromEntries(result.calls),
      requests: Object.fromEntries(result.requests),
    };
  };
  /** @type {LinkStats['frame']} */
  const frame = (direction, size) => {
    current()[direction === 'in' ? 'bytesIn' : 'bytesOut'] += size;
  };
  /** @type {LinkStats['count']} */
  const count = (kind, key, outcome) => {
    const part = current();
    part.total++;
    if (outcome !== 'ok') {
      part.errors++;
    }
    countCall(callSlot(part[kind], key), outcome);
  };
  return {
    frame,
    count,
    /** Snapshot both windows.
     * @returns Hour and day counters
     */
    view: () => ({ hour: sum(60), day: sum(DAY) }),
  };
};

import { TUNNEL_CALL_KEYS, TUNNEL_LATENCY_SAMPLES } from './constants.mjs';
import { OTHER_KEY, countCall, rank } from './tunnel-stats.mjs';

/** @import { LinkStats } from './types.d.ts' */

const DAY = 1440;
const WEEK = DAY * 7;
const MINUTE = 60000;

/** Allocate series only on the aggregate, never on individual minutes.
 * @param {number} size - Number of plotted intervals
 * @returns Empty measurements
 */
const row = size => ({
  total: 0,
  failed: 0,
  timedOut: 0,
  bytesIn: 0,
  bytesOut: 0,
  lastSeen: 0,
  samples: /** @type {number[]} */ ([]),
  series: /** @type {number[]} */ (Array(size).fill(0)),
});

/** Bound cardinality both within a minute and across the rolling window.
 * @param {Map<string,ReturnType<typeof row>>} rows - Operation or path counters
 * @param {string} key - Requested label
 * @param {number} size - Chart width
 * @returns Mutable measurements
 */
const slot = (rows, key, size) => {
  const label =
    rows.has(key) || rows.size < TUNNEL_CALL_KEYS - 1 ? key : OTHER_KEY;
  const entry = rows.get(label) ?? row(size);
  rows.set(label, entry);
  return entry;
};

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
  calls: /** @type {Map<string, ReturnType<typeof row>>} */ (new Map()),
  requests: /** @type {Map<string, ReturnType<typeof row>>} */ (new Map()),
});

/** Keep the same bounded latency window as tunnel pings.
 * @param {number[]} samples - Oldest first
 * @param {number[]} next - Later measurements
 */
const append = (samples, next) => {
  samples.push(...next);
  if (samples.length > TUNNEL_LATENCY_SAMPLES) {
    samples.splice(0, samples.length - TUNNEL_LATENCY_SAMPLES);
  }
};

/** Replace raw measurements with nearest-rank percentiles.
 * @param {ReturnType<typeof bucket>['calls']} rows - Rolling counters
 * @returns Public breakdown
 */
const summarize = rows =>
  Object.fromEntries(
    Array.from(rows, ([key, { samples, ...counts }]) => {
      samples.sort((a, b) => a - b);
      return [
        key,
        {
          ...counts,
          p50Ms: rank(samples, 50) ?? null,
          p95Ms: rank(samples, 95) ?? null,
        },
      ];
    })
  );

/** Walk oldest first so the latency samples survive ring wrap in order.
 * @param {ReturnType<typeof bucket>[]} minutes - Ring buffer
 * @param {number} now - Current minute
 * @param {number} length - Minutes
 * @param {number} step - Minutes per chart interval
 * @returns Totals and bounded call rows
 */
const sum = (minutes, now, length, step) => {
  const start = now - length + 1;
  const result = bucket(now);
  for (let i = 0; i < length; i++) {
    const part = minutes[(start + i) % WEEK];
    if (part?.minute !== start + i) {
      continue;
    }
    result.bytesIn += part.bytesIn;
    result.bytesOut += part.bytesOut;
    result.total += part.total;
    result.errors += part.errors;
    for (const kind of /** @type {const} */ (['calls', 'requests'])) {
      for (const [key, counts] of part[kind]) {
        const entry = slot(result[kind], key, length / step);
        entry.total += counts.total;
        entry.failed += counts.failed;
        entry.timedOut += counts.timedOut;
        entry.bytesIn += counts.bytesIn;
        entry.bytesOut += counts.bytesOut;
        entry.lastSeen = Math.max(entry.lastSeen, counts.lastSeen);
        entry.series[Math.floor(i / step)] += counts.total;
        append(entry.samples, counts.samples);
      }
    }
  }
  return {
    from: start * MINUTE,
    intervalMs: step * MINUTE,
    bytesIn: result.bytesIn,
    bytesOut: result.bytesOut,
    total: result.total,
    errors: result.errors,
    calls: summarize(result.calls),
    requests: summarize(result.requests),
  };
};

/** Count across all links so reconnects and per-node eviction never reset a window.
 * @param {{now(): number}} clock - Hub clock
 * @returns The traffic recorder
 */
export const createTraffic = clock => {
  const startedAt = clock.now();
  /** @type {ReturnType<typeof bucket>[]} */
  const minutes = [];
  /** Current minute, recycling the same slot after a week.
   * @returns The active bucket
   */
  const current = () => {
    const minute = Math.floor(clock.now() / MINUTE);
    const index = minute % WEEK;
    if (minutes[index]?.minute !== minute) {
      minutes[index] = bucket(minute);
    }
    return minutes[index];
  };

  /** @type {LinkStats['frame']} */
  const frame = (direction, size) => {
    current()[direction === 'in' ? 'bytesIn' : 'bytesOut'] += size;
  };
  /** @type {LinkStats['count']} */
  const count = (kind, key, outcome, metrics) => {
    const part = current();
    part.total++;
    if (outcome !== 'ok') {
      part.errors++;
    }
    const entry = slot(part[kind], key, 0);
    countCall(entry, outcome);
    entry.lastSeen = clock.now();
    if (metrics) {
      entry.bytesIn += metrics.bytesIn;
      entry.bytesOut += metrics.bytesOut;
      append(entry.samples, [metrics.ms]);
    }
  };
  return {
    frame,
    count,
    /** @returns Rolling traffic since startup */
    view: () => {
      const now = current().minute;
      return {
        startedAt,
        hour: sum(minutes, now, 60, 3),
        day: sum(minutes, now, DAY, 60),
        week: sum(minutes, now, WEEK, 360),
      };
    },
  };
};

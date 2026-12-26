import {
  TUNNEL_CALL_KEYS,
  TUNNEL_DISCONNECT_HISTORY,
  TUNNEL_LATENCY_SAMPLES,
} from '../constants.mjs';

/** @import { CallOutcome, CallCounts, LinkStats, LinkStatsView } from '../types.d.ts' */

/** Where calls past `TUNNEL_CALL_KEYS` distinct keys are counted. */
export const OTHER_KEY = 'other';

/**
 * What each close code means, at either end. The private ones are the hub's
 * own (`CLOSE` in tunnel/hub.mjs); 1006 is a connection that ended without
 * a closing handshake.
 */
const CLOSE_REASONS = Object.freeze({
  1000: 'closed',
  1001: 'going-away',
  1006: 'dropped',
  4000: 'replaced',
  4001: 'revoked',
  4002: 'bad-frame',
  4003: 'no-hello',
});

/**
 * Why a tunnel closed, as a short label. The peer's own close text is never
 * kept: it is the other end's to choose.
 *
 * @param {number} code - The WebSocket close code
 * @returns {string} The label, `closed` for a code with no meaning here
 */
export const closeReason = code =>
  CLOSE_REASONS[/** @type {keyof typeof CLOSE_REASONS} */ (code)] ?? 'closed';

/**
 * The value at a percentile of sorted samples (nearest rank).
 *
 * @param {number[]} sorted - The samples, ascending
 * @param {number} percentile - 0 to 100
 * @returns {number} The value
 */
export const rank = (sorted, percentile) =>
  sorted[Math.max(Math.ceil((percentile / 100) * sorted.length) - 1, 0)];

/**
 * Last, average and 95th percentile of a latency window.
 *
 * @param {number[]} samples - Round trips in ms, oldest first
 * @returns {LinkStatsView['latency']} The summary, nulls without samples
 */
const latencyOf = samples => {
  if (samples.length === 0) {
    return { lastMs: null, avgMs: null, p95Ms: null, samples: 0 };
  }

  const sorted = samples.toSorted((a, b) => a - b);
  const sum = samples.reduce((total, value) => total + value, 0);

  return {
    lastMs: Math.round(samples.at(-1) ?? 0),
    avgMs: Math.round(sum / samples.length),
    p95Ms: Math.round(rank(sorted, 95)),
    samples: samples.length,
  };
};

/**
 * Keeps existing keys and reserves one slot for overflow.
 * @param {ReadonlyMap<string, unknown>} rows - Counters by key
 * @param {string} key - Requested key
 * @returns {string} The bounded key
 */
export const boundedKey = (rows, key) =>
  rows.has(key) || rows.size < TUNNEL_CALL_KEYS - 1 ? key : OTHER_KEY;

/**
 * Finds a counter under its key, sharing `OTHER_KEY` once the map is full.
 *
 * @param {Map<string, CallCounts>} counts - The counts by key
 * @param {string} key - The op or API path
 * @returns {CallCounts} The mutable counters
 */
export const callSlot = (counts, key) => {
  const slot = boundedKey(counts, key);
  const entry = counts.get(slot) ?? { total: 0, failed: 0, timedOut: 0 };

  counts.set(slot, entry);
  return entry;
};

/** Increment one call row.
 * @param {CallCounts} entry - The counters
 * @param {CallOutcome} outcome - How it ended
 */
export const countCall = (entry, outcome) => {
  entry.total += 1;

  if (outcome === 'failed') {
    entry.failed += 1;
  } else if (outcome === 'timeout') {
    entry.timedOut += 1;
  }
};

/**
 * A copy of call counts by key, as a plain object.
 *
 * @param {Map<string, CallCounts>} counts - The counts
 * @returns {Record<string, CallCounts>} The copy
 */
const countsView = counts =>
  Object.fromEntries([...counts].map(([key, value]) => [key, { ...value }]));

/**
 * Adds a disconnect to the front of the history, dropping the oldest past
 * `TUNNEL_DISCONNECT_HISTORY`.
 *
 * @param {LinkStatsView['disconnects']} history - The disconnects, newest
 * first
 * @param {LinkStatsView['disconnects'][number]} entry - The new one
 * @returns {void}
 */
const remember = (history, entry) => {
  history.unshift(entry);
  history.length = Math.min(history.length, TUNNEL_DISCONNECT_HISTORY);
};

/**
 * What one end of a tunnel saw of it, in memory only and bounded: the
 * connections and why they ended, round trips over a rolling window, frames
 * and bytes each way, and calls by op or path. Never a payload, token or
 * frame body.
 *
 * @param {{ now: () => number }} clock - Wall-clock time in ms
 * @param {Pick<LinkStats,"count"|"frame">} [aggregate] - Hub totals
 * @returns {LinkStats} The stats
 */
export const createLinkStats = (clock, aggregate) => {
  const startedAt = clock.now();
  /** @type {number[]} */
  const samples = [];
  /** @type {LinkStatsView['disconnects']} */
  const disconnects = [];
  /** @type {Record<'calls' | 'requests', Map<string, CallCounts>>} */
  const counts = { calls: new Map(), requests: new Map() };
  const traffic = { messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 };
  let connects = 0;
  let lastActive = startedAt;

  return {
    /** A connection came up. */
    connected() {
      connects += 1;
      lastActive = clock.now();
    },

    /**
     * A connection ended.
     *
     * @param {{ reason: string, code?: number | null, since?: number | null }}
     * close - Why, its close code, and when it came up
     */
    disconnected({ reason, code = null, since = null }) {
      const at = clock.now();
      const upMs = since === null ? null : Math.max(at - since, 0);

      lastActive = at;
      remember(disconnects, { at, reason, code, upMs });
    },

    /**
     * A ping's round trip.
     *
     * @param {number} ms - How long it took
     */
    roundTrip(ms) {
      samples.push(ms);

      if (samples.length > TUNNEL_LATENCY_SAMPLES) {
        samples.shift();
      }
    },

    /**
     * A frame went one way.
     *
     * @param {'in' | 'out'} direction - Which way
     * @param {number} size - Its bytes
     */
    frame(direction, size) {
      aggregate?.frame(direction, size);
      if (direction === 'in') {
        traffic.messagesIn += 1;
        traffic.bytesIn += size;
      } else {
        traffic.messagesOut += 1;
        traffic.bytesOut += size;
      }
    },

    /**
     * A call ended.
     *
     * @param {'calls' | 'requests'} kind - An op the primary asked, or a
     * satellite API call the node made
     * @param {string} key - The op or `METHOD /path`
     * @param {CallOutcome} outcome - How it ended
     * @param {{ms:number,bytesIn:number,bytesOut:number}} [metrics] - Hub measurements
     */
    count(kind, key, outcome, metrics) {
      // The call book owns aggregate calls, even after link eviction.
      if (kind === 'requests') {
        aggregate?.count(kind, key, outcome, metrics);
      }
      countCall(callSlot(counts[kind], key), outcome);
    },

    /**
     * When a connection last came up or ended.
     *
     * @returns {number} The time
     */
    lastActive: () => lastActive,

    /**
     * The last ping's round trip.
     *
     * @returns {number | null} It in ms, null before one
     */
    lastRoundTrip: () =>
      samples.length === 0
        ? null
        : Math.round(/** @type {number} */ (samples.at(-1))),

    /**
     * A copy of everything kept.
     *
     * @returns {LinkStatsView} The view
     */
    view: () => ({
      trackedSince: startedAt,
      connects,
      reconnects: Math.max(connects - 1, 0),
      disconnects: disconnects.map(entry => ({ ...entry })),
      latency: latencyOf(samples),
      traffic: { ...traffic },
      calls: countsView(counts.calls),
      requests: countsView(counts.requests),
    }),
  };
};

/**
 * The size of a WebSocket message as ws hands it over.
 *
 * @param {Buffer | ArrayBuffer | Buffer[]} data - The message
 * @returns {number} Its bytes
 */
export const messageSize = data => {
  if (Array.isArray(data)) {
    return data.reduce((total, part) => total + part.length, 0);
  }

  return data.byteLength;
};

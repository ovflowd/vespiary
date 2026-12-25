import {
  SESSION_WINDOW_MAX_MINUTES,
  WEEKLY_WINDOW_MIN_MINUTES,
} from '../constants.mjs';
import { epochSeconds, percent } from '../usage-window-values.mjs';

/** @import { ObservedWindow, UsageWindow } from '../types.d.ts' */

/**
 * Which window a Codex slot is, by its length: up to a day is the session
 * window, about a week the weekly one. Without a length, the primary slot is
 * the session and the secondary the week, as Codex fills them.
 *
 * @param {'primary' | 'secondary'} slot - The slot
 * @param {number | null} minutes - The window's length
 * @returns {string} The window's kind
 */
const codexKind = (slot, minutes) => {
  if (minutes === null) {
    return slot === 'primary' ? 'session' : 'weekly';
  }

  if (minutes <= SESSION_WINDOW_MAX_MINUTES) {
    return 'session';
  }

  return minutes >= WEEKLY_WINDOW_MIN_MINUTES ? 'weekly' : slot;
};

/**
 * One slot of a Codex `rate_limits` snapshot: `used_percent` (0-100),
 * `window_minutes`, and `resets_at` in epoch seconds or, from older CLIs,
 * `resets_in_seconds` counted from when it was written.
 *
 * @param {'primary' | 'secondary'} slot - The slot
 * @param {Record<string, any>} value - Its fields
 * @param {number} observedAt - When the snapshot was written
 * @returns {UsageWindow | null} The window, or null without a percentage
 */
const codexWindow = (slot, value, observedAt) => {
  const usedPercent = percent(value.used_percent, 1);
  if (usedPercent === null) {
    return null;
  }

  const minutes = Number(value.window_minutes);
  const windowMinutes =
    typeof value.window_minutes !== 'boolean' &&
    Number.isInteger(minutes) &&
    minutes > 0
      ? minutes
      : null;
  const resetsIn = Number(value.resets_in_seconds ?? Number.NaN);
  const resetsAt =
    epochSeconds(value.resets_at) ??
    (typeof value.resets_in_seconds !== 'boolean' &&
    Number.isFinite(resetsIn) &&
    resetsIn >= 0
      ? observedAt + Math.round(resetsIn * 1000)
      : null);

  return {
    kind: codexKind(slot, windowMinutes),
    usedPercent,
    resetsAt,
    windowMinutes,
  };
};

/**
 * The windows of a Codex `rate_limits` snapshot (codex-rs
 * `RateLimitSnapshot`), whose slots are `primary` and `secondary`.
 *
 * @param {unknown} rateLimits - The snapshot
 * @param {number} observedAt - When it was written
 * @returns {UsageWindow[]} The windows it holds
 */
export const codexRateLimitWindows = (rateLimits, observedAt) => {
  if (!rateLimits || typeof rateLimits !== 'object') {
    return [];
  }

  const snapshot = /** @type {Record<string, any>} */ (rateLimits);
  /** @type {UsageWindow[]} */
  const windows = [];
  for (const slot of /** @type {const} */ (['primary', 'secondary'])) {
    const value = snapshot[slot];
    const window =
      value && typeof value === 'object'
        ? codexWindow(slot, value, observedAt)
        : null;
    if (window) {
      windows.push(window);
    }
  }

  return windows;
};

/**
 * The windows of one session log line, when it is a `token_count` event that
 * carries `rate_limits`.
 *
 * @param {string} line - One line of a session log
 * @param {number} fallbackAt - When the line was written, if it has no
 * timestamp
 * @returns {ObservedWindow[]} Its windows, stamped with the line's time
 */
export const rolloutLineWindows = (line, fallbackAt) => {
  if (!line.includes('"rate_limits"')) {
    return [];
  }

  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }

  const payload = entry?.payload;
  if (entry?.type !== 'event_msg' || payload?.type !== 'token_count') {
    return [];
  }

  const stamped = Date.parse(String(entry.timestamp));
  const observedAt = Number.isFinite(stamped) ? stamped : fallbackAt;

  return codexRateLimitWindows(payload.rate_limits, observedAt).map(window => ({
    ...window,
    observedAt,
  }));
};

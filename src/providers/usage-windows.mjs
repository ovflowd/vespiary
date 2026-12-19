/**
 * Usage windows (the rolling 5-hour session and the weekly limit of a
 * subscription) as the provider CLIs report them on their own: Claude Code's
 * `rate_limit_event` in its stream-json output and the `rate_limits` of its
 * status line input, and the `rate_limits` of Codex's `token_count` events in
 * the session logs it writes under CODEX_HOME. Nothing here asks a provider:
 * the windows come only from what a run already printed or wrote.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { readTail } from '#core/fs.mjs';

import {
  CLAUDE_OVERAGE_ALLOWED,
  CLAUDE_WINDOW_KINDS,
  CODEX_SESSIONS_DIR,
  CODEX_WINDOW_SCAN,
  SAME_RESET_MS,
  SESSION_WINDOW_MAX_MINUTES,
  USAGE_WINDOW_FULL_PERCENT,
  WEEKLY_WINDOW_MIN_MINUTES,
} from './constants.mjs';

/**
 * @import {
 *   ObservedWindow,
 *   ProviderAdapter,
 *   UsageWindow,
 * } from './types.d.ts'
 */

/**
 * A percentage as a CLI reported it, kept to two decimals.
 *
 * @param {unknown} value - The reported value
 * @param {number} scale - What to multiply it by (100 for a 0-1 fraction)
 * @returns {number | null} The percentage, or null when absent or malformed
 */
const percent = (value, scale) => {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const number = Number(value) * scale;

  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 100) / 100
    : null;
};

/**
 * An epoch in seconds as ms.
 *
 * @param {unknown} value - The reported epoch
 * @returns {number | null} The instant, or null when absent or malformed
 */
const epochSeconds = value => {
  const number = Number(value);

  return value !== null && Number.isFinite(number) && number > 0
    ? Math.round(number * 1000)
    : null;
};

/**
 * The window one Claude Code `rate_limit_event` describes (the Agent SDK's
 * `SDKRateLimitInfo`): `rateLimitType` names it, `utilization` is a 0-1
 * fraction and `resetsAt` epoch seconds. The event describes only the window
 * that limits now, so each event updates one window. A refused window without
 * a utilization is full, unless overage (paid extra usage) still lets requests
 * through; overage itself is no limit and is skipped.
 *
 * @param {Record<string, any>} info - The event's `rate_limit_info`
 * @returns {UsageWindow | null} The window, or null when it names none
 */
export const claudeRateLimitWindow = info => {
  const known = CLAUDE_WINDOW_KINDS[String(info.rateLimitType)];
  if (!known) {
    return null;
  }

  const refused =
    info.status === 'rejected' &&
    !CLAUDE_OVERAGE_ALLOWED.has(String(info.overageStatus));
  const used = percent(info.utilization, 100) ?? (refused ? 100 : null);

  return {
    kind: known.kind,
    usedPercent: used,
    resetsAt: epochSeconds(info.resetsAt),
    windowMinutes: known.minutes,
  };
};

/**
 * The windows of Claude Code's status line input (`rate_limits.five_hour` and
 * `rate_limits.seven_day`, with `used_percentage` and `resets_at` in epoch
 * seconds).
 *
 * @param {unknown} rateLimits - The input's `rate_limits`
 * @returns {UsageWindow[]} The windows it holds
 */
export const claudeStatusLineWindows = rateLimits => {
  if (!rateLimits || typeof rateLimits !== 'object') {
    return [];
  }

  /** @type {UsageWindow[]} */
  const windows = [];
  for (const [name, value] of Object.entries(rateLimits)) {
    const known = CLAUDE_WINDOW_KINDS[name];
    if (!known || !value || typeof value !== 'object') {
      continue;
    }

    windows.push({
      kind: known.kind,
      usedPercent: percent(value.used_percentage, 1),
      resetsAt: epochSeconds(value.resets_at),
      windowMinutes: known.minutes,
    });
  }

  return windows;
};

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
    Number.isInteger(minutes) && minutes > 0 ? minutes : null;
  const resetsIn = Number(value.resets_in_seconds);
  const resetsAt =
    epochSeconds(value.resets_at) ??
    (Number.isFinite(resetsIn) && resetsIn >= 0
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
 * The entries of a directory, newest name first; empty when it is missing or
 * unreadable (a job's account home may be closed to the daemon).
 *
 * @param {string} dir - The directory
 * @returns {Promise<string[]>} The names
 */
const namesNewestFirst = async dir => {
  try {
    const names = await readdir(dir);

    return names.toSorted().toReversed();
  } catch {
    return [];
  }
};

/**
 * The newest day folders of Codex's `sessions/YYYY/MM/DD` tree.
 *
 * @param {string} root - The sessions folder
 * @param {number} limit - How many days to return
 * @returns {Promise<string[]>} Their paths, newest first
 */
const newestDays = async (root, limit) => {
  /** @type {string[]} */
  let level = [root];
  for (let depth = 0; depth < 3; depth += 1) {
    /** @type {string[]} */
    const next = [];
    for (const dir of level) {
      const names = await namesNewestFirst(dir);
      next.push(...names.map(name => join(dir, name)));
      if (next.length >= limit) {
        break;
      }
    }

    level = next;
  }

  return level.slice(0, limit);
};

/**
 * The session log written to last among the newest days.
 *
 * @param {string} root - The sessions folder
 * @returns {Promise<{ path: string, mtime: number } | null>} The file and when
 * it changed, or null when there is none
 */
const newestRollout = async root => {
  const days = await newestDays(root, CODEX_WINDOW_SCAN.days);
  /** @type {{ path: string, mtime: number } | null} */
  let newest = null;
  for (const day of days) {
    const names = await namesNewestFirst(day);
    for (const name of names
      .filter(file => file.startsWith('rollout-') && file.endsWith('.jsonl'))
      .slice(0, CODEX_WINDOW_SCAN.files)) {
      const path = join(day, name);
      try {
        const info = await stat(path);
        if (!newest || info.mtimeMs > newest.mtime) {
          newest = { path, mtime: info.mtimeMs };
        }
      } catch {
        // Removed since it was listed.
      }
    }
  }

  return newest;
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
const rolloutLineWindows = (line, fallbackAt) => {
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

/**
 * The newest usage windows Codex wrote to its session logs under a CODEX_HOME
 * (`sessions/YYYY/MM/DD/rollout-*.jsonl`, the `rate_limits` of its last
 * `token_count` event). Only the end of the most recently written log is read.
 *
 * @param {string} codexHome - The CODEX_HOME
 * @returns {Promise<ObservedWindow[]>} The windows, empty when there are none
 */
export const readCodexWindows = async codexHome => {
  const newest = await newestRollout(join(codexHome, CODEX_SESSIONS_DIR));
  if (!newest) {
    return [];
  }

  const { text } = await readTail(newest.path, 0, {
    maxBytes: CODEX_WINDOW_SCAN.bytes,
  });
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const windows = rolloutLineWindows(lines[index] ?? '', newest.mtime);
    if (windows.length > 0) {
      return windows;
    }
  }

  return [];
};

/**
 * Stamps windows a run reported with when it reported them.
 *
 * @param {UsageWindow[]} windows - The windows
 * @param {number} observedAt - When
 * @returns {ObservedWindow[]} The stamped windows
 */
export const observed = (windows, observedAt) =>
  windows.map(window => ({ ...window, observedAt }));

/**
 * @param {ObservedWindow} window - Possibly merged reading
 * @returns {number} Start of the reset tolerance interval
 */
const anchor = ({ originalResetAt, resetsAt }) =>
  originalResetAt !== undefined &&
  resetsAt !== null &&
  originalResetAt <= resetsAt &&
  resetsAt - originalResetAt <= SAME_RESET_MS
    ? originalResetAt
    : (resetsAt ?? 0);

/**
 * Combine readings without moving the tolerance interval on each refresh.
 * @param {ObservedWindow} prior - First period in reset order
 * @param {ObservedWindow} next - Reading within that period
 * @returns {ObservedWindow} Fullest reading with the latest reset
 */
const mergePeriod = (prior, next) => {
  const difference = (next.usedPercent ?? -1) - (prior.usedPercent ?? -1);
  const fullest =
    difference > 0 || (difference === 0 && next.observedAt >= prior.observedAt)
      ? next
      : prior;
  if (prior.resetsAt === null) {
    return fullest;
  }
  const resetsAt = Math.max(prior.resetsAt, next.resetsAt ?? 0);
  const originalResetAt = anchor(prior);
  return {
    ...fullest,
    resetsAt,
    ...(resetsAt > originalResetAt ? { originalResetAt } : {}),
  };
};

/**
 * Passive events may omit the percentage or reset. Fill in missing details
 * only for the matching period and ignore stale updates to that period.
 * @param {ObservedWindow[]} current - Known periods
 * @param {ObservedWindow[]} incoming - Run observations
 * @returns {ObservedWindow[]} Observations ready for period merging
 */
const passiveWindows = (current, incoming) => {
  let windows = current;
  for (const window of incoming) {
    if (
      window.resetsAt !== null &&
      window.resetsAt <= window.observedAt &&
      windows.some(w => w.kind === window.kind)
    ) {
      continue;
    }
    windows = windows.filter(
      prior =>
        prior.kind !== window.kind ||
        prior.resetsAt === null ||
        prior.resetsAt > window.observedAt
    );
    const known = windows.findLast(
      w =>
        w.kind === window.kind &&
        (window.resetsAt === null ||
          (w.resetsAt !== null &&
            Math.abs(anchor(w) - window.resetsAt) <= SAME_RESET_MS))
    );
    if (known && known.observedAt > window.observedAt) {
      continue;
    }
    windows = windows.filter(prior => {
      if (prior.kind !== window.kind || prior.observedAt > window.observedAt) {
        return true;
      }
      // Real observations supersede clipped reports and undated estimates.
      if (
        prior.resetClamped ||
        (prior.resetsAt === null && window.resetsAt === null)
      ) {
        return false;
      }
      return (
        known !== undefined ||
        window.usedPercent !== null ||
        (prior.usedPercent ?? 0) >= USAGE_WINDOW_FULL_PERCENT
      );
    });
    windows.push({
      ...window,
      resetsAt: window.resetsAt ?? known?.resetsAt ?? null,
      usedPercent: window.usedPercent ?? known?.usedPercent ?? null,
    });
  }
  return windows;
};

/**
 * Keep active limits and up to two informational periods per kind.
 * @param {ObservedWindow[]} current - What is known
 * @param {ObservedWindow[]} incoming - New observations
 * @param {boolean} [direct] - Measurements from a provider endpoint
 * @returns {ObservedWindow[]} Merged windows, by kind
 */
export const newestWindows = (current, incoming, direct = false) => {
  const windows = direct
    ? [...current, ...incoming]
    : passiveWindows(current, incoming);
  /** @type {ObservedWindow[]} */
  const result = [];
  for (const group of Map.groupBy(windows, w => w.kind).values()) {
    /** @type {ObservedWindow[]} */
    const periods = [];
    for (const window of group.toSorted((a, b) => anchor(a) - anchor(b))) {
      const prior = periods.at(-1);
      if (
        !prior ||
        (prior.resetsAt === null) !== (window.resetsAt === null) ||
        (window.resetsAt ?? 0) - anchor(prior) > SAME_RESET_MS
      ) {
        periods.push(window);
      } else {
        periods[periods.length - 1] = mergePeriod(prior, window);
      }
    }

    // For equally full informational periods the later reset covers both.
    const ranked = periods.toSorted(
      (a, b) =>
        (b.usedPercent ?? -1) - (a.usedPercent ?? -1) || anchor(b) - anchor(a)
    );
    const [first, second] = ranked;
    for (const period of periods) {
      if (
        period === first ||
        (period === second && second.usedPercent !== first.usedPercent) ||
        (period.usedPercent ?? 0) >= USAGE_WINDOW_FULL_PERCENT
      ) {
        result.push(period);
      }
    }
  }
  return result.toSorted((a, b) => a.kind.localeCompare(b.kind));
};

/**
 * The usage windows a CLI wrote to its own files, for CLIs that keep them out
 * of their stream; empty when it writes none or they cannot be read.
 *
 * @param {Pick<ProviderAdapter, 'readUsageWindows'> | null} adapter - The
 * provider, if known
 * @param {Record<string, string>} env - The run's environment
 * @returns {Promise<ObservedWindow[]>} The windows
 */
export const readWrittenWindows = async (adapter, env) => {
  if (!adapter?.readUsageWindows) {
    return [];
  }

  try {
    const windows = await adapter.readUsageWindows(env);

    return windows;
  } catch {
    return [];
  }
};

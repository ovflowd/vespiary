import { CLAUDE_OVERAGE_ALLOWED, CLAUDE_WINDOW_KINDS } from '../constants.mjs';
import { epochSeconds, percent } from '../usage-window-values.mjs';

/** @import { UsageWindow } from '../types.d.ts' */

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
  const name = String(info.rateLimitType);
  if (!Object.hasOwn(CLAUDE_WINDOW_KINDS, name)) {
    return null;
  }

  const known = CLAUDE_WINDOW_KINDS[name];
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
    if (
      !Object.hasOwn(CLAUDE_WINDOW_KINDS, name) ||
      !value ||
      typeof value !== 'object'
    ) {
      continue;
    }

    const known = CLAUDE_WINDOW_KINDS[name];
    windows.push({
      kind: known.kind,
      usedPercent: percent(value.used_percentage, 1),
      resetsAt: epochSeconds(value.resets_at),
      windowMinutes: known.minutes,
    });
  }

  return windows;
};

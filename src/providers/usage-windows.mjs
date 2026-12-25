/**
 * Usage windows (the rolling 5-hour session and the weekly limit of a
 * subscription) as the provider CLIs report them on their own: Claude Code's
 * `rate_limit_event` in its stream-json output and the `rate_limits` of its
 * status line input, and the `rate_limits` of Codex's `token_count` events in
 * the session logs it writes under CODEX_HOME. Nothing here asks a provider:
 * the windows come only from what a run already printed or wrote.
 */

import { SAME_RESET_MS } from './constants.mjs';

export {
  claudeRateLimitWindow,
  claudeStatusLineWindows,
} from './claude/usage-windows.mjs';
export { findCodexRollout, readCodexWindows } from './codex/rollouts.mjs';
export {
  codexRateLimitWindows,
  rolloutLineWindows,
} from './codex/usage-windows.mjs';

/**
 * @import {
 *   ObservedWindow,
 *   ProviderAdapter,
 *   UsageWindow,
 * } from './types.d.ts'
 */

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
 * A newer observation of a known window. One without a percentage (a Claude
 * event that names the window but not how full it is) keeps the known
 * percentage while it describes the same window, so it does not erase it.
 *
 * @param {ObservedWindow} known - The known observation
 * @param {ObservedWindow} next - The newer one
 * @returns {ObservedWindow} What to keep
 */
const mergeWindow = (known, next) => {
  const sameWindow =
    next.resetsAt === null ||
    (known.resetsAt !== null &&
      Math.abs(next.resetsAt - known.resetsAt) < SAME_RESET_MS);
  if (next.usedPercent !== null || known.usedPercent === null || !sameWindow) {
    return next;
  }

  return {
    ...next,
    usedPercent: known.usedPercent,
    resetsAt: next.resetsAt ?? known.resetsAt,
  };
};

/**
 * Keeps the newest observation of each window kind.
 *
 * @param {ObservedWindow[]} current - What is known
 * @param {ObservedWindow[]} incoming - New observations
 * @returns {ObservedWindow[]} One window per kind, by kind
 */
export const newestWindows = (current, incoming) => {
  /** @type {Map<string, ObservedWindow>} */
  const byKind = new Map();
  for (const window of [...current, ...incoming]) {
    const known = byKind.get(window.kind);
    if (!known) {
      byKind.set(window.kind, window);
    } else if (window.observedAt >= known.observedAt) {
      byKind.set(window.kind, mergeWindow(known, window));
    }
  }

  return [...byKind.values()].toSorted((a, b) => a.kind.localeCompare(b.kind));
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

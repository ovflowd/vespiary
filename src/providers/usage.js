import { usageEntry } from "./shared.js";

/** @import { UsageEntry, UsageReport } from './types.js' */

/**
 * Sums a run's usage reports into one entry per model. Partial reports with the same `id` count once (the last one
 * wins: Claude repeats a message's usage on every content block); once a `total` report arrives it replaces every
 * partial, and a later total replaces an earlier one.
 */
export function createUsageAccumulator() {
  /** @type {Map<string, UsageEntry[]>} */
  const partials = new Map();
  /** @type {UsageEntry[] | null} */
  let total = null;
  let anonymous = 0;

  return {
    /** @param {UsageReport | undefined} report */
    add(report) {
      if (!report) return;
      if (report.scope === "total") {
        total = report.entries.map(usageEntry);
        return;
      }
      const key = report.id ?? `#${anonymous++}`;
      partials.set(key, report.entries.map(usageEntry));
    },

    /** @returns {UsageEntry[]} one entry per model, models in first-seen order */
    result() {
      return sumByModel(total ?? [...partials.values()].flat());
    },

    get empty() {
      return total === null && partials.size === 0;
    },
  };
}

/**
 * @param {UsageEntry[]} entries
 * @returns {UsageEntry[]}
 */
export function sumByModel(entries) {
  /** @type {Map<string | null, UsageEntry>} */
  const byModel = new Map();
  for (const entry of entries) {
    const current = byModel.get(entry.model);
    if (!current) {
      byModel.set(entry.model, { ...entry });
      continue;
    }
    current.inputTokens += entry.inputTokens;
    current.outputTokens += entry.outputTokens;
    current.cacheReadTokens += entry.cacheReadTokens;
    current.cacheWriteTokens += entry.cacheWriteTokens;
    current.reasoningTokens += entry.reasoningTokens;
    current.costUsd =
      current.costUsd === null && entry.costUsd === null ? null : (current.costUsd ?? 0) + (entry.costUsd ?? 0);
  }
  return [...byModel.values()];
}

const COUNTS = /** @type {const} */ ([
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
]);

/**
 * What a run added to a session whose usage reports are cumulative (`ProviderAdapter.sessionUsage`): `current` minus
 * the `baseline` recorded after the previous run, per model. A model whose figures went down (a CLI that restarted the
 * session's totals at zero) counts in full.
 * @param {UsageEntry[]} baseline
 * @param {UsageEntry[]} current
 * @returns {UsageEntry[]} one entry per model with spend, models in `current` order
 */
export function usageSince(baseline, current) {
  const before = new Map(sumByModel(baseline).map((entry) => [entry.model, entry]));
  /** @type {UsageEntry[]} */
  const out = [];
  for (const entry of sumByModel(current)) {
    const previous = before.get(entry.model);
    const reset =
      !previous ||
      COUNTS.some((field) => entry[field] < previous[field]) ||
      (entry.costUsd ?? 0) < (previous.costUsd ?? 0);
    const delta = reset
      ? entry
      : usageEntry({
          model: entry.model,
          ...Object.fromEntries(COUNTS.map((field) => [field, entry[field] - previous[field]])),
          costUsd: entry.costUsd === null ? null : entry.costUsd - (previous.costUsd ?? 0),
        });
    if (COUNTS.some((field) => delta[field] > 0) || (delta.costUsd ?? 0) > 0) out.push(delta);
  }
  return out;
}

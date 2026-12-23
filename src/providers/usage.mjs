import { usageEntry } from './utils.mjs';

/** @import { UsageEntry, UsageReport } from './types.d.ts' */

const COUNTS = /** @type {const} */ ([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
]);

/**
 * Sums a run's usage reports into one entry per model. Partial reports with
 * the same `id` count once (the last one wins: Claude repeats a message's
 * usage on every content block); once a `total` report arrives it replaces
 * every partial, and a later total replaces an earlier one.
 *
 * @returns
 * {{ add: (report: UsageReport | undefined) => void, result: () => UsageEntry[], readonly empty: boolean }}
 * The accumulator
 */
export const createUsageAccumulator = () => {
  /** @type {Map<string, UsageEntry[]>} */
  const partials = new Map();
  /** @type {UsageEntry[] | null} */
  let total = null;
  let anonymous = 0;

  return {
    /**
     * Adds one parsed event's usage report.
     *
     * @param {UsageReport | undefined} report - The report, if the event had
     * one
     */
    add(report) {
      if (!report) {
        return;
      }

      if (report.scope === 'total') {
        total = report.entries.map(usageEntry);

        return;
      }

      const key = report.id ?? `#${anonymous++}`;
      partials.set(key, report.entries.map(usageEntry));
    },

    /**
     * The run's spend so far.
     *
     * @returns {UsageEntry[]} One entry per model, models in first-seen order
     */
    result() {
      return sumByModel(total ?? [...partials.values()].flat());
    },

    /**
     * Whether no report has arrived yet.
     *
     * @returns {boolean} True before the first report
     */
    get empty() {
      return total === null && partials.size === 0;
    },
  };
};

/**
 * Adds two costs, keeping "not reported" when neither side reported one.
 *
 * @param {number | null} left - One cost
 * @param {number | null} right - The other cost
 * @returns {number | null} The sum, or null when both are null
 */
const addCosts = (left, right) =>
  left === null && right === null ? null : (left ?? 0) + (right ?? 0);

/**
 * Sums usage entries per model.
 *
 * @param {UsageEntry[]} entries - Entries in report order
 * @returns {UsageEntry[]} One entry per model, models in first-seen order
 */
const sumByModel = entries => {
  /** @type {Map<string | null, UsageEntry>} */
  const byModel = new Map();
  for (const entry of entries) {
    const current = byModel.get(entry.model);
    if (!current) {
      byModel.set(entry.model, { ...entry });
      continue;
    }

    for (const field of COUNTS) {
      current[field] += entry[field];
    }

    current.costUsd = addCosts(current.costUsd, entry.costUsd);
  }

  return [...byModel.values()];
};

/**
 * The model that did the work of a run. The helpers of a CLI report models of
 * their own but write less, and an error it writes itself has no output.
 *
 * @param {Pick<UsageEntry, 'model' | 'outputTokens'>[]} entries - Its usage
 * @returns {string | null} Null when no model wrote anything
 */
export const mainModel = entries => {
  const [main] = entries
    .filter(entry => entry.model && entry.outputTokens > 0)
    .toSorted((a, b) => b.outputTokens - a.outputTokens);

  return main?.model ?? null;
};

/**
 * Whether a model's cumulative figures went down, which means the CLI
 * restarted the session's totals.
 *
 * @param {UsageEntry} entry - The latest cumulative entry
 * @param {UsageEntry} previous - The entry recorded after the previous run
 * @returns {boolean} True when any figure decreased
 */
const wentDown = (entry, previous) =>
  COUNTS.some(field => entry[field] < previous[field]) ||
  (entry.costUsd ?? 0) < (previous.costUsd ?? 0);

/**
 * The difference between two cumulative entries of the same model.
 *
 * @param {UsageEntry} entry - The latest cumulative entry
 * @param {UsageEntry} previous - The entry recorded after the previous run
 * @returns {UsageEntry} What was spent in between
 */
const difference = (entry, previous) =>
  usageEntry({
    model: entry.model,
    ...Object.fromEntries(
      COUNTS.map(field => [field, entry[field] - previous[field]])
    ),
    costUsd:
      entry.costUsd === null ? null : entry.costUsd - (previous.costUsd ?? 0),
  });

/**
 * Whether an entry records any spend.
 *
 * @param {UsageEntry} entry - The entry to check
 * @returns {boolean} True when a count or the cost is positive
 */
const hasSpend = entry =>
  COUNTS.some(field => entry[field] > 0) || (entry.costUsd ?? 0) > 0;

/**
 * What a run added to a session whose usage reports are cumulative
 * (`ProviderAdapter.sessionUsage`): `current` minus the `baseline` recorded
 * after the previous run, per model. A model whose figures went down (a CLI
 * that restarted the session's totals at zero) counts in full.
 *
 * @param {UsageEntry[]} baseline - The session's totals after the previous run
 * @param {UsageEntry[]} current - The session's totals after this run
 * @returns {UsageEntry[]} One entry per model with spend, models in `current`
 * order
 */
export const usageSince = (baseline, current) => {
  const before = new Map(
    sumByModel(baseline).map(entry => [entry.model, entry])
  );

  return sumByModel(current)
    .map(entry => {
      const previous = before.get(entry.model);

      return !previous || wentDown(entry, previous)
        ? entry
        : difference(entry, previous);
    })
    .filter(hasSpend);
};

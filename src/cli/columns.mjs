/** @import { Column } from './types.d.ts' */

/**
 * A sample's CPU use, treating a missing value as 0.
 *
 * @param {any} row - The sample
 * @returns {string} The percentage
 */
const cpuCell = row => `${Number(row.cpuPct ?? 0).toFixed(1)}%`;

/**
 * A cost in dollars with four decimals.
 *
 * @param {any} row - The usage row
 * @returns {string} The cost, or `-` when unknown
 */
const costCell = row =>
  row.costUsd === null || row.costUsd === undefined
    ? '-'
    : Number(row.costUsd).toFixed(4);

/** Resource samples of a job or the orchestrator over time. */
export const SAMPLE_COLUMNS = Object.freeze(
  /** @type {Column[]} */ ([
    { key: 'at', format: 'time' },
    { key: 'cpuPct', label: 'cpu', get: cpuCell, align: 'right' },
    { key: 'rssBytes', label: 'memory', format: 'bytes', align: 'right' },
    { key: 'diskBytes', label: 'disk', format: 'bytes', align: 'right' },
  ])
);

/** Token usage and cost, grouped by model, provider or period. */
export const USAGE_COLUMNS = Object.freeze(
  /** @type {Column[]} */ ([
    { key: 'key', label: 'group' },
    { key: 'inputTokens', label: 'input', align: 'right' },
    { key: 'outputTokens', label: 'output', align: 'right' },
    { key: 'cacheReadTokens', label: 'cache read', align: 'right' },
    { key: 'cacheWriteTokens', label: 'cache write', align: 'right' },
    { key: 'reasoningTokens', label: 'reasoning', align: 'right' },
    { key: 'costUsd', label: 'cost $', align: 'right', get: costCell },
  ])
);

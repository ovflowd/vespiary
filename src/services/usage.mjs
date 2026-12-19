import { z } from 'zod';

import { effort } from '#config/effort.mjs';
import { DAY_MS, ID_PREFIX } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { USAGE_GROUPS } from './constants.mjs';
import {
  bindOperations,
  jobInProjects,
  parseInput,
  whereClause,
} from './utils.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   ServiceDeps,
 *   UsageGroup,
 *   UsageQuery,
 *   UsageService,
 *   UsageTotals,
 * } from './types.d.ts'
 */

const tokens = z.number().int().min(0).default(0);

export const usageSchema = z.strictObject({
  /**
   * Idempotency key: a record whose key was already stored is dropped, so a
   * retried or replayed report counts once.
   */
  key: z
    .string()
    .regex(/^[\w:.-]{1,160}$/)
    .optional(),
  jobId: z.string().min(1).nullable().optional(),
  nodeId: z.string().min(1).optional(),
  provider: z.string().min(1).max(64),
  accountId: z.string().min(1).nullable().optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  effort,
  role: z.enum(['orchestrator', 'swarm']),
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  reasoningTokens: tokens,
  costUsd: z.number().min(0).nullable().optional(),
  at: z.number().int().optional(),
});

/** @type {Record<Exclude<UsageGroup, 'day'>, string>} */
const GROUP_COLUMNS = {
  provider: 'provider',
  account: 'account_id',
  model: 'model',
  effort: 'effort',
  job: 'job_id',
  node: 'node_id',
  role: 'role',
};

const SUMS = `SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(reasoning_tokens) AS reasoning_tokens, SUM(cost_usd) AS cost_usd, COUNT(*) AS records`;

/**
 * Maps a row of sums.
 *
 * @param {Row | undefined} row - The sums, absent when nothing matched
 * @param {string | null} key - The group the sums belong to
 * @returns {UsageTotals} The totals
 */
const toTotals = (row, key) => ({
  key,
  inputTokens: Number(row?.input_tokens ?? 0),
  outputTokens: Number(row?.output_tokens ?? 0),
  cacheReadTokens: Number(row?.cache_read_tokens ?? 0),
  cacheWriteTokens: Number(row?.cache_write_tokens ?? 0),
  reasoningTokens: Number(row?.reasoning_tokens ?? 0),
  costUsd: Number(row?.cost_usd ?? 0),
  records: Number(row?.records ?? 0),
});

/**
 * The key of a group row: a UTC date (YYYY-MM-DD) for `day` buckets.
 *
 * @param {UsageGroup} by - The grouping
 * @param {unknown} value - The group column of the row
 * @returns {string | null} The key
 */
const groupKey = (by, value) => {
  if (by === 'day') {
    return new Date(Math.floor(Number(value)) * DAY_MS)
      .toISOString()
      .slice(0, 10);
  }

  return value === null || value === undefined ? null : String(value);
};

/**
 * The WHERE clause of a usage query.
 *
 * @param {UsageQuery} query - The time window, job and projects
 * @returns {{ where: string, params: SqlValue[] }}
 * The clause and its parameters
 */
const usageWhere = query =>
  whereClause([
    ['at >= ?', query.since ?? 0],
    query.until !== undefined && ['at < ?', query.until],
    query.jobId && ['job_id = ?', query.jobId],
    jobInProjects('job_id', query.projectIds),
  ]);

/**
 * Records the tokens and cost of one model call or run.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @param {z.input<typeof usageSchema>} input - The usage
 * @returns {Promise<string>} The usage row id
 */
const record = async ({ store, clock, nodeId }, input) => {
  const data = parseInput(usageSchema, input, 'usage');
  const id = data.key
    ? `${ID_PREFIX.usage}_key_${data.key}`
    : newId(ID_PREFIX.usage);

  await store.run(
    `INSERT INTO usage (id, job_id, node_id, provider, account_id, model, effort, role, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [
      id,
      data.jobId ?? null,
      data.nodeId ?? nodeId,
      data.provider,
      data.accountId ?? null,
      data.model ?? null,
      data.effort ?? null,
      data.role,
      data.inputTokens,
      data.outputTokens,
      data.cacheReadTokens,
      data.cacheWriteTokens,
      data.reasoningTokens,
      data.costUsd ?? null,
      data.at ?? clock.now(),
    ]
  );

  return id;
};

/**
 * Totals grouped by provider, account, model, job, UTC day, node or role.
 *
 * @param {ServiceDeps} deps - The store
 * @param {UsageQuery & { by?: UsageGroup }} [query] - The grouping (default
 * provider), the time window and job
 * @returns {Promise<UsageTotals[]>} The totals, by group
 */
const summary = async ({ store }, query = {}) => {
  const by = query.by ?? 'provider';

  if (!USAGE_GROUPS.includes(by)) {
    throw invalid(`usage can be grouped by ${USAGE_GROUPS.join(', ')}`);
  }

  const { where, params } = usageWhere(query);
  // Integer division is portable across sqlite and postgres; the date string
  // is built here, not in SQL.
  const key = by === 'day' ? `(at / ${DAY_MS})` : GROUP_COLUMNS[by];
  const rows = await store.all(
    `SELECT ${key} AS k, ${SUMS} FROM usage ${where} GROUP BY ${key} ORDER BY ${key}`,
    params
  );

  return rows.map(row => toTotals(row, groupKey(by, row.k)));
};

/**
 * Totals over a time window, optionally of one job.
 *
 * @param {ServiceDeps} deps - The store
 * @param {UsageQuery} [query] - The time window and job
 * @returns {Promise<UsageTotals>} The totals
 */
const totals = async ({ store }, query = {}) => {
  const { where, params } = usageWhere(query);
  const row = await store.get(`SELECT ${SUMS} FROM usage ${where}`, params);

  return toTotals(row, null);
};

/**
 * When each model of the given providers last ran on each node.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} providers - The providers, such as `ollama` and `mlx`
 * @returns {Promise<{ nodeId: string, provider: string, model: string, at: number }[]>}
 * The latest use of each model per node
 */
const lastUsed = async ({ store }, providers) => {
  if (providers.length === 0) {
    return [];
  }

  const rows = await store.all(
    `SELECT node_id, provider, model, MAX(at) AS at FROM usage
     WHERE provider IN (${providers.map(() => '?').join(', ')}) AND model IS NOT NULL
     GROUP BY node_id, provider, model`,
    providers
  );

  return rows.map(row => ({
    nodeId: String(row.node_id),
    provider: String(row.provider),
    model: String(row.model),
    at: Number(row.at),
  }));
};

/**
 * Token and cost accounting per provider, account, model, job and node.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @returns The usage service
 */
export const createUsageService = deps =>
  bindOperations(deps, { record, summary, totals, lastUsed });

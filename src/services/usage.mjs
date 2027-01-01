import { hash } from 'node:crypto';

import { z } from 'zod';

import { effort } from '#config/effort.mjs';
import { DAY_MS, ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { forUpdate, sqlList, whereClause } from '#store/sql.mjs';

import {
  ACTIVE_STATES,
  USAGE_AT_MAX,
  USAGE_COST_MAX_USD,
  USAGE_GROUPS,
  USAGE_TOKENS_MAX,
} from './constants.mjs';
import { defaultRuns, noteDefaultRun } from './default-models.mjs';
import { fixUsage } from './fix-usage.mjs';
import { jobInProjects } from './job-search.mjs';
import { findLockedJob } from './queue/rows.mjs';
import { acceptUsage } from './usage-lease.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   ServiceDeps,
 *   UsageGroup,
 *   UsageQuery,
 *   UsageService,
 *   UsageTotals,
 *   BoundOperations,
 * } from './types.d.ts'
 */

// Cut, not refused: a refusal would keep a node sending the same report, or
// drop the others of its batch.
const tokens = z
  .number()
  .int()
  .min(0)
  .default(0)
  .transform(count => Math.min(count, USAGE_TOKENS_MAX));

const usageFields = {
  fix: fixUsage.optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  reasoningTokens: tokens,
  costUsd: z
    .number()
    .min(0)
    .transform(cost => Math.min(cost, USAGE_COST_MAX_USD))
    .nullable()
    .optional(),
};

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
  effort,
  role: z.enum(['orchestrator', 'swarm']),
  ...usageFields,
  snapshot: z
    .strictObject({
      leaseToken: z.string().min(1).max(200).optional(),
      final: z.boolean().optional(),
      attempt: z.string().regex(/^[\w.-]{1,80}$/),
      entries: z.array(z.strictObject(usageFields)).min(1).max(1000),
    })
    .optional(),
  at: z.number().int().optional(),
});

/** @type {Record<Exclude<UsageGroup, 'day'|'fix'>, string>} */
const GROUP_COLUMNS = {
  provider: 'provider',
  account: 'account_id',
  model: 'model',
  effort: 'effort',
  job: 'job_id',
  node: 'node_id',
  role: 'role',
};

// Standard short-context USD per million tokens, with the short cache TTL.
// https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
// https://docs.grok.com/developers/pricing
// SQLite compares the model of each row with every price in the list, so the
// list is first cut to the models that were used.
const PRICED_USAGE = `WITH prices(model_id, prompt, completion, cache_read, cache_write) AS (VALUES
  ('grok-4.7', 2, 6, 0.5, 2),
  ('grok-4.6', 2, 6, 0.5, 2),
  ('grok-4.3', 1.25, 2.5, 0.2, 1.25),
  ('gpt-6.3-astra', 8, 40, 0.4, 10),
  ('gpt-6.2-sol', 2, 10, 0.1, 2.5),
  ('gpt-6.1-terra', 1, 5, 0.05, 1.25),
  ('gpt-5.5', 5, 30, 0.5, 5),
  ('gpt-5.4', 2.5, 15, 0.25, 2.5),
  ('gpt-5.4-mini', 0.75, 4.5, 0.075, 0.75),
  ('gpt-5.3-codex', 1.75, 14, 0.175, 1.75),
  ('gpt-5.2-codex', 1.75, 14, 0.175, 1.75),
  ('gpt-5-codex', 1.25, 10, 0.125, 1.25),
  ('claude-opus-5-5', 4, 20, 0.2, 5),
  ('claude-sonnet-5-5', 2, 10, 0.1, 2.5),
  ('claude-opus-4-8', 5, 25, 0.5, 6.25),
  ('claude-opus-4-7', 5, 25, 0.5, 6.25),
  ('claude-opus-4-6', 5, 25, 0.5, 6.25),
  ('claude-sonnet-4-6', 3, 15, 0.3, 3.75),
  ('claude-sonnet-4-5', 3, 15, 0.3, 3.75),
  ('claude-haiku-4-5', 1, 5, 0.1, 1.25)
), used AS MATERIALIZED (
  SELECT * FROM prices WHERE EXISTS (SELECT 1 FROM usage WHERE model = model_id)
), priced AS (
  SELECT u.*,
    CASE WHEN u.provider IN ('codex', 'claude', 'grok', 'copilot')
      AND (a.auth_kind IN ('cli_login', 'oauth_token')
        OR (u.account_id IS NULL AND COALESCE(u.cost_usd, 0) = 0))
      THEN 1 ELSE 0 END AS included, prompt AS price,
    (input_tokens * prompt + output_tokens * completion +
      cache_read_tokens * cache_read + cache_write_tokens * cache_write) / 1000000.0 AS estimate
  FROM usage u LEFT JOIN accounts a ON u.account_id = a.id
  LEFT JOIN used ON u.model = used.model_id
)`;

/**
 * The sums of the priced rows. A sum of counts may pass what an integer holds:
 * SQLite's SUM fails there, where TOTAL goes on in fractions, and postgres
 * widens its own SUM. A cost is cut again here, for rows stored before reports
 * were bounded.
 *
 * @param {ServiceDeps['store']} store - Whose SQL it is
 * @returns {{ sum: string, sums: string }} The aggregate, and the columns
 */
const sumsOf = ({ driver }) => {
  const sum = driver === 'sqlite' ? 'TOTAL' : 'SUM';
  const cost = `CASE WHEN cost_usd > ${USAGE_COST_MAX_USD} THEN ${USAGE_COST_MAX_USD} ELSE cost_usd END`;

  // Stored output includes reasoning across all adapters and historical rows.
  // Expose disjoint categories so callers can add them without double counting.
  const sums = `${sum}(input_tokens) AS input_tokens,
  ${sum}(CASE WHEN output_tokens > reasoning_tokens THEN output_tokens - reasoning_tokens ELSE 0 END) AS output_tokens,
  ${sum}(cache_read_tokens) AS cache_read_tokens, ${sum}(cache_write_tokens) AS cache_write_tokens,
  ${sum}(reasoning_tokens) AS reasoning_tokens, COUNT(*) AS records,
  SUM(${cost}) FILTER (WHERE included = 0) AS cost_usd,
  COUNT(cost_usd) FILTER (WHERE included = 0) AS reported_records,
  SUM(included) AS subscription_records,
  CASE WHEN COUNT(price) FILTER (WHERE included = 1) = SUM(included)
    THEN SUM(estimate) FILTER (WHERE included = 1) END AS estimated_cost_usd`;

  return { sum, sums };
};

/**
 * Maps a row of sums.
 *
 * @param {Row | undefined} row - The sums, absent when nothing matched
 * @param {string | null} key - The group the sums belong to
 * @returns {UsageTotals} The totals
 */
const toTotals = (row = {}, key) => ({
  key,
  inputTokens: Number(row.input_tokens ?? 0),
  outputTokens: Number(row.output_tokens ?? 0),
  cacheReadTokens: Number(row.cache_read_tokens ?? 0),
  cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
  reasoningTokens: Number(row.reasoning_tokens ?? 0),
  costUsd: Number(row.cost_usd ?? 0),
  records: Number(row.records ?? 0),
  reportedRecords: Number(row.reported_records ?? 0),
  subscriptionRecords: Number(row.subscription_records ?? 0),
  estimatedCostUsd:
    row.estimated_cost_usd === null || row.estimated_cost_usd === undefined
      ? null
      : Number(row.estimated_cost_usd),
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
 * The first moment too far ahead to be recent. Reports are no longer dated in
 * the future, but rows stored before may be. It stands still for a day, so that
 * the same question stays the same query.
 *
 * @param {ServiceDeps['clock']} clock - The time now
 * @returns {number} The moment
 */
const farAhead = clock => (Math.floor(clock.now() / DAY_MS) + 2) * DAY_MS;

/**
 * The WHERE clause of a usage query.
 *
 * @param {UsageQuery} query - The time window, job and projects
 * @param {ServiceDeps['clock']} clock - The time now
 * @returns {{ where: string, params: SqlValue[] }}
 * The clause and its parameters
 */
const usageWhere = (query, clock) =>
  whereClause([
    ['at >= ?', query.since ?? 0],
    query.since !== undefined && ['at < ?', farAhead(clock)],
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
const record = async (deps, input) => {
  const data = parseInput(usageSchema, input, 'usage');
  const { snapshot, jobId } = data;
  if (!snapshot) {
    return deps.tx.run(async () => {
      const id = await insert(deps, data);
      await deps.tx.changed('usage');

      return id;
    });
  }

  if (!jobId || !/^[\w.-]{1,100}$/.test(jobId) || data.role !== 'swarm') {
    throw invalid('a usage snapshot requires a swarm job');
  }

  // The final model list may shrink or change order. Replace only this
  // attempt's rows atomically, retaining earlier attempts and other nodes.
  const nodeId = data.nodeId ?? deps.nodeId;
  // A retried job may be back on the same satellite when a delayed final
  // report arrives. Even a reused wrapper id must stay inside its lease.
  const attempt = snapshot.leaseToken
    ? hash('sha256', JSON.stringify([snapshot.leaseToken, snapshot.attempt]))
    : snapshot.attempt;
  const prefix = `${jobId}:${attempt}:`;
  const start = `${ID_PREFIX.usage}_key_${prefix}`;
  // A reading that waited in a node's batch carries its own time.
  const at = data.at ?? deps.clock.now();
  await deps.tx.run(async () => {
    const write = await acceptUsage(deps, { ...data, jobId, nodeId, snapshot });
    if (!write) {
      return;
    }
    await deps.store.run(
      'DELETE FROM usage WHERE job_id = ? AND node_id = ? AND substr(id, 1, ?) = ?',
      [jobId, nodeId, start.length, start]
    );
    for (const [index, entry] of snapshot.entries.entries()) {
      await insert(deps, { ...data, ...entry, key: `${prefix}${index}`, at });
    }
    await deps.tx.changed('usage');
  });

  return `${start}0`;
};

/**
 * Older satellites have no attempt receipt. Hold the job row until its usage
 * is recorded so a concurrent reassignment cannot authorize the old report.
 * @param {ServiceDeps} deps - Primary services
 * @param {z.input<typeof usageSchema>} input - Validated node usage
 * @param {string} nodeId - Authenticated satellite
 * @returns {Promise<string>} The result of recording the report.
 */
const recordFromSatellite = (deps, input, nodeId) => {
  const data = { ...input, nodeId };
  // A node's clock may be ahead. No date is added where there is none: the
  // receipt of a final report is made from what was sent.
  if (data.at !== undefined) {
    data.at = Math.max(0, Math.min(data.at, deps.clock.now()));
  }
  if (!input.jobId || input.snapshot) {
    return record(deps, data);
  }
  return deps.tx.run(async () => {
    const job = await findLockedJob(deps, String(input.jobId));
    if (
      !job ||
      job.lease_node !== nodeId ||
      !ACTIVE_STATES.includes(job.state)
    ) {
      throw conflict(`job ${input.jobId} is not leased by this node`);
    }
    return record(deps, data);
  });
};

/**
 * Locks jobs for the transaction around, without waiting. A busy one fails the
 * transaction as an unavailable database does, so that it is sent again.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} ids - The jobs
 * @returns {Promise<void>}
 */
const holdJobs = async ({ store }, ids) => {
  const lock = forUpdate(store);

  if (lock && ids.length) {
    await store.all(
      `SELECT id FROM jobs WHERE id IN ${sqlList(ids)}${lock} NOWAIT`,
      ids
    );
  }
};

/**
 * Inserts a validated usage row, tolerating a replay of the same key.
 *
 * @param {ServiceDeps} deps - Store and clock
 * @param {z.output<typeof usageSchema>} data - One row
 * @returns {Promise<string>} The row id
 */
const insert = async ({ store, clock, nodeId }, data) => {
  const id = data.key
    ? `${ID_PREFIX.usage}_key_${data.key}`
    : newId(ID_PREFIX.usage);

  const {
    provider,
    accountId,
    effort: level,
  } = data.fix?.provider
    ? { ...data.fix, provider: data.fix.provider, effort: null }
    : data;
  const { target, passed, ms } = data.fix ?? {};
  const jobId = data.jobId ?? null;
  await store.run(
    `INSERT INTO usage (id, job_id, node_id, provider, account_id, model, effort, role, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, at, fix_target,fix_passed,fix_ms,
       task_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       (SELECT task_id FROM jobs WHERE id = ?))
     ON CONFLICT (id) DO NOTHING`,
    [
      id,
      jobId,
      data.nodeId ?? nodeId,
      provider,
      accountId ?? null,
      data.model ?? null,
      level ?? null,
      data.role,
      data.inputTokens,
      data.outputTokens,
      data.cacheReadTokens,
      data.cacheWriteTokens,
      data.reasoningTokens,
      data.costUsd ?? null,
      data.at ?? clock.now(),
      target ?? null,
      passed === undefined ? null : Number(passed),
      ms ?? null,
      jobId,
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
const summary = async ({ store, clock }, query = {}) => {
  const by = query.by ?? 'provider';

  if (!USAGE_GROUPS.includes(by)) {
    throw invalid(`usage can be grouped by ${USAGE_GROUPS.join(', ')}`);
  }

  const { where, params } = usageWhere(query, clock);
  const { sum, sums } = sumsOf(store);
  if (by === 'fix') {
    const rows = await store.all(
      `${PRICED_USAGE}, scoped AS (SELECT * FROM priced ${where})
       SELECT p.name,fix_target,COUNT(fix_passed) AS attempts,SUM(fix_passed) AS passed,${sum}(fix_ms) AS duration_ms,${sums}
       FROM scoped JOIN jobs j ON j.id=scoped.job_id JOIN projects p ON p.id=j.project_id
       WHERE fix_target IS NOT NULL GROUP BY p.name,fix_target ORDER BY p.name,fix_target`,
      params
    );
    return rows.map(row => ({
      ...toTotals(row, `${row.name} / ${row.fix_target}`),
      attempts: Number(row.attempts),
      passed: Number(row.passed),
      durationMs: Number(row.duration_ms),
    }));
  }
  // Integer division is portable across sqlite and postgres; the date string
  // is built here, not in SQL.
  const key = by === 'day' ? `(at / ${DAY_MS})` : GROUP_COLUMNS[by];
  const rows = await store.all(
    `${PRICED_USAGE} SELECT ${key} AS k, ${sums} FROM priced ${where} GROUP BY ${key} ORDER BY ${key}`,
    params
  );

  // A row stored before dates were bounded may name no day at all.
  const dated =
    by === 'day'
      ? rows.filter(row => Number(row.k) * DAY_MS <= USAGE_AT_MAX)
      : rows;

  return dated.map(row => toTotals(row, groupKey(by, row.k)));
};

/**
 * Totals over a time window, optionally of one job.
 *
 * @param {ServiceDeps} deps - The store
 * @param {UsageQuery} [query] - The time window and job
 * @returns {Promise<UsageTotals>} The totals
 */
const totals = async ({ store, clock }, query = {}) => {
  const { where, params } = usageWhere(query, clock);
  const { sums } = sumsOf(store);
  const row = await store.get(
    `${PRICED_USAGE} SELECT ${sums} FROM priced ${where}`,
    params
  );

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
const lastUsed = async ({ store, clock }, providers) => {
  if (providers.length === 0) {
    return [];
  }

  const rows = await store.all(
    `SELECT node_id, provider, model, MAX(at) AS at FROM usage
     WHERE provider IN (${providers.map(() => '?').join(', ')}) AND model IS NOT NULL
       AND at < ?
     GROUP BY node_id, provider, model`,
    [...providers, farAhead(clock)]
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
 * @returns {BoundOperations<{ record: typeof record, recordFromSatellite:
 * typeof recordFromSatellite, holdJobs: typeof holdJobs, summary: typeof
 * summary, totals: typeof totals, lastUsed: typeof lastUsed, defaultRuns: typeof defaultRuns, noteDefaultRun:
 * typeof noteDefaultRun }>} The usage operations bound to these dependencies.
 */
export const createUsageService = deps =>
  bindOperations(deps, {
    record,
    recordFromSatellite,
    holdJobs,
    summary,
    totals,
    lastUsed,
    defaultRuns,
    noteDefaultRun,
  });

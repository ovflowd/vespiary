import { z } from "zod";

import { invalid } from "../core/errors.js";
import { ID_PREFIX, newId } from "../core/ids.js";
import { parseInput } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

const DAY_MS = 86_400_000;
const tokens = z.number().int().min(0).default(0);

export const usageSchema = z.strictObject({
  /** Idempotency key: a record whose key was already stored is dropped, so a retried or replayed report counts once. */
  key: z
    .string()
    .regex(/^[\w:.-]{1,160}$/)
    .optional(),
  jobId: z.string().min(1).nullable().optional(),
  nodeId: z.string().min(1).optional(),
  provider: z.string().min(1).max(64),
  accountId: z.string().min(1).nullable().optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  role: z.enum(["orchestrator", "swarm"]),
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  reasoningTokens: tokens,
  costUsd: z.number().min(0).nullable().optional(),
  at: z.number().int().optional(),
});

export const USAGE_GROUPS = /** @type {const} */ (["provider", "account", "model", "job", "day", "node", "role"]);

/** @type {Record<Exclude<typeof USAGE_GROUPS[number], 'day'>, string>} */
const GROUP_COLUMNS = {
  provider: "provider",
  account: "account_id",
  model: "model",
  job: "job_id",
  node: "node_id",
  role: "role",
};

/**
 * @typedef {object} UsageTotals
 * @property {string | null} key
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} cacheReadTokens
 * @property {number} cacheWriteTokens
 * @property {number} reasoningTokens
 * @property {number} costUsd
 * @property {number} records
 */

const SUMS = `SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(reasoning_tokens) AS reasoning_tokens, SUM(cost_usd) AS cost_usd, COUNT(*) AS records`;

/**
 * @param {any} row
 * @param {string | null} key
 * @returns {UsageTotals}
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

/** @param {ServiceDeps} deps */
export function createUsageService({ store, clock, nodeId }) {
  return {
    /**
     * @param {z.input<typeof usageSchema>} input
     * @returns {Promise<string>} usage row id
     */
    async record(input) {
      const data = parseInput(usageSchema, input, "usage");
      const id = data.key ? `${ID_PREFIX.usage}_key_${data.key}` : newId(ID_PREFIX.usage);
      await store.run(
        `INSERT INTO usage (id, job_id, node_id, provider, account_id, model, role, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          data.jobId ?? null,
          data.nodeId ?? nodeId,
          data.provider,
          data.accountId ?? null,
          data.model ?? null,
          data.role,
          data.inputTokens,
          data.outputTokens,
          data.cacheReadTokens,
          data.cacheWriteTokens,
          data.reasoningTokens,
          data.costUsd ?? null,
          data.at ?? clock.now(),
        ],
      );
      return id;
    },

    /**
     * Grouped totals since a timestamp. `day` buckets are UTC dates (YYYY-MM-DD).
     * @param {{ by?: typeof USAGE_GROUPS[number], since?: number, until?: number, jobId?: string }} [query]
     * @returns {Promise<UsageTotals[]>}
     */
    async summary(query = {}) {
      const by = query.by ?? "provider";
      if (!USAGE_GROUPS.includes(by)) throw invalid(`usage can be grouped by ${USAGE_GROUPS.join(", ")}`);
      /** @type {string[]} */
      const where = ["at >= ?"];
      /** @type {(string | number)[]} */
      const params = [query.since ?? 0];
      if (query.until !== undefined) {
        where.push("at < ?");
        params.push(query.until);
      }
      if (query.jobId) {
        where.push("job_id = ?");
        params.push(query.jobId);
      }
      // Integer division is portable across sqlite and postgres; the date string is built here, not in SQL.
      const keyExpression = by === "day" ? `(at / ${DAY_MS})` : GROUP_COLUMNS[by];
      const rows = await store.all(
        `SELECT ${keyExpression} AS k, ${SUMS} FROM usage WHERE ${where.join(" AND ")} GROUP BY ${keyExpression}
         ORDER BY ${keyExpression}`,
        params,
      );
      return rows.map((row) => {
        if (by === "day") return toTotals(row, new Date(Math.floor(Number(row.k)) * DAY_MS).toISOString().slice(0, 10));
        return toTotals(row, row.k === null || row.k === undefined ? null : String(row.k));
      });
    },

    /**
     * @param {{ since?: number, until?: number, jobId?: string }} [query]
     * @returns {Promise<UsageTotals>}
     */
    async totals(query = {}) {
      /** @type {string[]} */
      const where = ["at >= ?"];
      /** @type {(string | number)[]} */
      const params = [query.since ?? 0];
      if (query.until !== undefined) {
        where.push("at < ?");
        params.push(query.until);
      }
      if (query.jobId) {
        where.push("job_id = ?");
        params.push(query.jobId);
      }
      const row = await store.get(`SELECT ${SUMS} FROM usage WHERE ${where.join(" AND ")}`, params);
      return toTotals(row, null);
    },
  };
}

/** @typedef {ReturnType<typeof createUsageService>} UsageService */

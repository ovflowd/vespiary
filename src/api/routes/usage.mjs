import { z } from 'zod';

import { nodeHealth } from '#cluster/health.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { parseSince } from '#core/time.mjs';
import { newestWindows } from '#providers/usage-windows.mjs';
import { USAGE_GROUPS } from '#services/constants.mjs';
import { boundWindow, codexLimitReports } from '#services/usage-windows.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireRead } from '../auth/guard.mjs';
import { readScope } from '../auth/scope/visibility.mjs';
import { DEFAULT_USAGE_DAYS } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { createPageCache } from '../page-cache.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { PageCache, RouteContext, RouteSpec } from '../types.d.ts' */

/** @typedef {RouteContext & { pages: PageCache }} UsageContext */

/**
 * A `since`/`until` query value: ms, an ISO date or a duration back from now.
 *
 * @param {Clock} clock - The clock durations count back from
 * @param {'since' | 'until'} bound - The query field
 * @returns {z.ZodType<number | undefined>} The schema, resolving to ms
 */
export const timeSchema = (clock, bound) =>
  z
    .string()
    .optional()
    .transform((value, context) => {
      const parsed = parseSince(value, clock.now());

      if (Number.isNaN(parsed)) {
        context.addIssue({
          code: 'custom',
          message: `${bound} must be ms, an ISO date or a duration like 24h / 7d`,
        });

        return z.NEVER;
      }

      return parsed;
    });

/**
 * @typedef {{
 * by: z.ZodDefault<z.ZodEnum<{ [Group in typeof USAGE_GROUPS[number]]: Group }>>,
 * since: ReturnType<typeof timeSchema>,
 * until: ReturnType<typeof timeSchema>
 * }} UsageQueryShape
 */

/**
 * Define the query for `GET /usage`.
 *
 * @param {Clock} clock - The clock
 * @returns {z.ZodObject<UsageQueryShape>}
 * The schema resolves relative times during validation.
 */
export const usageQuery = clock =>
  z.object({
    by: z.enum(USAGE_GROUPS).default('provider'),
    since: timeSchema(clock, 'since'),
    until: timeSchema(clock, 'until'),
  });

/**
 * Usage grouped by provider, account, model or day, with totals; of the
 * caller's projects' jobs only, when it is limited to some. A slow one is
 * answered from memory for a while; `asOf` says from when its numbers are.
 * The projects are read from the database on every request.
 *
 * @param {UsageContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<string>} The rows and totals, as JSON
 */
const getUsage = async (ctx, request, reply) => {
  const query = validate(usageQuery(ctx.clock), request.query, 'query');
  const projectIds = await readScope(ctx.services, authOf(request));
  const sent = /** @type {{ since?: string, until?: string }} */ (
    request.query
  );
  const json = await ctx.pages.cached(
    'usage',
    projectIds,
    // As sent: `7d` stays `7d`, whenever it is asked.
    { by: query.by, since: sent.since, until: sent.until },
    async () => {
      const since =
        query.since ?? ctx.clock.now() - DEFAULT_USAGE_DAYS * DAY_MS;
      const rows = await ctx.services.usage.summary({
        by: query.by,
        since,
        until: query.until,
        projectIds,
      });
      const totals = await ctx.services.usage.totals({
        since,
        until: query.until,
        projectIds,
      });

      return {
        by: query.by,
        since,
        until: query.until ?? null,
        rows,
        totals,
      };
    }
  );
  reply.type('application/json; charset=utf-8');

  return json;
};

/**
 * The usage windows (5-hour session, weekly) last seen per account, and per
 * provider for runs with no account, with the Codex readings of every node.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<{ now: number, limits: unknown[] }>} The records
 */
const getLimits = async ctx => {
  const now = ctx.clock.now();
  const limits = await ctx.services.usageWindows.list({
    includeUnreportedCodex: true,
  });
  const byAccount = new Map(
    limits
      .filter(record => record.accountId)
      .map(record => [record.accountId, record])
  );
  const nodes = await ctx.services.nodes.list();
  for (const node of nodes) {
    if (node.id === ctx.nodeId || nodeHealth(node, now) !== 'online') {
      continue;
    }
    const reports = codexLimitReports.safeParse(node.stats.codexLimits);
    const seen = Math.min(node.lastSeenAt, now);
    for (const record of reports.data ?? []) {
      // Nothing the node read is newer than its last sign of life.
      const windows = record.windows.map(window => boundWindow(window, seen));
      // A node signs in to an account of this primary under the same id.
      const known = byAccount.get(record.accountId);
      if (known?.provider === record.provider) {
        known.windows = newestWindows(known.windows, windows);
        continue;
      }
      limits.push({
        ...record,
        windows,
        label: record.label
          ? `${record.label} (${node.name})`
          : `Node login (${node.name})`,
      });
    }
  }
  return { now, limits };
};

/** @type {RouteSpec<UsageContext>[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/usage',
    preHandler: requireRead(),
    handler: getUsage,
  },
  {
    method: 'GET',
    url: '/usage/limits',
    preHandler: requireRead(),
    handler: getLimits,
  },
];

/**
 * Token usage reports.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerUsageRoutes = async (app, ctx) => {
  const pages = createPageCache({
    clock: ctx.clock,
    /**
     * Logs a page that could not be computed again; the next request tries.
     *
     * @param {unknown} error - What failed
     * @returns {void}
     */
    onError: error => ctx.log.warn({ err: error }, 'usage not refreshed'),
  });
  mountRoutes(app, { ...ctx, pages }, ROUTES);
};

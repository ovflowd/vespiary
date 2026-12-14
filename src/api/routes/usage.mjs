import { z } from 'zod';

import { DAY_MS } from '#core/constants.mjs';
import { parseSince } from '#core/time.mjs';
import { USAGE_GROUPS } from '#services/constants.mjs';

import { requireRead } from '../auth/guard.mjs';
import { DEFAULT_USAGE_DAYS } from '../constants.mjs';
import { mountRoutes, validate } from '../helpers.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * A `since`/`until` query value: ms, an ISO date or a duration back from now.
 *
 * @param {Clock} clock - The clock durations count back from
 * @returns {z.ZodType<number | undefined>} The schema, resolving to ms
 */
const timeSchema = clock =>
  z
    .string()
    .optional()
    .transform((value, context) => {
      const parsed = parseSince(value, clock.now());

      if (Number.isNaN(parsed)) {
        context.addIssue({
          code: 'custom',
          message: 'since must be ms, an ISO date or a duration like 24h / 7d',
        });

        return z.NEVER;
      }

      return parsed;
    });

/**
 * Usage grouped by provider, account, model or day, with totals.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The rows and totals
 */
const getUsage = async (ctx, request) => {
  const querySchema = z.object({
    by: z.enum(USAGE_GROUPS).default('provider'),
    since: timeSchema(ctx.clock),
    until: timeSchema(ctx.clock),
  });
  const query = validate(querySchema, request.query, 'query');
  const since = query.since ?? ctx.clock.now() - DEFAULT_USAGE_DAYS * DAY_MS;
  const rows = await ctx.services.usage.summary({
    by: query.by,
    since,
    until: query.until,
  });
  const totals = await ctx.services.usage.totals({ since, until: query.until });

  return { by: query.by, since, until: query.until ?? null, rows, totals };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/usage',
    preHandler: requireRead(),
    handler: getUsage,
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
  mountRoutes(app, ctx, ROUTES);
};

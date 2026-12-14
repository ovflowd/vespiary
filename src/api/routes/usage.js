import { z } from "zod";

import { parseSince, UNIT_MS } from "../../core/time.js";
import { USAGE_GROUPS } from "../../services/usage.js";
import { requireRead } from "../auth/guard.js";
import { validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/** @param {() => number} now */
const sinceSchema = (now) =>
  z
    .string()
    .optional()
    .transform((value, context) => {
      const parsed = parseSince(value, now());
      if (Number.isNaN(parsed)) {
        context.addIssue({ code: "custom", message: "since must be ms, an ISO date or a duration like 24h / 7d" });
        return z.NEVER;
      }
      return parsed;
    });

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerUsageRoutes(app, { services, clock }) {
  const now = () => clock.now();
  const querySchema = z.object({
    by: z.enum(USAGE_GROUPS).default("provider"),
    since: sinceSchema(now),
    until: sinceSchema(now),
  });
  app.get("/usage", { preHandler: requireRead() }, async (request) => {
    const query = validate(querySchema, request.query, "query");
    const since = query.since ?? now() - 30 * UNIT_MS.d;
    const rows = await services.usage.summary({ by: query.by, since, until: query.until });
    const totals = await services.usage.totals({ since, until: query.until });
    return { by: query.by, since, until: query.until ?? null, rows, totals };
  });
}

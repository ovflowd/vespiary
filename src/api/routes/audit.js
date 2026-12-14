import { z } from "zod";

import { requireAdmin } from "../auth/guard.js";
import { validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerAuditRoutes(app, { services }) {
  app.get("/audit", { preHandler: requireAdmin() }, async (request) => {
    const query = validate(
      z.object({
        limit: z.coerce.number().int().min(1).max(1000).optional(),
        before: z.string().min(1).optional(),
        action: z.string().min(1).optional(),
        actor: z.string().min(1).optional(),
      }),
      request.query,
      "query",
    );
    const entries = await services.audit.list(query);
    return { entries };
  });
}

import { z } from "zod";

import { TOKEN_ROLES } from "../../services/tokens.js";
import { requireAdmin } from "../auth/guard.js";
import { audit, idParams, queryFlag, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const createBody = z.strictObject({
  label: z.string().trim().min(1).max(200),
  role: z.enum(TOKEN_ROLES),
  ttlSec: z.number().int().min(60).nullable().optional(),
  scope: z.string().min(1).max(200).optional(),
});

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerTokenRoutes(app, { services }) {
  app.get("/tokens", { preHandler: requireAdmin() }, async (request) => {
    const query = validate(z.object({ all: queryFlag }), request.query, "query");
    const tokens = await services.tokens.list({ includeRevoked: query.all });
    return { tokens };
  });

  // The plaintext token is in this response only; it is stored as a SHA-256 digest.
  app.post("/tokens", { preHandler: requireAdmin() }, async (request, reply) => {
    const body = validate(createBody, request.body, "body");
    const created = await services.tokens.create({
      label: body.label,
      role: body.role,
      ttl: body.ttlSec ? body.ttlSec * 1000 : null,
      scope: body.scope ?? null,
    });
    await audit(services, request, "token.create", created.id, {
      label: body.label,
      role: body.role,
      ttlSec: body.ttlSec,
    });
    reply.status(201);
    reply.header("cache-control", "no-store");
    return created;
  });

  app.delete("/tokens/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    await services.tokens.revoke(id);
    await audit(services, request, "token.revoke", id);
    reply.status(204);
  });
}

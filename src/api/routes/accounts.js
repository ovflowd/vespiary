import { z } from "zod";

import { requireAdmin, requireRead } from "../auth/guard.js";
import { audit, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerAccountRoutes(app, { services }) {
  app.get("/accounts", { preHandler: requireRead() }, async (request) => {
    const query = validate(z.object({ provider: z.string().min(1).optional() }), request.query, "query");
    const accounts = await services.accounts.list({ provider: query.provider });
    return { accounts };
  });

  app.get("/accounts/:id", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.accounts.get(id);
  });

  app.post("/accounts", { preHandler: requireAdmin() }, async (request, reply) => {
    const account = await services.accounts.create(/** @type {any} */ (request.body ?? {}));
    await audit(services, request, "account.create", account.id, {
      provider: account.provider,
      label: account.label,
      authKind: account.authKind,
    });
    reply.status(201);
    return account;
  });

  app.patch("/accounts/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const body = /** @type {Record<string, unknown>} */ (request.body ?? {});
    const account = await services.accounts.update(id, /** @type {any} */ (body));
    await audit(services, request, "account.update", id, body);
    return account;
  });

  app.delete("/accounts/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    await services.accounts.remove(id);
    await audit(services, request, "account.delete", id);
    reply.status(204);
  });

  app.post("/accounts/:id/test", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const result = await services.accounts.test(id);
    await audit(services, request, "account.test", id, { ok: result.ok });
    return result;
  });
}

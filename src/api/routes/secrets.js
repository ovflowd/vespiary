import { z } from "zod";

import { requireAdmin } from "../auth/guard.js";
import { audit, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const createBody = z.strictObject({
  kind: z.string().min(1).max(64).optional(),
  label: z.string().max(200).optional(),
  value: z.string().min(1),
});

/**
 * Responses carry metadata and a fingerprint only, never plaintext.
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerSecretRoutes(app, { services }) {
  app.get("/secrets", { preHandler: requireAdmin() }, async () => {
    const secrets = await services.secrets.list();
    return { secrets };
  });

  app.get("/secrets/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.secrets.get(id);
  });

  app.post("/secrets", { preHandler: requireAdmin() }, async (request, reply) => {
    const body = validate(createBody, request.body, "body");
    const meta = await services.secrets.create(body);
    await audit(services, request, "secret.create", meta.id, { kind: meta.kind, label: meta.label });
    reply.status(201);
    return meta;
  });

  app.put("/secrets/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const { value } = validate(z.strictObject({ value: z.string().min(1) }), request.body, "body");
    const meta = await services.secrets.update(id, value);
    await audit(services, request, "secret.rotate", id);
    return meta;
  });

  app.delete("/secrets/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    await services.secrets.remove(id);
    await audit(services, request, "secret.delete", id);
    reply.status(204);
  });
}

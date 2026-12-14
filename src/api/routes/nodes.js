import { z } from "zod";

import { requireAdmin, requireRead } from "../auth/guard.js";
import { actorOf, audit, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerNodeRoutes(app, { services }) {
  app.get("/nodes", { preHandler: requireRead() }, async () => {
    const nodes = await services.nodes.list();
    const held = await services.nodes.held();
    return { nodes: nodes.map((node) => ({ ...node, running: held.get(node.id) ?? 0 })) };
  });

  app.get("/nodes/:id", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.nodes.get(id);
  });

  app.get("/nodes/:id/samples", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const query = validate(
      z.object({
        since: z.coerce.number().int().min(0).optional(),
        limit: z.coerce.number().int().min(1).max(10_000).optional(),
      }),
      request.query,
      "query",
    );
    const samples = await services.samples.list({ subjectKind: "node", subjectId: id, ...query });
    return { samples };
  });

  for (const [action, draining] of /** @type {const} */ ([
    ["drain", true],
    ["undrain", false],
  ])) {
    app.post(`/nodes/:id/${action}`, { preHandler: requireAdmin() }, async (request) => {
      const { id } = validate(idParams, request.params, "params");
      const node = await services.nodes.setDraining(id, draining, actorOf(request));
      await audit(services, request, `node.${action}`, id);
      return node;
    });
  }

  app.delete("/nodes/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    await services.nodes.remove(id, actorOf(request));
    await audit(services, request, "node.remove", id);
    reply.status(204);
  });
}

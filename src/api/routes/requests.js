import { z } from "zod";

import { postSchema, requestTextSchema } from "../../services/requests.js";
import { callerRef, requireRead, requireRole } from "../auth/guard.js";
import { actorOf, audit, authOf, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const listQuery = z.object({
  status: z.enum(["open", "closed"]).optional(),
  before: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const postBody = postSchema.pick({ title: true, text: true, priority: true, sessionId: true });

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerRequestRoutes(app, { services }) {
  app.get("/requests", { preHandler: requireRead() }, async (request) => {
    const query = validate(listQuery, request.query, "query");
    const requests = await services.requests.list(query);
    return { requests };
  });

  app.get("/requests/:id", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.requests.get(id);
  });

  app.post("/requests", { preHandler: requireRole("orchestrator", "agent") }, async (request, reply) => {
    const body = validate(postBody, request.body, "body");
    const auth = authOf(request);
    const created = await services.requests.post({
      ...body,
      // An agent's request is information for the orchestrator: it never outranks what people ask.
      priority: auth.role === "agent" ? Math.min(body.priority, 0) : body.priority,
      source: auth.via === "web" ? "web" : "cli",
      fromLabel: auth.actor,
      accountRef: callerRef(auth),
    });
    await audit(services, request, "request.post", created.id, { title: created.title });
    reply.status(201);
    return created;
  });

  app.post("/requests/:id/reply", { preHandler: requireRole("orchestrator") }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    const body = validate(
      z.strictObject({ text: requestTextSchema, close: z.boolean().optional() }),
      request.body,
      "body",
    );
    const created = await services.requests.reply(id, body.text, { ...actorOf(request), close: body.close });
    await audit(services, request, "request.reply", id, { close: Boolean(body.close) });
    reply.status(201);
    return created;
  });

  app.post("/requests/:id/close", { preHandler: requireRole("orchestrator") }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const closed = await services.requests.close(id, actorOf(request));
    await audit(services, request, "request.close", id);
    return closed;
  });
}

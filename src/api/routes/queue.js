import { z } from "zod";

import { JOB_STATES } from "../../services/job-model.js";
import { prioritySchema } from "../../services/shared.js";
import { requireAdmin, requireRead, requireRole } from "../auth/guard.js";
import { actorOf, audit, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const listQuery = z.object({
  state: z.enum(JOB_STATES).optional(),
  project: z.string().min(1).optional(),
});

/**
 * Queue view, enqueue and the human queue controls on single jobs.
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerQueueRoutes(app, { services }) {
  app.get("/queue", { preHandler: requireRead() }, async (request) => {
    const query = validate(listQuery, request.query, "query");
    const jobs = await services.queue.list(query);
    return { jobs };
  });

  app.post("/queue", { preHandler: requireRole("orchestrator") }, async (request, reply) => {
    const job = await services.queue.enqueue(/** @type {any} */ (request.body ?? {}), actorOf(request));
    await audit(services, request, "job.enqueue", job.id, {
      project: job.projectId,
      title: job.title,
      priority: job.priority,
    });
    reply.status(201);
    return job;
  });

  app.post("/queue/clear", { preHandler: requireAdmin() }, async (request) => {
    const body = validate(
      z.strictObject({ project: z.string().min(1).optional(), state: z.enum(["queued", "parked"]).optional() }),
      request.body,
      "body",
    );
    const result = await services.queue.clear(body, actorOf(request));
    await audit(services, request, "queue.clear", body.project ?? null, { ...body, cancelled: result.cancelled });
    return result;
  });

  app.post("/jobs/:id/cancel", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const body = validate(z.strictObject({ reason: z.string().max(500).optional() }), request.body, "body");
    const job = await services.queue.cancel(id, { ...actorOf(request), reason: body.reason });
    await audit(services, request, "job.cancel", id, body);
    return job;
  });

  for (const action of /** @type {const} */ (["park", "resume", "retry"])) {
    app.post(`/jobs/:id/${action}`, { preHandler: requireAdmin() }, async (request) => {
      const { id } = validate(idParams, request.params, "params");
      const job = await services.queue[action](id, actorOf(request));
      await audit(services, request, `job.${action}`, id);
      return job;
    });
  }

  app.post("/jobs/:id/move", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const { to } = validate(z.strictObject({ to: z.enum(["up", "down", "top", "bottom"]) }), request.body, "body");
    const job = await services.queue.move(id, to, actorOf(request));
    await audit(services, request, "job.move", id, { to });
    return job;
  });

  app.post("/jobs/:id/priority", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const { priority } = validate(z.strictObject({ priority: prioritySchema }), request.body, "body");
    const job = await services.queue.setPriority(id, priority, actorOf(request));
    await audit(services, request, "job.priority", id, { priority });
    return job;
  });
}

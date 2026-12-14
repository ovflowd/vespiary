import { z } from "zod";

import { createApprovalSchema } from "../../services/approvals.js";
import { jobFor, requireAdmin, requireRead, requireRole } from "../auth/guard.js";
import { audit, authOf, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const MAX_WAIT_SEC = 3600;

const refParams = z.strictObject({ ref: z.string().min(1).max(100) });

const createBody = createApprovalSchema.omit({ requestedBy: true });

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerApprovalRoutes(app, { services, clock }) {
  app.get("/approvals", { preHandler: requireRead() }, async (request) => {
    const query = validate(
      z.object({
        state: z.enum(["pending", "approved", "denied", "expired", "cancelled"]).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }),
      request.query,
      "query",
    );
    const approvals = await services.approvals.list(query);
    return { approvals };
  });

  app.get("/approvals/:ref", { preHandler: requireRead() }, async (request) => {
    const { ref } = validate(refParams, request.params, "params");
    return services.approvals.get(ref);
  });

  // Long-poll: with ?wait=<sec> the response is held until the approval is decided, expires, or the wait runs out.
  app.post("/approvals", { preHandler: requireRole("orchestrator", "agent") }, async (request, reply) => {
    const body = validate(createBody, request.body, "body");
    const { wait } = validate(
      z.object({ wait: z.coerce.number().int().min(0).max(MAX_WAIT_SEC).optional() }),
      request.query,
      "query",
    );
    const auth = authOf(request);
    const approval = await services.approvals.create({
      ...body,
      jobId: jobFor(auth, body.jobId),
      requestedBy: auth.actor,
    });
    await audit(services, request, "approval.request", approval.ref, {
      kind: approval.kind,
      summary: approval.summary,
    });
    reply.status(201);
    if (!wait) return approval;
    const remainingMs = Math.min(wait * 1000, Math.max(0, approval.expiresAt - clock.now()) + 1000);
    return services.approvals.waitFor(approval.id, remainingMs);
  });

  for (const action of /** @type {const} */ (["approve", "deny"])) {
    app.post(`/approvals/:ref/${action}`, { preHandler: requireAdmin() }, async (request) => {
      const { ref } = validate(refParams, request.params, "params");
      const auth = authOf(request);
      const approval = await services.approvals.decide(ref, {
        approve: action === "approve",
        by: auth.actor,
        via: auth.via,
        roles: ["owner"],
      });
      await audit(services, request, `approval.${action}`, approval.ref, { kind: approval.kind });
      return approval;
    });
  }

  app.post("/approvals/:ref/cancel", { preHandler: requireAdmin() }, async (request) => {
    const { ref } = validate(refParams, request.params, "params");
    const approval = await services.approvals.cancel(ref, { by: authOf(request).actor });
    await audit(services, request, "approval.cancel", approval.ref);
    return approval;
  });
}

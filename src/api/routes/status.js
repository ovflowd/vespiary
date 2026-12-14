import { startOfUtcDay } from "../../core/clock.js";
import { VERSION } from "../../core/version.js";
import { requireRead } from "../auth/guard.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerStatusRoutes(app, ctx) {
  const { services, config, nodeId, clock } = ctx;

  app.get("/status", { preHandler: requireRead() }, async () => {
    const now = clock.now();
    const counts = await services.jobs.counts();
    const openRequests = await services.requests.countOpen();
    const pendingApprovals = await services.approvals.countPending();
    const usageToday = await services.usage.totals({ since: startOfUtcDay(now) });
    const orchestrator = await services.eventsLog.latest("orchestrator.state");
    const nodes = await services.nodes.list();
    const self = nodes.find((node) => node.id === nodeId);
    return {
      now,
      node: {
        id: nodeId,
        name: config.cluster.nodeName,
        mode: config.cluster.mode,
        version: VERSION,
        leader: ctx.isLeader(),
        leaderEpoch: ctx.leaderEpoch(),
        draining: self?.draining ?? false,
      },
      orchestrator: orchestrator
        ? { ...orchestrator.data, at: orchestrator.at, nodeId: orchestrator.nodeId }
        : { state: "unknown", at: null, nodeId: null },
      jobs: counts,
      requests: { open: openRequests },
      approvals: { pending: pendingApprovals },
      usage: { today: usageToday },
      nodes: {
        total: nodes.length,
        draining: nodes.filter((node) => node.draining).length,
        list: nodes.map((node) => ({
          id: node.id,
          name: node.name,
          role: node.role,
          draining: node.draining,
          lastSeenAt: node.lastSeenAt,
          version: node.version,
        })),
      },
    };
  });
}

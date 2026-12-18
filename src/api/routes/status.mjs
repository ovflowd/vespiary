import { startOfUtcDay } from '#core/clock.mjs';
import { VERSION } from '#core/version.mjs';
import { orchestratorSpecs } from '#orchestrator/instances.mjs';
import { USAGE_LIMITED_KV } from '#services/constants.mjs';

import { requireRead } from '../auth/guard.mjs';
import { mountRoutes } from '../helpers.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * This node as the status shows it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {{ draining: boolean, capabilities: string[] } | undefined} self
 * - This node's row, if any
 * @returns {Record<string, unknown>} The node summary
 */
const nodeSummary = (ctx, self) => ({
  id: ctx.nodeId,
  name: ctx.config.cluster.nodeName,
  mode: ctx.config.cluster.mode,
  version: VERSION,
  leader: ctx.isLeader(),
  leaderEpoch: ctx.leaderEpoch(),
  draining: self?.draining ?? false,
  capabilities: self?.capabilities ?? ['agents'],
});

/**
 * Every node as the status lists it.
 *
 * @param {Awaited<ReturnType<RouteContext['services']['nodes']['list']>>} nodes
 * - The node rows
 * @returns {Record<string, unknown>} The totals and the list
 */
const nodesSummary = nodes => ({
  total: nodes.length,
  draining: nodes.filter(node => node.draining).length,
  list: nodes.map(node => ({
    id: node.id,
    name: node.name,
    role: node.role,
    draining: node.draining,
    capabilities: node.capabilities,
    lastSeenAt: node.lastSeenAt,
    version: node.version,
  })),
});

/**
 * Every configured orchestrator's newest state, so a failure of one is seen
 * without it standing in for the others.
 *
 * @param {RouteContext['services']} services - Settings and the event log
 * @returns {Promise<Record<string, unknown>[]>} One entry per orchestrator,
 * `main` first
 */
const fleetSummary = async services => {
  const section = await services.settings.get('orchestrator');
  const fleet = [];
  for (const spec of orchestratorSpecs(section)) {
    const event = await services.eventsLog.orchestratorState(spec.id);
    fleet.push({
      id: spec.id,
      enabled: spec.enabled,
      state: event ? String(event.data.state ?? 'unknown') : 'unknown',
      at: event?.at ?? null,
      error: event?.data.error ?? null,
      reason: event?.data.reason ?? null,
    });
  }

  return fleet;
};

/**
 * The instance at a glance: this node, the orchestrator, jobs, requests,
 * approvals, today's usage, the cluster and the hold on the store's files.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<Record<string, unknown>>} The status
 */
const getStatus = async ctx => {
  const { services, clock, nodeId } = ctx;
  const now = clock.now();
  const counts = await services.jobs.counts();
  const openRequests = await services.requests.countOpen();
  const pendingApprovals = await services.approvals.countPending();
  const usageToday = await services.usage.totals({
    since: startOfUtcDay(now),
  });
  const orchestrator = await services.eventsLog.orchestratorState();
  const orchestrators = await fleetSummary(services);
  const usageLimited = await services.kv.get(
    USAGE_LIMITED_KV.namespace,
    USAGE_LIMITED_KV.key
  );
  const nodes = await services.nodes.list();
  const windows = await services.usageWindows.ofOrchestrator(
    orchestrator?.data
  );
  const files = await services.health.files();

  return {
    now,
    node: nodeSummary(
      ctx,
      nodes.find(node => node.id === nodeId)
    ),
    orchestrator: {
      ...(orchestrator
        ? {
            ...orchestrator.data,
            at: orchestrator.at,
            nodeId: orchestrator.nodeId,
          }
        : {
            state: 'unknown',
            at: null,
            nodeId: null,
            provider: null,
            model: null,
            mode: null,
          }),
      usageLimited: usageLimited ?? null,
      usageWindows: windows?.windows ?? [],
    },
    orchestrators,
    jobs: counts,
    requests: { open: openRequests },
    approvals: { pending: pendingApprovals },
    usage: { today: usageToday },
    nodes: nodesSummary(nodes),
    store: { driver: ctx.config.store.driver, files },
  };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/status',
    preHandler: requireRead(),
    handler: getStatus,
  },
];

/**
 * The status overview.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerStatusRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

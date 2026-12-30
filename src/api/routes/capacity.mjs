import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { clusterView } from '#cluster/health.mjs';
import { recentPool } from '#cluster/pool-reading.mjs';
import { jobTotal } from '#executor/capacity.mjs';
import { liveCapacity } from '#executor/pool/index.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireEverywhere, requireRead } from '../auth/guard.mjs';
import { readScope } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';

/** @import {FastifyInstance, FastifyRequest} from 'fastify' */
/** @import {LimitReason} from '#cluster/types.d.ts' */
/** @import {JobCapacity} from '#executor/types.d.ts' */
/** @import {RouteContext, RouteSpec} from '../types.d.ts' */

/** @import { PoolSnapshot } from '#executor/pool/index.mjs' */

/**
 * @typedef {{
 * name: string,
 * offline: boolean,
 * draining: boolean,
 * running: number,
 * limit: number | null,
 * limitReason: LimitReason,
 * agents: boolean,
 * pool: ReturnType<typeof recentPool>,
 * jobs: PoolSnapshot['jobs'] | Awaited<ReturnType<RouteContext['services']['samples']['runningMemory']>>
 * }} NodeCapacityView
 */

/**
 * @typedef {{
 * nodeId: string,
 * pool: PoolSnapshot | null,
 * nodes: NodeCapacityView[],
 * history: Awaited<ReturnType<RouteContext['services']['queue']['memoryHistoryStatus']>>
 * }} CapacityView
 */

/** @param {JobCapacity} capacity - A node's job limit
 * @returns {LimitReason} Why it is zero, if it is and agents run there */
const limitReason = capacity => {
  if (capacity.source === 'capabilities' || capacity.limit !== 0) {
    return null;
  }
  return jobTotal(capacity) === 0 ? 'paused' : 'runners';
};

/**
 * Filter identifiable job segments using the same scope as job detail.
 * @param {RouteContext} ctx - Daemon services
 * @param {FastifyRequest} request - Authenticated caller
 * @returns {Promise<CapacityView>}
 * The local snapshot and per-node readings, with offline nodes carrying no readings.
 */
const capacity = async (ctx, request) => {
  const snapshot = liveCapacity.get(ctx.services);
  const scope = await readScope(ctx.services, authOf(request));
  const history = await ctx.services.queue.memoryHistoryStatus();
  const { nodes } = await clusterView(ctx);
  const now = ctx.clock.now();
  const local = recentPool(snapshot, now);
  const pool =
    snapshot && local
      ? {
          ...snapshot,
          jobs: snapshot.jobs.filter(
            job => scope === null || scope.includes(job.projectId)
          ),
        }
      : null;
  /** @type {Awaited<ReturnType<typeof ctx.services.samples.runningMemory>>} */
  let samples = [];
  if (nodes.length > 1) {
    samples = await ctx.services.samples.runningMemory(
      scope,
      now - STALE_AFTER_MS
    );
  }
  const byNode = Map.groupBy(samples, job => job.leaseNode);
  return {
    nodeId: ctx.nodeId,
    pool,
    nodes: nodes.map(
      ({ id, name, health, running, jobCapacity, pool: reading }) => {
        const offline = health === 'stale' || health === 'asleep';
        const current = id === ctx.nodeId ? local : reading;
        const jobs = id === ctx.nodeId && pool ? pool.jobs : byNode.get(id);
        return {
          name,
          offline,
          draining: health === 'draining',
          running,
          limit: jobCapacity.limit,
          limitReason: limitReason(jobCapacity),
          agents: jobCapacity.source !== 'capabilities',
          pool: offline ? null : current,
          jobs: offline ? [] : (jobs ?? []),
        };
      }
    ),
    history,
  };
};

/**
 * Clear the estimates of every project and audit who did.
 * @param {RouteContext} ctx - Daemon services
 * @param {FastifyRequest} request - Who operates every project
 * @returns {ReturnType<RouteContext['services']['queue']['resetMemoryHistory']>}
 * The number of historical estimates removed.
 */
const reset = async (ctx, request) => {
  const result = await ctx.services.queue.resetMemoryHistory();
  await audit(ctx.services, request, {
    action: 'capacity.reset',
    target: 'job-memory',
    data: result,
  });
  return result;
};

/** @type {RouteSpec[]} */
const routes = [
  {
    method: 'GET',
    url: '/capacity',
    preHandler: requireRead(),
    handler: capacity,
  },
  {
    method: 'POST',
    url: '/capacity/reset',
    preHandler: requireEverywhere('operate'),
    handler: reset,
  },
];

/**
 * Serve the scheduler snapshot and history controls.
 * @param {FastifyInstance} app - API scope
 * @param {RouteContext} ctx - Daemon services
 */
export const registerCapacityRoutes = (app, ctx) => {
  mountRoutes(app, ctx, routes);
};

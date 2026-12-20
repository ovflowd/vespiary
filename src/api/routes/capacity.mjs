import { liveCapacity } from '#executor/pool.mjs';

import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { readScope } from '../auth/scope.mjs';
import { authOf, mountRoutes } from '../helpers.mjs';

/** @import {FastifyInstance, FastifyRequest} from 'fastify' */
/** @import {RouteContext, RouteSpec} from '../types.d.ts' */

/**
 * Filter identifiable job segments using the same scope as job detail.
 * @param {RouteContext} ctx - Daemon services
 * @param {FastifyRequest} request - Authenticated caller
 */
const capacity = async (ctx, request) => {
  const snapshot = liveCapacity.get(ctx.services);
  const scope = await readScope(ctx.services, authOf(request));
  const history = await ctx.services.queue.memoryHistoryStatus();
  return {
    nodeId: ctx.nodeId,
    pool: snapshot
      ? {
          ...snapshot,
          jobs: snapshot.jobs.filter(
            job => scope === null || scope.includes(job.projectId)
          ),
        }
      : null,
    history,
  };
};

/**
 * Clear estimates and audit the owner action.
 * @param {RouteContext} ctx - Daemon services
 * @param {FastifyRequest} request - Authenticated owner
 */
const reset = async (ctx, request) => {
  const auth = authOf(request);
  const result = await ctx.services.queue.resetMemoryHistory();
  await ctx.services.audit.record({
    actor: auth.actor,
    via: auth.via,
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
    preHandler: requireAdmin(),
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

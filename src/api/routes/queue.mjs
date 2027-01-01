import { z } from 'zod';

import {
  JOB_STATES,
  QUEUE_LIST_LIMIT,
  RELATION_FILTERS,
} from '#services/constants.mjs';
import { listView, viewJobs } from '#services/list-view.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import {
  listProjectScope,
  withVisibleParents,
} from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { jobSearchQuery } from '../query-schemas.mjs';
import { validate } from '../validation.mjs';
import { againJob, QUEUE_RUNNERS } from './queue-again.mjs';
import { cancelJob, clearQueue, control, setModel } from './queue-controls.mjs';
import { enqueue, rerunJob } from './queue-enqueue.mjs';
import { nodeRoute } from './queue-node.mjs';
import { moveJob, setPriority } from './queue-order.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export { againBody } from './queue-again.mjs';

export const listQuery = z.object({
  state: z.enum(JOB_STATES).optional(),
  project: z.string().min(1).optional(),
  relation: z.enum(RELATION_FILTERS).optional(),
  view: listView,
  q: jobSearchQuery,
  after: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(QUEUE_LIST_LIMIT).optional(),
});

/**
 * The queue in scheduling order, each job with its position; of the caller's
 * projects only, positions included, when it is limited to some.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{
 * jobs: ReturnType<typeof viewJobs>,
 * held: Awaited<ReturnType<RouteContext['services']['queue']['holds']>>,
 * total: number, waiting: number, next: string | null
 * }>} Queue view and counts for the visible projects
 */
const listQueue = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projectIds = await listProjectScope(ctx.services, auth, query.project);

  const filters = { ...query, projectIds };
  const { jobs: queued, ...counts } = await ctx.services.queue.page(filters);
  const jobs = await withVisibleParents(ctx.services, auth, queued);
  await ctx.services.queue.explainRetries(jobs);
  const nodes = await ctx.services.nodes.list();
  const held = await ctx.services.queue.holds(nodes, filters);
  return {
    jobs: viewJobs(jobs, query.view),
    ...counts,
    held,
  };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/queue',
    config: { etag: true },
    preHandler: requireRead(),
    handler: listQueue,
  },
  {
    method: 'POST',
    url: '/queue',
    preHandler: requireAction('queue', 'orchestrator'),
    handler: enqueue,
  },
  {
    method: 'POST',
    url: '/queue/clear',
    preHandler: requireAction('operate'),
    handler: clearQueue,
  },
  {
    method: 'POST',
    url: '/jobs/:id/cancel',
    preHandler: requireAction([...QUEUE_RUNNERS]),
    handler: cancelJob,
  },
  .../** @type {const} */ (['park', 'resume', 'retry']).map(action => ({
    method: /** @type {const} */ ('POST'),
    url: `/jobs/:id/${action}`,
    preHandler: requireAction([...QUEUE_RUNNERS]),
    handler: control(action),
  })),
  {
    method: 'POST',
    url: '/jobs/:id/run-again',
    preHandler: requireAction('queue', 'orchestrator'),
    handler: againJob,
  },
  {
    method: 'POST',
    url: '/jobs/:id/rerun',
    preHandler: requireAction('queue', 'orchestrator'),
    handler: rerunJob,
  },
  {
    method: 'POST',
    url: '/jobs/:id/move',
    preHandler: requireAction([...QUEUE_RUNNERS]),
    handler: moveJob,
  },
  {
    method: 'POST',
    url: '/jobs/:id/model',
    preHandler: requireAction('queue'),
    handler: setModel,
  },
  {
    method: 'PATCH',
    url: '/jobs/:id/model',
    preHandler: requireAction('queue'),
    handler: setModel,
  },
  {
    method: 'POST',
    url: '/jobs/:id/priority',
    preHandler: requireAction([...QUEUE_RUNNERS]),
    handler: setPriority,
  },
];

/**
 * Queue view, enqueue and the human queue controls on single jobs.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerQueueRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, [...ROUTES, nodeRoute]);
};

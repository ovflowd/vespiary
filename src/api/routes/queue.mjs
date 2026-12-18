import { z } from 'zod';

import { enqueueFor } from '#runners/hold.mjs';
import { JOB_STATES } from '#services/constants.mjs';
import { prioritySchema } from '#services/utils.mjs';

import { requireAdmin, requireRead, requireRole } from '../auth/guard.mjs';
import {
  actorOf,
  audit,
  authOf,
  idParams,
  mountRoutes,
  validate,
} from '../helpers.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  state: z.enum(JOB_STATES).optional(),
  project: z.string().min(1).optional(),
});

export const clearBody = z.strictObject({
  project: z.string().min(1).optional(),
  state: z.enum(['queued', 'parked']).optional(),
});

export const cancelBody = z.strictObject({
  reason: z.string().max(500).optional(),
});

export const rerunBody = z.strictObject({});

export const moveBody = z.strictObject({
  to: z.enum(['up', 'down', 'top', 'bottom']),
});

export const priorityBody = z.strictObject({ priority: prioritySchema });

/**
 * The queue in scheduling order, each job with its position.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ jobs: unknown[] }>} The queued jobs
 */
const listQueue = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const jobs = await ctx.services.queue.list(query);

  return { jobs };
};

/**
 * Enqueues a job; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The job (201)
 */
const enqueue = async (ctx, request, reply) => {
  const { job, approvalRef } = await enqueueFor(
    ctx.services,
    authOf(request),
    /** @type {any} */ (request.body ?? {}),
    actorOf(request)
  );

  await audit(ctx.services, request, {
    action: 'job.enqueue',
    target: job.id,
    data: {
      project: job.projectId,
      title: job.title,
      priority: job.priority,
      approvalRef,
    },
  });

  reply.status(201);

  return job;
};

/**
 * Cancels every queued (or parked) job, optionally of one project.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ cancelled: number }>} How many jobs were cancelled
 */
const clearQueue = async (ctx, request) => {
  const body = validate(clearBody, request.body, 'body');
  const result = await ctx.services.queue.clear(body, actorOf(request));

  await audit(ctx.services, request, {
    action: 'queue.clear',
    target: body.project ?? null,
    data: { ...body, cancelled: result.cancelled },
  });

  return result;
};

/**
 * Cancels a queued or running job for the caller and audits it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const cancelJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(cancelBody, request.body, 'body');
  const job = await ctx.services.queue.cancel(id, {
    ...actorOf(request),
    reason: body.reason,
  });

  await audit(ctx.services, request, {
    action: 'job.cancel',
    target: id,
    data: body,
  });

  return job;
};

/**
 * A handler that parks, resumes or retries a job.
 *
 * @param {'park' | 'resume' | 'retry'} action - The queue control
 * @returns {RouteSpec['handler']} The handler
 */
const control = action =>
  async function controlHandler(ctx, request) {
    const { id } = validate(idParams, request.params, 'params');
    // Only an admin reaches this route, so it may release a job held for a
    // remote runner's approval.
    const pending =
      action === 'park'
        ? ctx.services.queue.park(id, actorOf(request))
        : ctx.services.queue[action](id, actorOf(request), { release: true });
    const job = await pending;

    await audit(ctx.services, request, { action: `job.${action}`, target: id });

    return job;
  };

/**
 * Queues a finished job's work again as a new job. The same role and runner
 * hold as enqueueing, since that is what it does; only an admin may rerun a
 * job held for a runner approval that was never granted.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The new job (201)
 */
const rerunJob = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  validate(rerunBody, request.body, 'body');

  const auth = authOf(request);
  const input = await ctx.services.queue.rerunInput(id, {
    release: auth.role === 'admin',
  });
  const { job, approvalRef } = await enqueueFor(
    ctx.services,
    auth,
    input,
    actorOf(request)
  );

  await audit(ctx.services, request, {
    action: 'job.rerun',
    target: job.id,
    data: {
      rerunOf: id,
      project: job.projectId,
      title: job.title,
      approvalRef,
    },
  });

  reply.status(201);

  return job;
};

/**
 * Moves a job within its priority band.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const moveJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { to } = validate(moveBody, request.body, 'body');
  const job = await ctx.services.queue.move(id, to, actorOf(request));

  await audit(ctx.services, request, {
    action: 'job.move',
    target: id,
    data: { to },
  });

  return job;
};

/**
 * Changes a job's priority.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const setPriority = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { priority } = validate(priorityBody, request.body, 'body');
  const job = await ctx.services.queue.setPriority(
    id,
    priority,
    actorOf(request)
  );

  await audit(ctx.services, request, {
    action: 'job.priority',
    target: id,
    data: { priority },
  });

  return job;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/queue',
    preHandler: requireRead(),
    handler: listQueue,
  },
  {
    method: 'POST',
    url: '/queue',
    preHandler: requireRole('orchestrator'),
    handler: enqueue,
  },
  {
    method: 'POST',
    url: '/queue/clear',
    preHandler: requireAdmin(),
    handler: clearQueue,
  },
  {
    method: 'POST',
    url: '/jobs/:id/cancel',
    preHandler: requireAdmin(),
    handler: cancelJob,
  },
  .../** @type {const} */ (['park', 'resume', 'retry']).map(action => ({
    method: /** @type {const} */ ('POST'),
    url: `/jobs/:id/${action}`,
    preHandler: requireAdmin(),
    handler: control(action),
  })),
  {
    method: 'POST',
    url: '/jobs/:id/rerun',
    preHandler: requireRole('orchestrator'),
    handler: rerunJob,
  },
  {
    method: 'POST',
    url: '/jobs/:id/move',
    preHandler: requireAdmin(),
    handler: moveJob,
  },
  {
    method: 'POST',
    url: '/jobs/:id/priority',
    preHandler: requireAdmin(),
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
  mountRoutes(app, ctx, ROUTES);
};

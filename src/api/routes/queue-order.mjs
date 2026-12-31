import { z } from 'zod';

import { prioritySchema } from '#services/input-schemas.mjs';

import { audit, batchAudit } from '../audit.mjs';
import { actorOf } from '../auth/caller.mjs';
import { expectedVersion } from '../revision.mjs';
import { idParams, validate } from '../validation.mjs';
import {
  assertMayChangeJob,
  mutationResult,
  QUEUE_RUNNERS,
} from './queue-again.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteContext } from '../types.d.ts' */

export const moveBody = z.strictObject({
  to: z.enum(['up', 'down', 'top', 'bottom']),
});

export const priorityBody = z.strictObject({ priority: prioritySchema });

/**
 * Moves a job within its priority band.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
export const moveJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { to } = validate(moveBody, request.body, 'body');

  await assertMayChangeJob(ctx, request, id, [...QUEUE_RUNNERS]);

  const job = await ctx.services.queue.move(id, to, actorOf(request));

  await audit(ctx.services, request, {
    action: 'job.move',
    target: id,
    data: { to },
  });

  return mutationResult(ctx, request, job);
};

/**
 * Changes a job's priority.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
export const setPriority = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { priority } = validate(priorityBody, request.body, 'body');

  await assertMayChangeJob(ctx, request, id, [...QUEUE_RUNNERS]);

  const job = await ctx.services.queue.setPriority(id, priority, {
    ...actorOf(request),
    revision: expectedVersion(request),
  });

  await audit(ctx.services, request, {
    action: 'job.priority',
    target: id,
    data: { priority, batch: batchAudit(request) },
  });

  return mutationResult(ctx, request, job);
};

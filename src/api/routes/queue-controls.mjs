import { z } from 'zod';

import { forbidden } from '#core/errors.mjs';
import { bulkFields } from '#services/jobs.mjs';
import { modelPatchSchema, modelSchema } from '#services/queue/model.mjs';

import { audit, batchAudit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import { assertMayIn, holdsEverywhere, isPerson } from '../auth/rights.mjs';
import { visibleProject } from '../auth/scope/visibility.mjs';
import { expectedVersion } from '../revision.mjs';
import { idParams, validate } from '../validation.mjs';
import {
  assertMayChangeJob,
  checkAccount,
  mayChangeAccount,
  mutationResult,
  QUEUE_RUNNERS,
} from './queue-again.mjs';
import { rerunBody } from './queue-enqueue.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const clearBody = z.strictObject({
  ...bulkFields,
  project: z.string().min(1).optional(),
  state: z.enum(['queued', 'parked']).optional(),
});

export const cancelBody = z.strictObject({
  cascade: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

/**
 * Throws unless the caller may clear what is named: who operates that project,
 * or every project for all of them.
 *
 * @param {Pick<RouteContext,'services'>} ctx - The route context
 * @param {Pick<FastifyRequest,'auth'>} request - The request
 * @param {string | undefined} name - The project, none for all
 * @returns {Promise<void>}
 */
export const assertMayClear = async (ctx, request, name) => {
  const auth = authOf(request);

  if (!isPerson(auth) || auth.role === 'admin') {
    return;
  }

  if (name) {
    const project = await visibleProject(ctx.services, auth, name);
    assertMayIn(auth, 'operate', project);
  } else if (!holdsEverywhere(auth, 'operate')) {
    throw forbidden(
      'Only who operates every project may clear them all: name one'
    );
  }
};

/**
 * Cancels every queued (or parked) job, optionally of one project.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ cancelled: number } | {count:number,expected:string,items:{title:string,detail:string}[]}>} How many jobs were cancelled
 */
export const clearQueue = async (ctx, request) => {
  const body = validate(clearBody, request.body, 'body');
  await assertMayClear(ctx, request, body.project);
  if (body.preview) {
    return ctx.services.jobs.preview(body);
  }

  const result = await ctx.services.queue.clear(body, actorOf(request), {
    idOnly: true,
  });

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
export const cancelJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(cancelBody, request.body, 'body');
  await assertMayChangeJob(ctx, request, id, [...QUEUE_RUNNERS]);
  const job = await ctx.services.queue.cancel(id, {
    ...actorOf(request),
    reason: body.reason,
    cascade: body.cascade,
  });

  await audit(ctx.services, request, {
    action: 'job.cancel',
    target: id,
    data: { ...body, batch: batchAudit(request) },
  });

  return mutationResult(ctx, request, job);
};

/**
 * A handler that parks, resumes or retries a job.
 *
 * @param {'park' | 'resume' | 'retry'} action - The queue control
 * @returns {RouteSpec['handler']} The handler
 */
export const control = action =>
  async function controlHandler(ctx, request) {
    const { id } = validate(idParams, request.params, 'params');

    await assertMayChangeJob(ctx, request, id, [...QUEUE_RUNNERS]);

    // Only an admin may release a job held for a remote runner's approval.
    const release = authOf(request).role === 'admin';
    const choice =
      action === 'park' ? {} : validate(rerunBody, request.body, 'body');
    checkAccount(request, choice);
    const pending =
      action === 'park'
        ? ctx.services.queue.park(id, actorOf(request))
        : ctx.services.queue[action](id, actorOf(request), {
            release,
            ...choice,
          });
    const job = await pending;

    await audit(ctx.services, request, {
      action: `job.${action}`,
      target: id,
      data: { batch: batchAudit(request) },
    });

    return mutationResult(ctx, request, job);
  };

/**
 * Changes a job's model.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
export const setModel = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const partial = request.method === 'PATCH';
  const data = validate(
    partial ? modelPatchSchema : modelSchema,
    request.body,
    'body'
  );

  await assertMayChangeJob(ctx, request, id);

  const job = await ctx.services.queue.setModel(id, data, {
    ...actorOf(request),
    partial,
    mayChangeAccount: mayChangeAccount(request),
    revision: expectedVersion(request),
  });

  await audit(ctx.services, request, {
    action: 'job.model',
    target: id,
    data: { provider: job.provider, model: job.model, effort: job.effort },
  });

  return mutationResult(ctx, request, job);
};

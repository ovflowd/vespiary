import { z } from 'zod';

import { forbidden } from '#core/errors.mjs';
import { enqueueFor } from '#runners/hold.mjs';
import { accountFields } from '#services/queue/account.mjs';
import { runAgain } from '#services/queue/rerun.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import { assertMayIn, isPerson } from '../auth/rights.mjs';
import { visibleJob, withVisibleParents } from '../auth/scope/visibility.mjs';
import { idParams, validate } from '../validation.mjs';
import { rerunActor } from './queue-links.mjs';

/** @import { Job, Permission, Services } from '#services/types.d.ts' */
/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteContext } from '../types.d.ts' */

/** Who may stop, hold, restart and reorder a job: whoever queues or operates. */
export const QUEUE_RUNNERS = /** @type {const} */ (['queue', 'operate']);

/**
 * Throws unless the caller may change the queue in a job's project: the
 * person it acts as may be limited to some projects, and a job out of them is
 * answered as a missing one.
 *
 * @param {Pick<RouteContext,'services'>} ctx - The route context
 * @param {Pick<FastifyRequest,'auth'>} request - The request
 * @param {string} id - The job id
 * @param {Permission | Permission[]} [permission] - What lets them, or several
 * of which one is enough
 * @returns {Promise<void>}
 */
export const assertMayChangeJob = async (
  ctx,
  request,
  id,
  permission = 'queue'
) => {
  const auth = authOf(request);

  if (!isPerson(auth) || auth.role === 'admin') {
    return;
  }

  const job = await visibleJob(ctx.services, auth, id);
  const project = await ctx.services.projects.get(job.projectId);

  assertMayIn(auth, permission, project);
};

/**
 * A queue action can return a job whose parent belongs to another project.
 * @param {Pick<RouteContext,'services'>} ctx - Services
 * @param {Pick<FastifyRequest,'auth'>} request - Caller
 * @param {Job} job - Updated job
 * @returns {Promise<Job>}
 * The updated job with its parent reference scoped to the caller.
 */
export const mutationResult = async (ctx, request, job) => {
  const [visible] = await withVisibleParents(ctx.services, authOf(request), [
    job,
  ]);
  return visible;
};

/**
 * @param {Pick<FastifyRequest,'auth'>} request - Queue request
 * @returns {boolean} Whether the caller may override the provider account.
 */
export function mayChangeAccount(request) {
  const auth = authOf(request);
  return !isPerson(auth) || auth.role === 'admin';
}

/** @param {Pick<FastifyRequest,'auth'>} request - Queue request
 * @param {{accountId?:string|null,accountFailover?:boolean}} body - Override
 */
export function checkAccount(request, body) {
  if (
    !mayChangeAccount(request) &&
    (body.accountId !== undefined || body.accountFailover !== undefined)
  ) {
    throw forbidden('Only an owner can change accounts');
  }
}
/** Vespiary's own agent gets a fixed number of tries at failed work. People,
 * and the programs they drive, decide for themselves.
 * @template T
 * @param {{services:Services,auth:{role:string}}} call - Who asks
 * @param {string|null|undefined} id - Job that would run again
 * @param {() => Promise<T>} run - What queues it
 * @returns {Promise<T>} Its result */
export const counted = ({ services, auth }, id, run) =>
  id && auth.role === 'orchestrator'
    ? /** @type {Promise<T>} */ (services.queue.limitTries(id, run))
    : run();

/** The same for a new job that does failed work again.
 * @template T
 * @param {{services:Services,auth:{role:string}}} call - Who asks
 * @param {Record<string,unknown>} input - New job, not validated yet
 * @param {() => Promise<T>} run - What queues it
 * @returns {Promise<T>} Its result */
export const countedNew = async (call, input, run) => {
  if (call.auth.role !== 'orchestrator') {
    return run();
  }
  const id = await call.services.queue.redone(input);
  return counted(call, id, run);
};

export const againBody = z.strictObject({
  ...accountFields,
  startFresh: z.boolean().optional(),
  sameCommit: z.boolean().optional(),
});

/**
 * Run a job again within the caller's project scope.
 * @param {RouteContext} ctx - Services
 * @param {FastifyRequest} request - Caller
 * @returns {Promise<{ mode: string, job: Job }>}
 * The mode is `resumed`, `retried` or `new`.
 */
export const againJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(againBody, request.body, 'body');
  checkAccount(request, body);
  await assertMayChangeJob(ctx, request, id);
  const auth = authOf(request);
  const actor = actorOf(request);
  const { mode, job, approvalRef } = await counted(
    { services: ctx.services, auth },
    id,
    () =>
      runAgain(
        ctx.services,
        id,
        { actor, ...body, release: auth.role === 'admin' },
        async input => {
          const queuer = await rerunActor(ctx, auth, actor, input.project);
          return enqueueFor(ctx.services, auth, input, queuer);
        }
      )
  );
  await audit(ctx.services, request, {
    action: 'job.run-again',
    target: job.id,
    data: { source: id, mode, approvalRef, ...body },
  });
  const visible = await mutationResult(ctx, request, job);
  return { mode, job: visible };
};

import { z } from 'zod';

import { forbidden } from '#core/errors.mjs';
import { enqueueFor } from '#runners/hold.mjs';
import { accountFields } from '#services/queue/account.mjs';

import { audit, batchAudit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import { assertMayIn, isPerson } from '../auth/rights.mjs';
import { visibleProject } from '../auth/scope/visibility.mjs';
import { idParams, validate } from '../validation.mjs';
import {
  assertMayChangeJob,
  checkAccount,
  counted,
  countedNew,
  mutationResult,
} from './queue-again.mjs';
import { enqueueActor, rerunActor } from './queue-links.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

export const rerunBody = z.strictObject(accountFields);

/**
 * The fields of a new job only an owner sets: whose paid
 * account it spends, the node it must run on, the node labels and the GPU
 * that steer it to particular nodes, which job it belongs to, and free
 * metadata other parts of Vespiary read.
 */
const OWNER_FIELDS = /** @type {const} */ ([
  'accountId',
  'accountFailover',
  'nodeAffinity',
  'labels',
  'gpu',
  'cpu',
  'parentId',
  'parent',
  'followUpOf',
  'dependsOn',
  'metadata',
]);

/**
 * Throws unless somebody who is not an owner may queue this job: in one of
 * their projects, and with none of `OWNER_FIELDS`.
 *
 * @param {Pick<RouteContext,'services'>} ctx - The route context
 * @param {Auth} auth - The caller, who acts as a person and is no admin
 * @param {Record<string, unknown>} body - The job
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN` when it may not
 */
export const assertPersonMayEnqueue = async (ctx, auth, body) => {
  const owners = OWNER_FIELDS.filter(field => !isUnset(body[field]));

  if (owners.length > 0) {
    throw forbidden(
      `only an owner can set ${owners.join(', ')} when queueing${auth.via === 'web' ? ' from the dashboard' : ''}`
    );
  }

  if (typeof body.project === 'string') {
    const target = await visibleProject(ctx.services, auth, body.project);

    assertMayIn(auth, 'queue', target);
  }
};

/**
 * Whether a field of a new job asks for nothing: missing, null, `false`, an
 * empty list or an empty object, as the dashboard's form sends them.
 *
 * @param {unknown} value - The value
 * @returns {boolean} True when it asks for nothing
 */
const isUnset = value =>
  value === undefined ||
  value === null ||
  value === false ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0);

/**
 * Enqueues a job; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The job (201)
 */
export const enqueue = async (ctx, request, reply) => {
  const auth = authOf(request);
  const body = /** @type {Record<string, unknown>} */ (request.body ?? {});

  if (isPerson(auth) && auth.role !== 'admin') {
    await assertPersonMayEnqueue(ctx, auth, body);
    delete body.accountId;
    delete body.accountFailover;
  }

  const actor = await enqueueActor(ctx, request, auth, body);
  const { job, approvalRef } = await countedNew(
    { services: ctx.services, auth },
    body,
    () => enqueueFor(ctx.services, auth, /** @type {any} */ (body), actor)
  );

  await audit(ctx.services, request, {
    action: 'job.enqueue',
    target: job.id,
    data: {
      project: job.projectId,
      title: job.title,
      priority: job.priority,
      linkedIssues: job.links?.issues.length ?? 0,
      approvalRef,
      origin: body.parent ?? body.followUpOf,
      reason: body.reason,
    },
  });

  reply.status(201);

  return mutationResult(ctx, request, job);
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
export const rerunJob = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  const choice = validate(rerunBody, request.body, 'body');
  checkAccount(request, choice);
  await assertMayChangeJob(ctx, request, id);

  const auth = authOf(request);
  const input = await ctx.services.queue.rerunInput(id, {
    ...choice,
    release: auth.role === 'admin',
  });
  const who = await rerunActor(ctx, auth, actorOf(request), input.project);
  const { job, approvalRef } = await counted(
    { services: ctx.services, auth },
    id,
    () => enqueueFor(ctx.services, auth, input, who)
  );

  await audit(ctx.services, request, {
    action: 'job.rerun',
    target: job.id,
    data: {
      rerunOf: id,
      batch: batchAudit(request),
      project: job.projectId,
      title: job.title,
      approvalRef,
    },
  });

  reply.status(201);

  return mutationResult(ctx, request, job);
};

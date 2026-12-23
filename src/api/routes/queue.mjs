import { z } from 'zod';

import { forbidden } from '#core/errors.mjs';
import { enqueueFor } from '#runners/hold.mjs';
import {
  JOB_STATES,
  QUEUE_LIST_LIMIT,
  RELATION_FILTERS,
} from '#services/constants.mjs';
import { bulkFields } from '#services/jobs.mjs';
import { listView, viewJobs } from '#services/list-view.mjs';
import { accountFields } from '#services/queue/account.mjs';
import { modelPatchSchema, modelSchema } from '#services/queue/model.mjs';
import { prioritySchema } from '#services/utils.mjs';

import { requireAction, requireAdmin, requireRead } from '../auth/guard.mjs';
import { assertMayIn } from '../auth/rights.mjs';
import {
  readScope,
  visibleProject,
  withVisibleParents,
} from '../auth/scope.mjs';
import {
  actorOf,
  audit,
  authOf,
  batchAudit,
  idParams,
  jobSearchQuery,
  mountRoutes,
  validate,
} from '../helpers.mjs';
import { expectedVersion } from '../revision.mjs';
import {
  againJob,
  checkAccount,
  mayChangeAccount,
  assertMayChangeJob,
  mutationResult,
} from './queue-again.mjs';
import { enqueueActor, rerunActor } from './queue-links.mjs';
import { nodeRoute } from './queue-node.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  state: z.enum(JOB_STATES).optional(),
  project: z.string().min(1).optional(),
  relation: z.enum(RELATION_FILTERS).optional(),
  view: listView,
  q: jobSearchQuery,
  after: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(QUEUE_LIST_LIMIT).optional(),
});

export const clearBody = z.strictObject({
  ...bulkFields,
  project: z.string().min(1).optional(),
  state: z.enum(['queued', 'parked']).optional(),
});

export const cancelBody = z.strictObject({
  cascade: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

export { againBody } from './queue-again.mjs';

export const rerunBody = z.strictObject(accountFields);

export const moveBody = z.strictObject({
  to: z.enum(['up', 'down', 'top', 'bottom']),
});

export const priorityBody = z.strictObject({ priority: prioritySchema });

/**
 * The queue in scheduling order, each job with its position; of the caller's
 * projects only, positions included, when it is limited to some.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns The queued jobs and visible counts
 */
const listQueue = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projectIds = await readScope(ctx.services, auth);
  if (query.project && projectIds) {
    await visibleProject(ctx.services, auth, query.project);
  }

  const filters = { ...query, projectIds };
  const { jobs: queued, ...counts } = await ctx.services.queue.page(filters);
  const jobs = await withVisibleParents(ctx.services, auth, queued);
  const nodes = await ctx.services.nodes.list();
  const held = await ctx.services.queue.holds(nodes, filters);
  return {
    jobs: viewJobs(jobs, query.view),
    ...counts,
    held,
  };
};

/**
 * The fields of a new job only an owner sets from the dashboard: whose paid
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
  'parentId',
  'parent',
  'followUpOf',
  'dependsOn',
  'metadata',
]);

/**
 * Throws unless a dashboard session that is not an owner's may queue this
 * job: in one of its person's projects, and with none of `OWNER_FIELDS`.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller, a dashboard session that is not an admin
 * @param {Record<string, unknown>} body - The job
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN` when it may not
 */
const assertPersonMayEnqueue = async (ctx, auth, body) => {
  const owners = OWNER_FIELDS.filter(field => !isUnset(body[field]));

  if (owners.length > 0) {
    throw forbidden(
      `only an owner can set ${owners.join(', ')} when queueing from the dashboard`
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
const enqueue = async (ctx, request, reply) => {
  const auth = authOf(request);
  const body = /** @type {Record<string, unknown>} */ (request.body ?? {});

  if (auth.via === 'web' && auth.role !== 'admin') {
    await assertPersonMayEnqueue(ctx, auth, body);
    delete body.accountId;
    delete body.accountFailover;
  }

  const actor = await enqueueActor(ctx, request, auth, body);
  const { job, approvalRef } = await enqueueFor(
    ctx.services,
    auth,
    /** @type {any} */ (body),
    actor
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
 * Cancels every queued (or parked) job, optionally of one project.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ cancelled: number } | {count:number,expected:string}>} How many jobs were cancelled
 */
const clearQueue = async (ctx, request) => {
  const body = validate(clearBody, request.body, 'body');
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
const cancelJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(cancelBody, request.body, 'body');
  await assertMayChangeJob(ctx, request, id);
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
const control = action =>
  async function controlHandler(ctx, request) {
    const { id } = validate(idParams, request.params, 'params');

    await assertMayChangeJob(ctx, request, id);

    // Only an admin may release a job held for a remote runner's approval.
    const release = authOf(request).role === 'admin';
    const choice =
      action === 'park' ? {} : validate(rerunBody, request.body ?? {}, 'body');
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

  const choice = validate(rerunBody, request.body, 'body');
  checkAccount(request, choice);
  await assertMayChangeJob(ctx, request, id);

  const auth = authOf(request);
  const input = await ctx.services.queue.rerunInput(id, {
    ...choice,
    release: auth.role === 'admin',
  });
  const { job, approvalRef } = await enqueueFor(
    ctx.services,
    auth,
    input,
    rerunActor(auth, actorOf(request))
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

  await assertMayChangeJob(ctx, request, id);

  const job = await ctx.services.queue.move(id, to, actorOf(request));

  await audit(ctx.services, request, {
    action: 'job.move',
    target: id,
    data: { to },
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
const setModel = async (ctx, request) => {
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

  await assertMayChangeJob(ctx, request, id);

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
    preHandler: requireAdmin(),
    handler: clearQueue,
  },
  {
    method: 'POST',
    url: '/jobs/:id/cancel',
    preHandler: requireAction('queue'),
    handler: cancelJob,
  },
  .../** @type {const} */ (['park', 'resume', 'retry']).map(action => ({
    method: /** @type {const} */ ('POST'),
    url: `/jobs/:id/${action}`,
    preHandler: requireAction('queue'),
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
    preHandler: requireAction('queue'),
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
    preHandler: requireAction('queue'),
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

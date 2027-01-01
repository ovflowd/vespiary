import { z } from 'zod';

import { isGranted } from '#access/groups.mjs';
import { jobFileSource } from '#cluster/job-files.mjs';
import { forbidden, notFound } from '#core/errors.mjs';
import { enrollmentTarget } from '#git/queue/policy.mjs';
import { jobWithCi } from '#services/ci.mjs';
import { JOB_STATES, RELATION_FILTERS } from '#services/constants.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { removeSchema } from '#services/jobs.mjs';
import { listView, viewJobs } from '#services/list-view.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import {
  requireAction,
  requireRead,
  requireReadOrOwnJob,
} from '../auth/guard.mjs';
import { isPerson, principalOf } from '../auth/rights.mjs';
import {
  assertSeesJob,
  listProjectScope,
  visibleJob,
  withVisibleParents,
} from '../auth/scope/visibility.mjs';
import {
  AUDIT_DELETED_IDS,
  DEFAULT_TAIL_LINES,
  MAX_JOB_IDS,
  MAX_JOB_PAGE,
  MAX_TAIL_LINES,
} from '../constants.mjs';
import { follow } from '../job-follow.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import {
  jobSearchQuery,
  queryFlag,
  queryList,
  samplesQuery,
} from '../query-schemas.mjs';
import { idParams, validate } from '../validation.mjs';
import { PUSH_ROUTES } from './job-push.mjs';
import { jobResources } from './job-resources.mjs';
import { REVIEW_ROUTES } from './job-review.mjs';
import { ownView, STACK_ROUTES } from './job-stack.mjs';
import { MERGE_ROUTES } from './merge-queue.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { JobFileKind } from '#cluster/types.d.ts' */

export const listQuery = z
  .object({
    state: z
      .union([z.enum(JOB_STATES), z.array(z.enum(JOB_STATES))])
      .optional()
      .transform(value => (value === undefined ? undefined : [value].flat())),
    project: z.string().min(1).optional(),
    parent: z.string().min(1).optional(),
    relation: z.enum(RELATION_FILTERS).optional(),
    ids: queryList.refine(
      ids => (ids?.length ?? 0) <= MAX_JOB_IDS,
      `at most ${MAX_JOB_IDS} ids`
    ),
    view: listView,
    q: jobSearchQuery,
    offset: z.coerce.number().int().min(0).max(2147483647).optional(),
    before: idCursor.optional(),
    after: idCursor.optional(),
    limit: z.coerce.number().int().min(1).max(MAX_JOB_PAGE).optional(),
  })
  .refine(query => !(query.before && query.after), {
    message: 'pass before or after, not both',
  });

export const tailQuery = z
  .object({
    before: z.coerce.number().int().positive().optional(),
    tail: z.coerce.number().int().min(0).max(MAX_TAIL_LINES).optional(),
    paged: queryFlag,
    follow: queryFlag,
  })
  .refine(q => !q.follow || !q.before, 'cannot follow an older page');

/**
 * Jobs filtered by state, project, parent and search text, paged with `before` (older) or
 * `after` (newer) and `limit`, with how many match and how many of those are
 * newer than the page; of the caller's projects only, when it is limited to
 * some, and naming no parent out of them. With `view=summary` each job has
 * only what a list shows.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ jobs: unknown[], total: number, offset: number }>} The
 * matching jobs
 */
const listJobs = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projectIds = await listProjectScope(ctx.services, auth, query.project);

  const page = await ctx.services.jobs.page({
    state: query.state,
    project: query.project,
    projectIds,
    parentId: query.parent,
    ids: query.ids,
    q: query.q,
    relation: query.relation,
    offset: query.offset,
    before: query.before,
    after: query.after,
    limit: query.limit,
  });
  const jobs = await withVisibleParents(ctx.services, auth, page.jobs);

  const decorated = await ctx.services.ci.decorate(jobs);
  return {
    ...page,
    jobs: viewJobs(decorated, query.view),
  };
};

/**
 * What a deletion has to pass for a caller who does not manage every project:
 * every job it names is in one they manage.
 *
 * @param {Pick<RouteContext,'services'>} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {Promise<((projectIds: string[]) => void) | undefined>} The check,
 * none for an owner or the CLI
 */
export const managedOnly = async (ctx, auth) => {
  if (!isPerson(auth) || auth.role === 'admin') {
    return;
  }

  const person = principalOf(auth);
  const projects = await ctx.services.projects.list();
  const names = new Map(projects.map(({ id, name }) => [id, name]));

  return projectIds => {
    const all = projectIds.every(id =>
      isGranted(person, 'manage', { id, name: names.get(id) ?? id })
    );

    if (!all) {
      throw forbidden(
        'You may not manage every project these jobs are in, so none was deleted'
      );
    }
  };
};

/**
 * Deletes one finished job from the history.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ deleted: number, ids: string[] }>} The deleted job
 */
const deleteJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  await assertSeesJob(ctx.services, auth, id);
  const check = await managedOnly(ctx, auth);
  const result = await ctx.services.jobs.removeOne(id, actorOf(request), {
    check,
  });

  await audit(ctx.services, request, { action: 'job.delete', target: id });

  return result;
};

/**
 * Deletes finished jobs from the history: the ids named, or every one
 * matching a project and states.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ deleted: number, ids: string[] } | {count: number, expected: string, items: {title:string,detail:string}[]}>} The deleted jobs
 */
const deleteJobs = async (ctx, request) => {
  const body = validate(removeSchema, request.body, 'body');
  const check = await managedOnly(ctx, authOf(request));
  if (body.preview) {
    return ctx.services.jobs.preview(body, { check });
  }

  const result = await ctx.services.jobs.remove(body, actorOf(request), {
    idOnly: true,
    check,
  });

  await audit(ctx.services, request, {
    action: 'jobs.delete',
    target: 'project' in body ? (body.project ?? null) : null,
    data: {
      ...('ids' in body
        ? { scope: 'selected', selected: body.ids }
        : {
            scope: 'matching',
            project: body.project,
            state: body.state,
            q: body.q,
          }),
      deleted: result.deleted,
      ids: result.ids.slice(0, AUDIT_DELETED_IDS),
    },
  });

  return result;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - Who asks
 * @param {Job} job - The job
 * @returns {Promise<Record<string, unknown>>} Why it has not started, as far
 * as they may know it
 */
const whyQueued = async (ctx, auth, job) => {
  if (job.state !== 'queued') {
    return {};
  }

  const waitsForLanding = await ctx.services.queue.landingWait(job.id);

  if (waitsForLanding || auth.role !== 'admin') {
    return { waitsForLanding };
  }

  const { reason, until } = await ctx.services.accounts.resolve(job.provider, {
    pinned: job.accountId,
    accountFailover: job.metadata.accountFailover === true,
  });

  if (reason) {
    return { accountHold: reason, accountHoldUntil: until };
  }

  const nodes = await ctx.services.nodes.list();
  const hold = await ctx.services.queue.jobHold(job.id, nodes);

  return hold ? { accountHold: hold } : {};
};

/**
 * A job by id; a job's own token may read it too.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const getJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const job = await visibleJob(ctx.services, auth, id);
  const [shown] = await withVisibleParents(ctx.services, auth, [job]);

  await ctx.services.queue.explainRetries([shown]);
  const resources = await jobResources(ctx, job);
  const catalog = await ctx.services.kv.get('catalog-jobs', id);
  const decorated = await jobWithCi(ctx.services, shown, auth.role === 'admin');
  if (auth.role === 'agent') {
    return {
      ...ownView(decorated),
      resources,
      ...(catalog ? { catalog } : {}),
    };
  }
  const stack = await ctx.services.jobs.tree(job);
  const waiting = await whyQueued(ctx, auth, job);
  let queueTarget;
  if (
    job.state === 'succeeded' &&
    (job.kind === 'agent' || job.kind === 'review')
  ) {
    const project = await ctx.services.projects.get(job.projectId);
    if (project.sourceKind === 'git') {
      const workId =
        job.kind === 'review' && job.parentId ? job.parentId : job.id;
      const { builtFor, reason } = await enrollmentTarget(ctx, project, workId);
      queueTarget = { base: builtFor, reason };
    }
  }
  const resultSummary = await ctx.services.jobs.reportPreview(job);
  return {
    ...decorated,
    queueTarget,
    resultSummary,
    ...waiting,
    stack,
    resources,
    ...(catalog ? { catalog } : {}),
  };
};

/**
 * A handler for the tail (or, with `?follow`, the stream) of a job file.
 *
 * @param {JobFileKind} kind - Agent output, stderr or setup log
 * @returns {RouteSpec['handler']} The handler
 */
const readJobFile = kind =>
  async function jobFileHandler(ctx, request, reply) {
    const { id } = validate(idParams, request.params, 'params');
    const query = validate(tailQuery, request.query, 'query');
    const tail = query.tail ?? DEFAULT_TAIL_LINES;

    await assertSeesJob(ctx.services, authOf(request), id);

    if (query.follow) {
      await follow(ctx, {
        request,
        reply,
        jobId: id,
        kind,
        paged: query.paged,
        tail,
      });

      return;
    }

    const source = await jobFileSource(ctx, id, kind);
    if (query.before !== undefined || query.paged) {
      return source.tail(
        tail,
        false,
        typeof query.before === 'number'
          ? query.before
          : Number.MAX_SAFE_INTEGER
      );
    }
    const result = await source.tail(tail);

    reply.type('text/plain; charset=utf-8');

    return result.text;
  };

/**
 * Reads a job's result document.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<string>} The Markdown result
 */
const getResult = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  await assertSeesJob(ctx.services, authOf(request), id);

  const text = await ctx.services.jobs.readResult(
    id,
    authOf(request).role !== 'agent'
  );

  if (text === null) {
    throw notFound(`job ${id} has no result yet`);
  }

  reply.type('text/markdown; charset=utf-8');

  return text;
};

/**
 * A job's token usage, in total and per model.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ jobId: string, totals: unknown, byModel: unknown }>} The
 * usage
 */
const getUsage = async (ctx, request) => {
  const { usage } = ctx.services;
  const { id } = validate(idParams, request.params, 'params');

  await visibleJob(ctx.services, authOf(request), id);

  const totals = await usage.totals({ jobId: id });
  const byModel = await usage.summary({ by: 'model', jobId: id });

  return { jobId: id, totals, byModel };
};

/**
 * A job's resource samples.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ samples: unknown[] }>} The samples
 */
const getSamples = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const query = validate(samplesQuery, request.query, 'query');

  await assertSeesJob(ctx.services, authOf(request), id);

  const samples = await ctx.services.samples.list({
    subjectKind: 'job',
    subjectId: id,
    ...query,
  });

  return { samples };
};

const ownJob = requireReadOrOwnJob();

/** @type {RouteSpec[]} */
const ROUTES = [
  ...REVIEW_ROUTES,
  ...STACK_ROUTES,
  ...PUSH_ROUTES,
  ...MERGE_ROUTES,
  {
    method: 'GET',
    url: '/jobs',
    config: { etag: true },
    preHandler: requireRead(),
    handler: listJobs,
  },
  {
    method: 'POST',
    url: '/jobs/delete',
    preHandler: requireAction('manage'),
    handler: deleteJobs,
  },
  {
    method: 'DELETE',
    url: '/jobs/:id',
    preHandler: requireAction('manage'),
    handler: deleteJob,
  },
  { method: 'GET', url: '/jobs/:id', preHandler: ownJob, handler: getJob },
  {
    method: 'GET',
    url: '/jobs/:id/output',
    config: { sessionProof: 'view' },
    preHandler: ownJob,
    handler: readJobFile('output'),
  },
  {
    method: 'GET',
    url: '/jobs/:id/log',
    config: { sessionProof: 'view' },
    preHandler: ownJob,
    handler: readJobFile('log'),
  },
  {
    method: 'GET',
    url: '/jobs/:id/setup',
    config: { sessionProof: 'view' },
    preHandler: ownJob,
    handler: readJobFile('setup'),
  },
  {
    method: 'GET',
    url: '/jobs/:id/result',
    preHandler: ownJob,
    handler: getResult,
  },
  {
    method: 'GET',
    url: '/jobs/:id/usage',
    preHandler: ownJob,
    handler: getUsage,
  },
  {
    method: 'GET',
    url: '/jobs/:id/samples',
    preHandler: ownJob,
    handler: getSamples,
  },
];

/**
 * Job reads (lists, details, output, stderr and setup log tails, results, usage and
 * samples) and deleting finished jobs from the history.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerJobRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

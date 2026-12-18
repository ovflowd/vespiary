import { z } from 'zod';

import { nodeHealth } from '#cluster/health.mjs';
import { jobFileSource } from '#cluster/job-files.mjs';
import { notFound } from '#core/errors.mjs';
import { every } from '#core/schedule.mjs';
import { launchLimits } from '#executor/controls.mjs';
import { waitingForMemory } from '#executor/limits.mjs';
import { pushJob } from '#executor/push-job.mjs';
import { FINISHED_STATES, JOB_STATES } from '#services/constants.mjs';
import { removeSchema } from '#services/jobs.mjs';
import { scrubText } from '#services/logs.mjs';

import {
  requireAdmin,
  requireRead,
  requireReadOrOwnJob,
} from '../auth/guard.mjs';
import {
  accessHolds,
  assertSeesJob,
  readScope,
  visibleJob,
  visibleProject,
  withVisibleParents,
} from '../auth/scope.mjs';
import {
  AUDIT_DELETED_IDS,
  DEFAULT_TAIL_LINES,
  FOLLOW_POLL_MS,
  MAX_JOB_PAGE,
  MAX_TAIL_LINES,
} from '../constants.mjs';
import {
  actorOf,
  audit,
  authOf,
  idParams,
  jobSearchQuery,
  mountRoutes,
  queryFlag,
  samplesQuery,
  validate,
} from '../helpers.mjs';
import { openSse } from '../sse.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/** @import { Job } from '#services/types.d.ts' */
/** @import { JobFileKind } from '#cluster/types.d.ts' */

const FINISHED = new Set(/** @type {readonly string[]} */ (FINISHED_STATES));

export const listQuery = z
  .object({
    state: z
      .union([z.enum(JOB_STATES), z.array(z.enum(JOB_STATES))])
      .optional()
      .transform(value => (value === undefined ? undefined : [value].flat())),
    project: z.string().min(1).optional(),
    parent: z.string().min(1).optional(),
    q: jobSearchQuery,
    before: z.string().min(1).optional(),
    after: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_JOB_PAGE).optional(),
  })
  .refine(query => !(query.before && query.after), {
    message: 'pass before or after, not both',
  });

export const tailQuery = z.object({
  tail: z.coerce.number().int().min(0).max(MAX_TAIL_LINES).optional(),
  follow: queryFlag,
});

/**
 * Streams a job file as SSE `chunk` events (initial tail, then appended
 * complete lines) until the job is finished and fully read, then sends `end`.
 * A satellite's job is read over its tunnel. It ends early once the caller's
 * session, token or permissions change (`accessHolds`).
 *
 * @param {RouteContext} ctx - The route context
 * @param
 * {{ request: FastifyRequest, reply: FastifyReply, jobId: string, kind: JobFileKind, tail: number }}
 * target - The request and reply, the job, which file and how many lines to
 * start with
 * @returns {Promise<void>}
 */
const follow = async (ctx, { request, reply, jobId, kind, tail }) => {
  const { jobs } = ctx.services;
  const source = await jobFileSource(ctx, jobId, kind);
  const initial = await source.tail(tail, true);
  const holds = await accessHolds(ctx.services, authOf(request));
  const stream = openSse(request, reply, { streams: ctx.streams });

  if (initial.text) {
    stream.send({ event: 'chunk', data: { text: initial.text } });
  }

  let offset = initial.size ?? 0;

  /**
   * Sends appended lines, or ends the stream once the job finished and
   * nothing is left to read.
   *
   * @returns {Promise<void>}
   */
  const poll = async () => {
    const holding = await holds();

    if (!holding) {
      stream.close();
    }

    if (stream.closed()) {
      return;
    }

    const job = await jobs.get(jobId);
    const finished = FINISHED.has(job.state);
    const chunk = await source.from(offset, finished);

    offset = chunk.offset ?? offset;

    if (chunk.text) {
      stream.send({ event: 'chunk', data: { text: chunk.text } });

      return;
    }

    if (finished) {
      stream.send({ event: 'end', data: { state: job.state } });
      stream.close();
    }
  };

  const timer = every(FOLLOW_POLL_MS, poll, error => {
    request.log.warn({ err: error, jobId }, 'follow failed');
    stream.close();
  });

  stream.onClose(() => clearInterval(timer));
};

/**
 * Jobs filtered by state, project, parent and search text, paged with `before` (older) or
 * `after` (newer) and `limit`, with how many match and how many of those are
 * newer than the page; of the caller's projects only, when it is limited to
 * some, and naming no parent out of them.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ jobs: unknown[], total: number, offset: number }>} The
 * matching jobs
 */
const listJobs = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projectIds = await readScope(ctx.services, auth);

  if (query.project && projectIds) {
    await visibleProject(ctx.services, auth, query.project);
  }

  const page = await ctx.services.jobs.page({
    state: query.state,
    project: query.project,
    projectIds,
    parentId: query.parent,
    q: query.q,
    before: query.before,
    after: query.after,
    limit: query.limit,
  });
  const jobs = await withVisibleParents(ctx.services, auth, page.jobs);

  return { ...page, jobs };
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
  const result = await ctx.services.jobs.removeOne(id, actorOf(request));

  await audit(ctx.services, request, { action: 'job.delete', target: id });

  return result;
};

/**
 * Deletes finished jobs from the history: the ids named, or every one
 * matching a project and states.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ deleted: number, ids: string[] } | {count: number, expected: string}>} The deleted jobs
 */
const deleteJobs = async (ctx, request) => {
  const body = validate(removeSchema, request.body, 'body');
  if (body.preview) {
    return ctx.services.jobs.preview(body);
  }

  const result = await ctx.services.jobs.remove(body, actorOf(request), {
    idOnly: true,
  });

  await audit(ctx.services, request, {
    action: 'jobs.delete',
    target: 'project' in body ? (body.project ?? null) : null,
    data: {
      ...('ids' in body ? {} : body),
      deleted: result.deleted,
      ids: result.ids.slice(0, AUDIT_DELETED_IDS),
    },
  });

  return result;
};

/**
 * Memory is the blocker only when every matching online node is waiting.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Job} job - The visible job
 * @returns {Promise<boolean>} Whether the job is waiting for memory
 */
const memoryWait = async (ctx, job) => {
  const now = ctx.clock.now();
  if (job.state !== 'queued' || (job.availableAt ?? 0) > now) {
    return false;
  }
  const nodes = await ctx.services.nodes.list();
  const eligible = nodes.filter(
    node =>
      !node.draining &&
      node.capabilities.includes('agents') &&
      nodeHealth(node, now) === 'online' &&
      (!job.nodeAffinity || job.nodeAffinity === node.id) &&
      job.labels.every(label => node.labels.includes(label))
  );
  return (
    eligible.length > 0 &&
    eligible.every(node =>
      node.id === ctx.nodeId
        ? waitingForMemory.has(ctx.services)
        : node.stats.waitingForMemory === true
    )
  );
};

/**
 * Preserve an explicit null (unlimited) even when a finite ceiling was requested.
 * @param {Record<string,unknown>|undefined} data - Normalized counters
 * @param {z.output<typeof launchLimits>|undefined} limits - Launch snapshot
 */
const sampledCeilings = (data = {}, limits) => ({
  memoryMax: Object.hasOwn(data, 'memoryMax')
    ? data.memoryMax
    : (limits?.memoryMax ?? null),
  tasksMax: Object.hasOwn(data, 'tasksMax')
    ? data.tasksMax
    : (limits?.tasksMax ?? null),
});

/**
 * @param {import('#services/types.d.ts').Sample|null} last - Executing node sample
 * @param {z.output<typeof launchLimits>|undefined} limits - Launch snapshot
 */
const usageFields = (last, limits) => ({
  memoryBytes: last?.rssBytes ?? null,
  tasks: last?.data.tasks ?? null,
  ...sampledCeilings(last?.data, limits),
  cpuQuota: limits?.cpuQuota ?? null,
  limitState: limits?.state ?? 'unknown',
  detached: limits?.detached ?? last?.data.source === 'proc',
});

/**
 * @param {RouteContext} ctx - Services
 * @param {import('#services/types.d.ts').Job} job - Requested job
 */
const jobResources = async (ctx, job) => {
  const { id } = job;
  const [start, lease] = await Promise.all(
    ['job.started', 'job.leased'].map(type =>
      ctx.services.eventsLog.latest(type, { subjectId: id })
    )
  );
  const current =
    start &&
    start.id > (lease?.id ?? 0) &&
    !['queued', 'leased'].includes(job.state)
      ? start
      : null;
  const limits = launchLimits.safeParse(current?.data.limits).data;
  let last = null;
  if (current) {
    const [sample] = await ctx.services.samples.list({
      subjectKind: 'job',
      subjectId: id,
      limit: 1,
      since: current.at,
    });
    if (sample && sample.nodeId === current.data.nodeId) {
      last = sample;
    }
  }
  const waiting = await memoryWait(ctx, job);
  return { ...usageFields(last, limits), waitingForMemory: waiting };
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

  const resources = await jobResources(ctx, job);
  return { ...shown, resources };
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
      await follow(ctx, { request, reply, jobId: id, kind, tail });

      return;
    }

    const source = await jobFileSource(ctx, id, kind);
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

  const text = await ctx.services.jobs.readResult(id);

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
  {
    method: 'POST',
    url: '/jobs/:id/push',
    preHandler: requireAdmin(),
    /**
     * Publishes one saved branch with the project's current account.
     *
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Job id and actor
     * @returns {Promise<import('#services/types.d.ts').Job>} Updated job
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      let job;
      try {
        job = await pushJob(ctx, id);
      } catch (error) {
        const reason = scrubText(/** @type {Error} */ (error).message);
        await audit(ctx.services, request, {
          action: 'job.push.failed',
          target: id,
          data: { reason },
        });
        throw error;
      }
      await audit(ctx.services, request, { action: 'job.push', target: id });
      return job;
    },
  },
  { method: 'GET', url: '/jobs', preHandler: requireRead(), handler: listJobs },
  {
    method: 'POST',
    url: '/jobs/delete',
    preHandler: requireAdmin(),
    handler: deleteJobs,
  },
  {
    method: 'DELETE',
    url: '/jobs/:id',
    preHandler: requireAdmin(),
    handler: deleteJob,
  },
  { method: 'GET', url: '/jobs/:id', preHandler: ownJob, handler: getJob },
  {
    method: 'GET',
    url: '/jobs/:id/output',
    preHandler: ownJob,
    handler: readJobFile('output'),
  },
  {
    method: 'GET',
    url: '/jobs/:id/log',
    preHandler: ownJob,
    handler: readJobFile('log'),
  },
  {
    method: 'GET',
    url: '/jobs/:id/setup',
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

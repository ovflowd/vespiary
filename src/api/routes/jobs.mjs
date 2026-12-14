import { z } from 'zod';

import { notFound } from '#core/errors.mjs';
import { readFrom } from '#core/fs.mjs';
import { every } from '#core/schedule.mjs';
import { FINISHED_STATES, JOB_STATES } from '#services/constants.mjs';

import { requireRead, requireReadOrOwnJob } from '../auth/guard.mjs';
import {
  DEFAULT_TAIL_LINES,
  FOLLOW_POLL_MS,
  MAX_JOB_PAGE,
  MAX_TAIL_LINES,
} from '../constants.mjs';
import {
  idParams,
  mountRoutes,
  queryFlag,
  samplesQuery,
  validate,
} from '../helpers.mjs';
import { openSse } from '../sse.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/** @typedef {'output' | 'log'} JobFileKind */

const FINISHED = new Set(/** @type {readonly string[]} */ (FINISHED_STATES));

const listQuery = z.object({
  state: z
    .union([z.enum(JOB_STATES), z.array(z.enum(JOB_STATES))])
    .optional()
    .transform(value => (value === undefined ? undefined : [value].flat())),
  project: z.string().min(1).optional(),
  parent: z.string().min(1).optional(),
  before: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_JOB_PAGE).optional(),
});

const tailQuery = z.object({
  tail: z.coerce.number().int().min(0).max(MAX_TAIL_LINES).optional(),
  follow: queryFlag,
});

/**
 * The reader of a job file kind.
 *
 * @param {RouteContext} ctx - The route context
 * @param {JobFileKind} kind - Agent output or stderr log
 * @returns {RouteContext['services']['jobs']['readOutput']} The reader
 */
const readerOf = (ctx, kind) =>
  kind === 'output' ? ctx.services.jobs.readOutput : ctx.services.jobs.readLog;

/**
 * Streams a job file as SSE `chunk` events (initial tail, then appended
 * complete lines) until the job is finished and fully read, then sends `end`.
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
  const initial = await readerOf(ctx, kind)(jobId, { tail });
  const files = jobs.files(jobId);
  const path = kind === 'output' ? files.output : files.stderr;
  const stream = openSse(request, reply, { streams: ctx.streams });

  if (initial.text) {
    stream.send({ event: 'chunk', data: { text: initial.text } });
  }

  let offset = initial.size;

  /**
   * Sends appended lines, or ends the stream once the job finished and
   * nothing is left to read.
   *
   * @returns {Promise<void>}
   */
  const poll = async () => {
    if (stream.closed()) {
      return;
    }

    const chunk = await readFrom(path, offset);

    offset = chunk.offset;

    if (chunk.text) {
      stream.send({ event: 'chunk', data: { text: chunk.text } });

      return;
    }

    const job = await jobs.get(jobId);

    if (FINISHED.has(job.state)) {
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
 * Jobs filtered by state, project and parent, paged with `before` and `limit`.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ jobs: unknown[] }>} The matching jobs
 */
const listJobs = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const jobs = await ctx.services.jobs.list({
    state: query.state,
    project: query.project,
    parentId: query.parent,
    before: query.before,
    limit: query.limit,
  });

  return { jobs };
};

/**
 * A job by id; a job's own token may read it too.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const getJob = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.services.jobs.get(id);
};

/**
 * A handler for the tail (or, with `?follow`, the stream) of a job file.
 *
 * @param {JobFileKind} kind - Agent output or stderr log
 * @returns {RouteSpec['handler']} The handler
 */
const readJobFile = kind =>
  async function jobFileHandler(ctx, request, reply) {
    const { id } = validate(idParams, request.params, 'params');
    const query = validate(tailQuery, request.query, 'query');
    const tail = query.tail ?? DEFAULT_TAIL_LINES;

    if (query.follow) {
      await follow(ctx, { request, reply, jobId: id, kind, tail });

      return;
    }

    const result = await readerOf(ctx, kind)(id, { tail });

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
  const { usage, jobs } = ctx.services;
  const { id } = validate(idParams, request.params, 'params');

  await jobs.get(id);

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
  { method: 'GET', url: '/jobs', preHandler: requireRead(), handler: listJobs },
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
 * Job reads: lists, details, output and log tails, results, usage and
 * samples.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerJobRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

import { z } from 'zod';

import { jobChanges, jobFileDiff } from '#executor/job-changes.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireRead } from '../auth/guard.mjs';
import { visibleJob } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const jobDiffQuery = z.strictObject({
  path: z.string().min(1).max(4096),
});

/**
 * The commits and files of a job the caller may read.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The changes
 */
const getChanges = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const job = await visibleJob(ctx.services, authOf(request), id);

  return jobChanges(ctx, job);
};

/**
 * The diff of one file of a job the caller may read.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The diff
 */
const getDiff = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const job = await visibleJob(ctx.services, authOf(request), id);
  const { path } = validate(jobDiffQuery, request.query, 'query');

  return jobFileDiff(ctx, job, path);
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/jobs/:id/changes',
    preHandler: requireRead(),
    handler: getChanges,
  },
  {
    method: 'GET',
    url: '/jobs/:id/diff',
    preHandler: requireRead(),
    handler: getDiff,
  },
];

/**
 * Mounts the reads of what a job changed.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerJobChanges = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

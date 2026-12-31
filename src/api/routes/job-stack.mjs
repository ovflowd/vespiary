import { z } from 'zod';

import { audit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import { requireAction } from '../auth/guard.mjs';
import { visibleJob } from '../auth/scope/visibility.mjs';
import { validate, idParams } from '../validation.mjs';
import { assertMayChangeJob } from './queue-again.mjs';
/** @import {Job} from '#services/types.d.ts' */
/** @import {FastifyRequest} from 'fastify' */
/** @import {RouteSpec,RouteContext} from '../types.d.ts' */
export const stackBody = z.strictObject({ detached: z.boolean() });
/**
 * Omit related jobs from an agent's own job view.
 * @template {Job} T
 * @param {T} job - Job with any additional fields needed by its caller
 * @returns {Omit<T, 'relations' | 'relatedJobs' | 'children' | 'followUps'>} The agent's job view
 */
export const ownView = ({
  relations: _relations,
  relatedJobs: _relatedJobs,
  children: _children,
  followUps: _followUps,
  ...own
}) => own;

/** @type {RouteSpec[]} */
export const STACK_ROUTES = [
  {
    method: 'POST',
    url: '/jobs/:id/stack',
    preHandler: requireAction('steer'),
    /**
     * @param {RouteContext} ctx - Job services
     * @param {FastifyRequest} request - Admin request
     * @returns {Promise<{ id: string, detached: boolean }>}
     * The affected job id and whether it now stands on its own.
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const { detached } = validate(stackBody, request.body, 'body');
      const job = await visibleJob(ctx.services, authOf(request), id);
      // A stack holds jobs of one project only.
      await assertMayChangeJob(ctx, request, id, 'steer');
      const result = await ctx.services.jobs.setStack(
        job,
        detached,
        actorOf(request).by
      );
      await audit(ctx.services, request, {
        action: 'job.stack',
        target: id,
        data: result,
      });
      return result;
    },
  },
];

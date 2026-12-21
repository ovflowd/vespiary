import { z } from 'zod';

import { requireAdmin } from '../auth/guard.mjs';
import { visibleJob } from '../auth/scope.mjs';
import { validate, actorOf, audit, authOf, idParams } from '../helpers.mjs';
/** @import {FastifyRequest} from 'fastify' */
/** @import {RouteSpec,RouteContext} from '../types.d.ts' */
export const stackBody = z.strictObject({ detached: z.boolean() });
/** Agents see their own job, not the work around it.
 * @param {Record<string, any>} job - Decorated job */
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
    preHandler: requireAdmin(),
    /** @param {RouteContext} ctx - Job services
     * @param {FastifyRequest} request - Admin request */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const { detached } = validate(stackBody, request.body, 'body');
      const job = await visibleJob(ctx.services, authOf(request), id);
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

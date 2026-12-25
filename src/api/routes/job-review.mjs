import { z } from 'zod';

import { requireAdmin } from '../auth/guard.mjs';
import { audit, idParams, validate } from '../helpers.mjs';

/** @import {FastifyRequest} from 'fastify' */
/** @import {RouteContext, RouteSpec} from '../types.d.ts' */

export const reviewControl = z.strictObject({
  action: z.enum(['pause', 'resume', 'cancel', 'dismiss']),
});

/** @type {RouteSpec[]} */
export const REVIEW_ROUTES = [
  {
    method: 'POST',
    url: '/jobs/:id/review-loop',
    preHandler: requireAdmin(),
    /** @param {RouteContext} ctx - Services
     * @param {FastifyRequest} request - Administrator decision */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const { action } = validate(reviewControl, request.body, 'body');
      const result = await ctx.services.reviews.control(id, action);
      await audit(ctx.services, request, {
        action: `review.${action}`,
        target: result.id,
      });
      return result;
    },
  },
  {
    method: 'POST',
    url: '/jobs/:id/stop-autopilot',
    preHandler: requireAdmin(),
    /**
     * Stop future automatic rounds and record the administrator.
     * @param {RouteContext} ctx - Services
     * @param {FastifyRequest} request - Administrator request
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const result = await ctx.services.reviews.stop(id);
      await audit(ctx.services, request, {
        action: 'review.stop',
        target: result.id,
      });
      return result;
    },
  },
];

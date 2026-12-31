import { z } from 'zod';

import { hasErrorCode } from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { requireAction } from '../auth/guard.mjs';
import { idParams, validate } from '../validation.mjs';
import { assertMayChangeJob } from './queue-again.mjs';

/** @import {FastifyRequest} from 'fastify' */
/** @import {RouteContext, RouteSpec} from '../types.d.ts' */

export const reviewControl = z.strictObject({
  action: z.enum(['pause', 'resume', 'cancel', 'dismiss']),
});
export const dismissReviewLoops = z.strictObject({
  ids: z.array(idParams.shape.id).min(1),
});

/**
 * Apply one control, as who steers the job's project may, and record who did.
 * @param {RouteContext} ctx - Services
 * @param {FastifyRequest} request - Administrator decision
 * @param {string} id - Job
 * @param {z.infer<typeof reviewControl>['action']} action - Loop control
 * @returns {ReturnType<RouteContext['services']['reviews']['control']>}
 * The review series id and its resulting state.
 */
async function applyControl(ctx, request, id, action) {
  await assertMayChangeJob(ctx, request, id, 'steer');
  const result = await ctx.services.reviews.control(id, action);
  await audit(ctx.services, request, {
    action: `review.${action}`,
    target: result.id,
  });
  return result;
}

/** @type {RouteSpec[]} */
export const REVIEW_ROUTES = [
  {
    method: 'POST',
    url: '/jobs/:id/review-loop',
    preHandler: requireAction('steer'),
    /**
     * @param {RouteContext} ctx - Services
     * @param {FastifyRequest} request - Administrator decision
     * @returns {ReturnType<typeof applyControl>}
     * The review series id and its resulting state.
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const { action } = validate(reviewControl, request.body, 'body');
      return applyControl(ctx, request, id, action);
    },
  },
  {
    method: 'POST',
    url: '/review/loops/dismiss',
    preHandler: requireAction('steer'),
    /**
     * @param {RouteContext} ctx - Services
     * @param {FastifyRequest} request - Confirmed selection
     * @returns {Promise<{ dismissed: string[], skipped: string[] }>}
     * The series resolved by the batch and the series it skipped.
     */
    async handler(ctx, request) {
      const { ids } = validate(dismissReviewLoops, request.body, 'body');
      const dismissed = [];
      const skipped = [];
      for (const id of new Set(ids)) {
        try {
          await applyControl(ctx, request, id, 'dismiss');
          dismissed.push(id);
        } catch (error) {
          if (
            !hasErrorCode(error, 'E_CONFLICT') &&
            !hasErrorCode(error, 'E_FORBIDDEN') &&
            !hasErrorCode(error, 'E_NOT_FOUND')
          ) {
            throw error;
          }
          skipped.push(id);
        }
      }
      return { dismissed, skipped };
    },
  },
  {
    method: 'POST',
    url: '/jobs/:id/stop-autopilot',
    preHandler: requireAction('steer'),
    /**
     * Stop future automatic rounds and record the administrator.
     * @param {RouteContext} ctx - Services
     * @param {FastifyRequest} request - Administrator request
     * @returns {ReturnType<typeof applyControl>}
     * The review series id and its resulting state.
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      await assertMayChangeJob(ctx, request, id, 'steer');
      const result = await ctx.services.reviews.stop(id);
      await audit(ctx.services, request, {
        action: 'review.stop',
        target: result.id,
      });
      return result;
    },
  },
];

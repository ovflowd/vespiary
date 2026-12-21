import { z } from 'zod';

import { exportIssue } from '#git/followup-issue.mjs';
import { followupText } from '#services/review/followups.mjs';

import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { readScope } from '../auth/scope.mjs';
import { authOf, idParams, mountRoutes, validate } from '../helpers.mjs';

/** @import {RouteContext,Auth} from '../types.d.ts' */
/** @import {FastifyInstance} from 'fastify' */
export const followupQuery = z.strictObject({
  dismissed: z
    .enum(['0', '1'])
    .transform(value => value === '1')
    .optional(),
  after: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const exportInput = z.strictObject({
  issue: z.boolean().default(false),
});

/** @param {RouteContext} ctx - Routes
 * @param {Auth} auth - Requester */
async function scopeFor(ctx, auth) {
  const projects = await readScope(ctx.services, auth);
  return { projects, private: auth.role === 'admin' && projects === null };
}

/** @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Daemon */
export async function registerFollowupRoutes(app, ctx) {
  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/followups',
      preHandler: requireRead(),
      /** @param context - Services
       * @param request - HTTP request */
      async handler(context, request) {
        const scope = await scopeFor(context, authOf(request));
        return context.services.followups.list(
          scope,
          validate(followupQuery, request.query)
        );
      },
    },
    {
      method: 'GET',
      url: '/followups/:id',
      preHandler: requireRead(),
      /** @param context - Services
       * @param request - HTTP request */
      async handler(context, request) {
        const scope = await scopeFor(context, authOf(request));
        return context.services.followups.get(
          scope,
          validate(idParams, request.params).id
        );
      },
    },
    {
      method: 'POST',
      url: '/followups/:id/dismiss',
      preHandler: requireAdmin(),
      /** @param context - Services
       * @param request - HTTP request */
      async handler(context, request) {
        const auth = authOf(request);
        const scope = await scopeFor(context, auth);
        return context.services.followups.update(
          scope,
          validate(idParams, request.params).id,
          auth.actor
        );
      },
    },
    {
      method: 'POST',
      url: '/followups/:id/export',
      preHandler: requireAdmin(),
      /** @param context - Services
       * @param request - HTTP request */
      async handler(context, request) {
        const auth = authOf(request);
        const scope = await scopeFor(context, auth);
        const { id } = validate(idParams, request.params);
        const { issue } = validate(exportInput, request.body);
        if (issue) {
          return exportIssue(context, scope, id, auth.actor);
        }
        const item = await context.services.followups.get(scope, id);
        return { markdown: followupText(item) };
      },
    },
    metricsRoute,
  ]);
}

/** @type {Parameters<typeof mountRoutes<RouteContext>>[2][number]} */
const metricsRoute = {
  method: 'GET',
  url: '/review/metrics',
  preHandler: requireRead(),
  /** @param context - Services
   * @param request - HTTP request */
  async handler(context, request) {
    const scope = await scopeFor(context, authOf(request));
    const metrics = await context.services.reviews.metrics(scope.projects);
    const followUpCount = await context.services.followups.count(scope);
    return { ...metrics, followUpCount };
  },
};

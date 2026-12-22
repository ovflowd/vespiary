import { z } from 'zod';

import { exportIssue, publicIssueTarget } from '#git/followup-issue.mjs';
import { resolveProject } from '#git/grant.mjs';
import { followupText } from '#services/review/followups.mjs';

import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { readScope } from '../auth/scope.mjs';
import {
  actorOf,
  authOf,
  idParams,
  mountRoutes,
  validate,
} from '../helpers.mjs';

/** @import {RouteContext,Auth} from '../types.d.ts' */
/** @import {FastifyInstance} from 'fastify' */
export const followupQuery = z.strictObject({
  groupId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  grouped: z.enum(['page', 'selection']).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  status: z.enum(['Open', 'Dismissed', 'Exported', 'Job queued']).optional(),
  search: z.string().max(500).optional(),
  category: z.string().max(200).optional(),
  project: z.string().max(500).optional(),
  severity: z.string().max(50).optional(),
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
export const dismissInput = z
  .strictObject({ reason: z.string().trim().max(500).optional() })
  .optional();
export const jobInput = z.strictObject({
  ids: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(100),
});
export const exportInput = z.strictObject({
  issue: z.boolean().default(false),
  confirmedMissing: z
    .boolean()
    .optional()
    .describe(
      'Only after checking that an earlier export did not create an issue. Allows another POST if reconciliation still finds no marker.'
    ),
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
    ...registryRoutes,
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
          auth.actor,
          validate(dismissInput, request.body)
        );
      },
    },
    exportRoute,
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

/** @type {Parameters<typeof mountRoutes<RouteContext>>[2]} */
const registryRoutes = [
  {
    method: 'GET',
    url: '/followups',
    preHandler: requireRead(),
    /** @param context - Services
     * @param request - HTTP request */
    async handler(context, request) {
      const scope = await scopeFor(context, authOf(request));
      const options = validate(followupQuery, request.query);
      const service = context.services.followups;
      const load = options.grouped ? service.groups : service.list;
      const page = await load(scope, options);
      const swarm = await context.services.settings.get('swarm');
      const { enabled, paused, convergence } = swarm.review;
      const items = await withExport(
        context,
        authOf(request).role === 'admin',
        page.items
      );
      return { ...page, review: { enabled, paused, convergence }, items };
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
      const item = await context.services.followups.get(
        scope,
        validate(idParams, request.params).id
      );
      const [detail] = await withExport(
        context,
        authOf(request).role === 'admin',
        [item]
      );
      return detail;
    },
  },
  {
    method: 'POST',
    url: '/followups/job',
    preHandler: requireAdmin(),
    /** @param context - Services
     * @param request - HTTP request */
    async handler(context, request) {
      const scope = await scopeFor(context, authOf(request));
      const { ids } = validate(jobInput, request.body);
      return context.services.followups.queueJob(scope, ids, actorOf(request));
    },
  },
];

/** @type {Parameters<typeof mountRoutes<RouteContext>>[2][number]} */
const exportRoute = {
  method: 'POST',
  url: '/followups/:id/export',
  preHandler: requireAdmin(),
  /** @param context - Services
   * @param request - HTTP request */
  async handler(context, request) {
    const auth = authOf(request);
    const scope = await scopeFor(context, auth);
    const { id } = validate(idParams, request.params);
    const { issue, confirmedMissing } = validate(
      exportInput,
      request.body ?? {}
    );
    if (issue) {
      return exportIssue(context, scope, id, {
        actor: auth.actor,
        confirmedMissing,
      });
    }
    const item = await context.services.followups.get(scope, id);
    return { markdown: followupText(item) };
  },
};

/** @param {RouteContext} context - Daemon
 * @param {boolean} admin - Can publish
 * @param {import('#services/review/followups.mjs').Followup[]} items - Visible findings */
async function withExport(context, admin, items) {
  const connected = new Set();
  if (admin) {
    const projects = new Map(
      items
        .filter(item => item.fileUrl && !item.privateContext)
        .map(item => [item.projectId, item])
    );
    for (const [id, item] of projects) {
      const project = await context.services.projects.get(id, {
        idOnly: true,
      });
      const { repo, account } = await resolveProject(context.services, project);
      if (repo && account && publicIssueTarget(item, repo, account)) {
        connected.add(id);
      }
    }
  }
  return items.map(item => ({
    ...item,
    canExport: Boolean(
      item.fileUrl && !item.privateContext && connected.has(item.projectId)
    ),
  }));
}

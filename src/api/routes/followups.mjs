import { z } from 'zod';

import { isGranted } from '#access/groups.mjs';
import { exportIssue, publicIssueTarget } from '#git/followup-issue.mjs';
import { resolveProject } from '#git/grant.mjs';
import { followupText } from '#services/review/followups.mjs';

import { actorOf, authOf } from '../auth/caller.mjs';
import {
  requireAction,
  requireEverywhere,
  requireRead,
} from '../auth/guard.mjs';
import { assertMayIn, isPerson, principalOf } from '../auth/rights.mjs';
import { readScope } from '../auth/scope/visibility.mjs';
import { assertSwitch } from '../auth/token-boxes.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';
import { queuerOf } from './queue-links.mjs';

/** @import {JobOptions} from '#services/review/followup-jobs.mjs' */
/** @import {Permission} from '#services/types.d.ts' */
/** @import { Followup } from '#services/review/followups.mjs' */
/** @import {RouteContext,Auth} from '../types.d.ts' */
/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @typedef {RouteContext['services']['followups']} FollowupService */
/** @typedef {Followup & { canExport: boolean }} ExportableFollowup */
/** @typedef {Awaited<ReturnType<RouteContext['services']['reviews']['metrics']>>} ReviewMetrics */

/**
 * @typedef {{
 * items: ExportableFollowup[],
 * review: {
 * enabled: boolean, paused: boolean, convergence: 'converge' | 'strict', autoCleanUp: boolean
 * },
 * open: Awaited<ReturnType<FollowupService['counts']>>,
 * waitingLoops: number,
 * cleanUps: Omit<Awaited<ReturnType<FollowupService['cleanUps']>>[number], 'due'>[]
 * }} FollowupPageFields
 */

/**
 * @typedef {FollowupPageFields & (
 * Omit<Awaited<ReturnType<FollowupService['groups']>>, 'items'> |
 * Omit<Awaited<ReturnType<FollowupService['list']>>, 'items'>
 * )} FollowupPage
 */

const audience = z
  .enum(['person', 'agents', 'checks'])
  .describe(
    'person needs a decision, agents can do without one, checks are failed checks no reviewed change caused. Everything but checks when left out.'
  );
export const followupId = z.string().regex(/^[a-f0-9]{64}$/);
export const followupQuery = z.strictObject({
  for: audience.optional(),
  groupId: followupId.optional(),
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
  after: followupId.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const dismissInput = z
  .strictObject({ reason: z.string().trim().max(500).optional() })
  .optional();
const decision = z
  .string()
  .trim()
  .max(2000)
  .optional()
  .describe('Your decision, for the agent');
export const jobInput = z.strictObject({
  ids: z.array(followupId).min(1).max(100),
  note: decision,
  preview: z.boolean().optional(),
  expected: z
    .array(z.array(followupId).min(1).max(100))
    .min(1)
    .max(100)
    .optional(),
});
export const cleanUpInput = z.strictObject({
  project: z.string().min(1).max(200).describe('Project name or ID'),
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

/**
 * Only an administrator of every project reads follow-ups from private work.
 * @param {Auth} auth - Requester
 * @param {string[]|null} projects - Their projects
 * @returns {{ projects: string[] | null, private: boolean }}
 * A null project list represents access across projects.
 */
export const followupScope = (auth, projects) => ({
  projects,
  private: auth.role === 'admin' && projects === null,
});

/**
 * Throws unless a person may do this in the project of every finding named.
 * @param {RouteContext} context - Services
 * @param {Auth} auth - Requester
 * @param {string[]} ids - Findings
 * @param {Permission} permission - What it takes there
 * @returns {Promise<void>}
 */
const assertMayOn = async ({ services }, auth, ids, permission) => {
  if (!isPerson(auth) || auth.role === 'admin') {
    return;
  }
  const scope = await scopeFor(services, auth);
  for (const id of ids) {
    const item = await services.followups.get(scope, id);
    const project = await services.projects.get(item.projectId, {
      idOnly: true,
    });
    assertMayIn(auth, permission, project);
  }
};

/**
 * @param {RouteContext['services']} services - Current access grants
 * @param {Auth} auth - Requester
 * @returns {Promise<ReturnType<typeof followupScope>>}
 * The caller's current project scope and access to private follow-ups.
 */
export async function scopeFor(services, auth) {
  const projects = await readScope(services, auth);
  return followupScope(auth, projects);
}

/** The audit log keeps the token, so only the job names its person.
 * @param {RouteContext} ctx - Routes
 * @param {Auth} auth - Requester
 * @returns {NonNullable<JobOptions['enqueue']>} Queues a job as its person */
const enqueueAs =
  ({ services }, auth) =>
  (input, actor) =>
    services.queue.enqueue(input, queuerOf(auth, actor));

/** @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Daemon */
export async function registerFollowupRoutes(app, ctx) {
  mountRoutes(app, ctx, [
    ...registryRoutes,
    {
      method: 'POST',
      url: '/followups/:id/dismiss',
      preHandler: requireAction('steer'),
      /**
       * @param {RouteContext} context - Services
       * @param {FastifyRequest} request - HTTP request
       * @returns {ReturnType<RouteContext['services']['followups']['update']>}
       * The updated finding, including dismissal details.
       */
      async handler(context, request) {
        const auth = authOf(request);
        const scope = await scopeFor(context.services, auth);
        const { id } = validate(idParams, request.params);
        await assertMayOn(context, auth, [id], 'steer');
        return context.services.followups.update(
          scope,
          id,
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
  /**
   * @param {RouteContext} context - Services
   * @param {FastifyRequest} request - HTTP request
   * @returns {Promise<ReviewMetrics & { followUpCount: number }>}
   * The follow-up count includes only findings awaiting a person.
   */
  async handler(context, request) {
    const scope = await scopeFor(context.services, authOf(request));
    const metrics = await context.services.reviews.metrics(scope.projects);
    const { person } = await context.services.followups.counts(scope);
    return { ...metrics, followUpCount: person };
  },
};

/** @type {Parameters<typeof mountRoutes<RouteContext>>[2]} */
const registryRoutes = [
  {
    method: 'GET',
    url: '/followups',
    preHandler: requireRead(),
    /**
     * @param {RouteContext} context - Services
     * @param {FastifyRequest} request - HTTP request
     * @returns {Promise<FollowupPage>}
     * Grouped results include facets and counts. Ungrouped results include a
     * cursor.
     */
    async handler(context, request) {
      const scope = await scopeFor(context.services, authOf(request));
      const options = validate(followupQuery, request.query);
      const service = context.services.followups;
      const load = options.grouped ? service.groups : service.list;
      const page = await load(scope, options);
      const swarm = await context.services.settings.get('swarm');
      const { enabled, paused, convergence, autoCleanUp } = swarm.review;
      const items = await withExport(context, authOf(request), page.items);
      const open = await service.counts(scope);
      const waitingLoops = await context.services.reviews.waitingCount(
        scope.projects
      );
      const cleanUps = await service.cleanUps(scope);
      return {
        ...page,
        review: { enabled, paused, convergence, autoCleanUp },
        open,
        waitingLoops,
        cleanUps: cleanUps.map(({ due: _due, ...item }) => item),
        items,
      };
    },
  },
  {
    method: 'GET',
    url: '/followups/:id',
    preHandler: requireRead(),
    /**
     * @param {RouteContext} context - Services
     * @param {FastifyRequest} request - HTTP request
     * @returns {Promise<ExportableFollowup>}
     * The visible finding and its current export eligibility.
     */
    async handler(context, request) {
      const scope = await scopeFor(context.services, authOf(request));
      const item = await context.services.followups.get(
        scope,
        validate(idParams, request.params).id
      );
      const [detail] = await withExport(context, authOf(request), [item]);
      return detail;
    },
  },
  {
    method: 'POST',
    url: '/followups/job',
    preHandler: requireAction('steer'),
    /**
     * @param {RouteContext} context - Services
     * @param {FastifyRequest} request - HTTP request
     * @returns {Promise<Awaited<ReturnType<FollowupService['queueJob']>> | string[][]>}
     * Preview membership or queue results.
     */
    async handler(context, request) {
      const auth = authOf(request);
      const scope = await scopeFor(context.services, auth);
      assertSwitch(auth, 'queue:write');
      const { ids, note, preview, expected } = validate(jobInput, request.body);
      await assertMayOn(context, auth, ids, 'steer');
      if (preview) {
        return context.services.followups.previewJobs(scope, ids);
      }
      return context.services.followups.queueJob(scope, ids, actorOf(request), {
        note,
        expected,
        append: true,
        enqueue: enqueueAs(context, auth),
      });
    },
  },
  {
    method: 'POST',
    url: '/followups/clean-up',
    preHandler: requireEverywhere('manage'),
    /**
     * @param {RouteContext} context - Services
     * @param {FastifyRequest} request - HTTP request
     * @returns {Promise<{ jobId: string, count: number }>}
     * The cleanup job and the number of findings it covers.
     */
    async handler(context, request) {
      const auth = authOf(request);
      const scope = await scopeFor(context.services, auth);
      assertSwitch(auth, 'queue:write');
      const { project } = validate(cleanUpInput, request.body);
      return context.services.followups.cleanUp(
        scope,
        project,
        actorOf(request),
        { enqueue: enqueueAs(context, auth) }
      );
    },
  },
];

/** @type {Parameters<typeof mountRoutes<RouteContext>>[2][number]} */
const exportRoute = {
  method: 'POST',
  url: '/followups/:id/export',
  preHandler: requireAction('manage'),
  /**
   * @param {RouteContext} context - Services
   * @param {FastifyRequest} request - HTTP request
   * @returns {Promise<Followup | { markdown: string }>}
   * The updated finding after issue export, or its Markdown preview.
   */
  async handler(context, request) {
    const auth = authOf(request);
    const scope = await scopeFor(context.services, auth);
    const { id } = validate(idParams, request.params);
    const { issue, confirmedMissing } = validate(exportInput, request.body);
    await assertMayOn(context, auth, [id], 'manage');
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

/**
 * @param {Auth} auth - Requester
 * @param {{ id: string, name: string }} project - Where
 * @returns {boolean} Whether they may publish findings of it
 */
const mayExport = (auth, project) =>
  auth.role === 'admin' ||
  (isPerson(auth) && isGranted(principalOf(auth), 'manage', project));

/**
 * @param {RouteContext} context - Daemon
 * @param {Auth} auth - Requester
 * @param {Followup[]} items - Visible findings
 * @returns {Promise<ExportableFollowup[]>}
 * Findings in input order with publication eligibility.
 */
async function withExport(context, auth, items) {
  const connected = new Set();
  if (auth.role === 'admin' || isPerson(auth)) {
    const projects = new Map(
      items
        .filter(item => item.fileUrl && !item.privateContext)
        .map(item => [item.projectId, item])
    );
    for (const [id, item] of projects) {
      const project = await context.services.projects.get(id, {
        idOnly: true,
      });
      if (!mayExport(auth, project)) {
        continue;
      }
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

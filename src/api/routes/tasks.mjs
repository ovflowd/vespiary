import { z } from 'zod';

import { TASK_STATES } from '#services/constants.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireRead } from '../auth/guard.mjs';
import { issueKey, pageIssues } from '../auth/page-issues.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { jobSearchQuery } from '../query-schemas.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Task } from '#services/issues/types.d.ts' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

export const tasksQuery = z.strictObject({
  state: z.enum(TASK_STATES).optional(),
  project: z.string().min(1).optional(),
  q: jobSearchQuery,
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  titles: z.enum(['0', '1']).optional(),
});

/**
 * Adds each issue's title and state on its Git host. An issue the host no
 * longer shows to the project's account is left out, as in the lists of jobs.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {Task[]} tasks - One page
 * @param {{ scope: readonly string[] | null, titles?: string }} options - The
 * readable projects, and `titles` as `0` not to ask the host
 * @returns {Promise<unknown[]>} The page, without the stored links
 */
const withTitles = async (ctx, auth, tasks, { scope, titles }) => {
  // Text from a Git host reaches an orchestrator only through MCP, for the
  // chat request it works on.
  const withheld = auth.role === 'orchestrator' || titles === '0';
  const fresh = await pageIssues(ctx.services, withheld ? [] : tasks, scope);

  return tasks.flatMap(({ links, ...task }) => {
    // Links made before the Git account was connected again are refused.
    const answers = links.issues.map(issue => fresh.get(issueKey(issue)));
    const issue = answers.find(Boolean);

    return issue || withheld || answers.includes(null)
      ? [
          {
            ...task,
            title: issue?.title ?? null,
            issueState: issue?.state ?? null,
          },
        ]
      : [];
  });
};

/**
 * The issues jobs were given, of the caller's projects only.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} One page of tasks, and how many are in each state
 */
const listTasks = async (ctx, request) => {
  const { titles, ...query } = validate(tasksQuery, request.query, 'query');
  const auth = authOf(request);
  const scope = await readScope(ctx.services, auth);
  let project;

  if (query.project) {
    project = await visibleProject(ctx.services, auth, query.project);
  }

  const page = await ctx.services.issues.tasks({
    ...query,
    scope,
    project: project?.id,
  });
  const linked = await ctx.services.tasks.withTaskIds(page.tasks);
  const tasks = await withTitles(ctx, auth, linked, {
    scope,
    titles,
  });

  return { ...page, tasks };
};

/**
 * Mounts the list of tasks.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTaskRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/tasks',
      preHandler: requireRead(),
      handler: listTasks,
    },
  ]);
};

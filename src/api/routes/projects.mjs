import { z } from 'zod';

import { installCommand } from '#git/install-command.mjs';
import { withCi } from '#services/ci.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { checkProjectFolder, registerProject } from '../project-folders.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { expectedVersion } from '../revision.mjs';
import { idParams, validate } from '../validation.mjs';
import { followupScope } from './followups.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({ includeLegacyCi: queryFlag });
export const restoreQuery = z.object({ restoreLegacyCi: queryFlag });

/**
 * Every project, for readers; the caller's, when it is limited to some.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ projects: unknown[] }>} The projects
 */
const listProjects = async (ctx, request) => {
  const { includeLegacyCi } = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projects = await ctx.services.projects.list({
    includeLegacyCi: includeLegacyCi && auth.role === 'admin',
  });
  const scope = await readScope(ctx.services, auth);

  const mains = await ctx.services.ci.mains();
  const checks = await ctx.services.followups.checks(
    followupScope(auth, scope)
  );
  return {
    projects: (scope
      ? projects.filter(project => scope.includes(project.id))
      : projects
    ).map(p => ({ ...withCi(p, mains), knownChecks: checks.get(p.id) })),
  };
};

/**
 * A project by id or name.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The project
 */
const getProject = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  const project = await visibleProject(ctx.services, authOf(request), id);
  const mains = await ctx.services.ci.mains(project.id);
  const install = await installCommand(ctx, project);
  return { ...withCi(project, mains), installCommand: install };
};

/**
 * Creates a project; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The project (201)
 */
const createProject = async (ctx, request, reply) => {
  const body = /** @type {any} */ (request.body ?? {});

  const { restoreLegacyCi } = validate(restoreQuery, request.query, 'query');
  const project = await registerProject(ctx, body, restoreLegacyCi);

  await audit(ctx.services, request, {
    action: 'project.create',
    target: project.id,
    data: request.body,
  });

  reply.status(201);

  return project;
};

/**
 * Updates a project; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The project
 */
const updateProject = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { restoreLegacyCi } = validate(restoreQuery, request.query, 'query');
  const body = /** @type {any} */ (request.body ?? {});
  const current = await ctx.services.projects.get(id);

  // A project that already has this folder keeps it.
  if (
    current.sourceKind === 'path' &&
    typeof body.source === 'string' &&
    body.source !== current.source
  ) {
    await checkProjectFolder(ctx.config, body.source);
  }

  const project = await ctx.services.projects.update(id, body, {
    revision: expectedVersion(request),
    restoreLegacyCi,
  });

  await audit(ctx.services, request, {
    action: 'project.update',
    target: project.id,
    data: request.body,
  });

  return project;
};

/**
 * Deletes a project (admin only) and audits it under its name.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deleteProject = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const project = await ctx.services.projects.remove(id);
  await audit(ctx.services, request, {
    action: 'project.delete',
    target: project.id,
    data: { name: project.name },
  });

  reply.status(204);
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/projects',
    preHandler: requireRead(),
    handler: listProjects,
  },
  {
    method: 'GET',
    url: '/projects/:id',
    preHandler: requireRead(),
    handler: getProject,
  },
  {
    method: 'POST',
    url: '/projects',
    preHandler: requireAdmin(),
    handler: createProject,
  },
  {
    method: 'PATCH',
    url: '/projects/:id',
    preHandler: requireAdmin(),
    handler: updateProject,
  },
  {
    method: 'DELETE',
    url: '/projects/:id',
    preHandler: requireAdmin(),
    handler: deleteProject,
  },
];

/**
 * Projects: the repositories and folders jobs run in.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerProjectRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

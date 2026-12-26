import { stat } from 'node:fs/promises';

import { z } from 'zod';

import { assertConfirmed } from '#access/sensitive.mjs';
import { invalid } from '#core/errors.mjs';
import { installCommand } from '#git/install-command.mjs';
import { commitRoot } from '#git/queue/policy.mjs';
import { withCi } from '#services/ci.mjs';
import { createSchema } from '#services/projects.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { expectedVersion } from '../revision.mjs';
import { projectAction } from '../sensitive-words.mjs';
import { idParams, validate } from '../validation.mjs';
import { followupScope } from './followups.mjs';
import { confirmLoosening } from './landing-confirm.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({ includeLegacyCi: queryFlag });

/**
 * Whether a path is a directory.
 *
 * @param {string} path - The path to check
 * @returns {Promise<boolean>} False for anything else, or a missing path
 */
const isDirectory = async path => {
  try {
    const found = await stat(path);

    return found.isDirectory();
  } catch {
    return false;
  }
};

/**
 * A local-folder project must name a folder that exists, as `vespiary init`
 * checks too. Only on a standalone node: in a cluster another node may run
 * the job and have the folder.
 *
 * @param {RouteContext['config']} config - The bootstrap configuration
 * @param {string | undefined} source - The project's folder
 * @returns {Promise<void>}
 */
const assertFolder = async (config, source) => {
  if (config.cluster.mode !== 'standalone' || typeof source !== 'string') {
    return;
  }

  const found = await isDirectory(source);

  if (!found) {
    throw invalid(`${source} is not a folder on this machine`);
  }
};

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
 * A project by id or name, with where its commits are on its Git host.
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
  return {
    ...withCi(project, mains),
    commitRoot:
      project.sourceKind === 'git' ? commitRoot(project.source) : null,
    installCommand: install,
  };
};

/**
 * Adding a folder of this server as a project, or one with rules of its own.
 *
 * @param {RouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
const addsFolder = (_ctx, request) =>
  projectAction(null, validate(createSchema, request.body, 'project'));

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

  if (body.sourceKind === 'path') {
    await assertFolder(ctx.config, body.source);
  }

  const project = await ctx.services.projects.create(body, {
    confirmLoosening: confirmLoosening(ctx, authOf(request)),
  });

  await audit(ctx.services, request, {
    action: 'project.create',
    target: project.id,
    data: request.body,
  });

  reply.status(201);

  return project;
};

/**
 * The check inside a change of a project: what is for owners needs a fresh
 * passkey, compared with the project as it is then.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {(before: Project, changes: Record<string, unknown>) => Promise<void>}
 * The check
 */
const confirmedChange = (ctx, auth) => (before, changes) =>
  assertConfirmed(ctx, auth, projectAction(before, changes));

/**
 * Updates a project; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The project
 */
const updateProject = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = /** @type {any} */ (request.body ?? {});
  const current = await ctx.services.projects.get(id);

  if (current.sourceKind === 'path') {
    await assertFolder(ctx.config, body.source);
  }

  const { rules } = /** @type {any} */ (current.providerOverrides);
  const project = await ctx.services.projects.update(id, body, {
    revision: expectedVersion(request),
    check: confirmedChange(ctx, authOf(request)),
    confirmLoosening: confirmLoosening(ctx, authOf(request)),
  });

  await audit(ctx.services, request, {
    action: 'project.update',
    target: project.id,
    data: {
      .../** @type {Record<string, unknown>} */ (request.body),
      ...(rules && { rulesBefore: rules }),
    },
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
    sensitive: { lines: ['commands', 'landing'], action: addsFolder },
    handler: createProject,
  },
  {
    method: 'PATCH',
    url: '/projects/:id',
    preHandler: requireAdmin(),
    // Compared with the project as it is, inside the write.
    sensitive: { lines: ['commands', 'landing'] },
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

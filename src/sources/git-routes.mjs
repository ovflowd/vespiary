import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { MAX_ID_LENGTH } from '#api/constants.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { queryFlag } from '#api/query-schemas.mjs';
import { confirmLoosening } from '#api/routes/landing-confirm.mjs';
import { projectAction } from '#api/sensitive-words.mjs';
import { validate } from '#api/validation.mjs';

import { accountRepos, gitSources } from './account-repos.mjs';
import { MAX_REPOS } from './constants.mjs';
import { importGitProject, importSchema } from './git-import.mjs';
import { repoBranches } from './repo-branches.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GitImportDeps } from './types.d.ts' */

/** @typedef {ModuleContext & { gitImport: () => GitImportDeps }} GitRouteContext */

export const accountParams = z.strictObject({
  account: z.string().min(1).max(MAX_ID_LENGTH),
});
export const reposQuery = z.object({
  generation: z
    .string()
    .regex(/^[\w-]{43}$/u)
    .optional(),
  after: z.string().min(1).max(2000).optional(),
  search: z.string().max(200).default(''),
  refresh: queryFlag,
  limit: z.coerce.number().int().min(1).max(MAX_REPOS).optional(),
  sort: z.enum(['path', 'recent']).default('path'),
});
export const branchesQuery = z.object({ repo: z.string().min(1).max(2000) });

/**
 * The Git accounts projects can be imported from.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<{ accounts: unknown[] }>} The accounts
 */
const listSources = async ctx => {
  const accounts = await gitSources(ctx.gitImport());

  return { accounts };
};

/**
 * The repositories an account reaches, filtered by a search.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The repositories
 */
const listRepos = async (ctx, request) => {
  const { account } = validate(accountParams, request.params, 'params');
  const query = validate(reposQuery, request.query, 'query');

  return accountRepos(ctx.gitImport(), account, {
    search: query.search,
    refresh: query.refresh ?? false,
    limit: query.limit,
    after: query.after,
    generation: query.generation,
    sort: query.sort,
  });
};

/**
 * A repository's branches and default branch.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The branches
 */
const listBranches = async (ctx, request) => {
  const { account } = validate(accountParams, request.params, 'params');
  const { repo } = validate(branchesQuery, request.query, 'query');

  return repoBranches(ctx.gitImport(), account, repo);
};

/**
 * Importing a project with a setup command, the one field for owners an
 * import takes.
 *
 * @param {GitRouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
const importsCommand = (_ctx, request) => {
  const { name, setupCommand } = validate(importSchema, request.body, 'import');

  return projectAction(null, { name, setupCommand });
};

/**
 * Creates a project from an account's repository and maps it to the account.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The project (201)
 */
const importProject = async (ctx, request, reply) => {
  const project = await importGitProject(
    ctx.gitImport(),
    /** @type {any} */ (request.body ?? {}),
    { confirmLoosening: confirmLoosening(ctx, authOf(request)) }
  );

  await audit(ctx.services, request, {
    action: 'project.import',
    target: project.id,
    data: request.body,
  });
  reply.status(201);

  return project;
};

/** @type {RouteSpec<GitRouteContext>[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/sources/git',
    preHandler: requireAdmin(),
    handler: listSources,
  },
  {
    method: 'GET',
    url: '/sources/git/:account/repos',
    preHandler: requireAdmin(),
    handler: listRepos,
  },
  {
    method: 'GET',
    url: '/sources/git/:account/branches',
    preHandler: requireAdmin(),
    handler: listBranches,
  },
  {
    method: 'POST',
    url: '/projects/import',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: importsCommand },
    handler: importProject,
  },
];

/**
 * Mounts the Git import routes: accounts, their repositories and branches,
 * and the import itself. Admins only: members see projects, not what an
 * account's credential reaches.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {GitRouteContext} ctx - The module context and the import
 * dependencies
 * @returns {void}
 */
export const registerGitImportRoutes = (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

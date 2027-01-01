import { audit } from '#api/audit.mjs';
import { validate } from '#api/validation.mjs';

import { resolveProject } from './grant.mjs';
import {
  accountView,
  assertMappingAccount,
  projectJobTools,
} from './job-tools.mjs';
import { mappingBody, projectParams } from './manage-inputs.mjs';
import { projectsNote, termsKind, tokenTarget } from './project-accounts.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { GitAccountRecord, GitMapping } from './types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */

/**
 * What a project has of its own: its tokens, where another would go and the
 * account its GitHub Projects are read with.
 *
 * @param {Project} project - The project
 * @param {GitMapping | undefined} mapping - Its mapping
 * @param {{ shared: GitAccountRecord[], own: GitAccountRecord[], used: GitAccountRecord | null }} accounts
 * - The shared accounts, every project's, and the one this project uses
 * @returns {Record<string, unknown>} The fields of its row
 */
const ownFields = (project, mapping, { shared, own, used }) => {
  const held = own.filter(account => account.projectId === project.id);
  const known = [...shared, ...held];
  const chosen = known.find(
    account => account.id === mapping?.projectsAccountId
  );
  const targets = /** @type {const} */ (['git', 'github-projects']).map(use => {
    const target = tokenTarget(known, project, use);

    return [use, target && { host: target.host, kind: termsKind(target) }];
  });

  return {
    projectAccounts: held.map(accountView),
    projectsAccountId: mapping?.projectsAccountId ?? null,
    projectsNote: projectsNote(chosen ?? used),
    tokenTargets: Object.fromEntries(targets),
  };
};

/**
 * Every project with the account and profile it resolves to, and why, and
 * what gh or glab its jobs can get with that account.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown[]>} One row per project
 */
export const projectRows = async ctx => {
  const projects = await ctx.services.projects.list();
  const mappings = await ctx.services.git.listMappings();
  const shared = await ctx.services.git.listAccounts();
  const own = await ctx.services.git.listProjectAccounts();
  const rows = [];
  for (const project of projects) {
    const resolution = await resolveProject(ctx.services, project);
    const mapping = mappings.find(item => item.projectId === project.id);
    rows.push({
      projectId: project.id,
      project: project.name,
      sourceKind: project.sourceKind,
      repo: resolution.repo,
      mapped: Boolean(mapping),
      accountId: resolution.account?.id ?? null,
      accountFrom: resolution.accountFrom,
      profileId: resolution.profile?.id ?? null,
      profileFrom: resolution.profileFrom,
      tools: resolution.tools,
      jobTools: projectJobTools(resolution),
      ...ownFields(project, mapping, {
        shared,
        own,
        used: resolution.account,
      }),
    });
  }

  return rows;
};

/**
 * Maps a project to an account and a profile (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The mapping
 */
export const setMapping = async (ctx, request) => {
  const params = validate(projectParams, request.params, 'params');
  const body = validate(mappingBody, request.body, 'body');
  const project = await ctx.services.projects.get(params.project);
  await assertMappingAccount(ctx.services, project, body);

  const mapping = await ctx.services.git.setMapping(project.id, {
    accountId: body.account,
    profileId: body.profile,
    tools: body.tools,
  });
  await audit(ctx.services, request, {
    action: 'git.mapping.set',
    target: project.id,
    data: {
      accountId: mapping.accountId,
      profileId: mapping.profileId,
      tools: mapping.tools,
    },
  });

  return mapping;
};

/**
 * Removes a project's mapping (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const removeMapping = async (ctx, request, reply) => {
  const params = validate(projectParams, request.params, 'params');
  const project = await ctx.services.projects.get(params.project, {
    idOnly: true,
  });
  await ctx.services.git.removeMapping(project.id);
  await audit(ctx.services, request, {
    action: 'git.mapping.delete',
    target: project.id,
  });
  reply.status(204);
};

/**
 * What each project uses.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The projects
 */
export const listMappings = async ctx => {
  const projects = await projectRows(ctx);
  return { projects };
};

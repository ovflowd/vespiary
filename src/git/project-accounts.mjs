/**
 * A token just for one project, entered on the project, and the account its
 * GitHub Projects are read with.
 */
import { quoted, shown } from '#access/sensitive.mjs';
import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { validate } from '#api/validation.mjs';
import { invalid, notFound } from '#core/errors.mjs';
import {
  readWithoutTerms,
  recordTerms,
  requireTerms,
} from '#integrations/terms.mjs';
import { PROJECT_TOKENS } from '#services/git-project.mjs';
import { assertStillReviewed } from '#services/terms.mjs';

import { testAccount } from './checks.mjs';
import { KNOWN_HOSTS } from './constants.mjs';
import { resolveProject } from './grant.mjs';
import { installationBase, relativeRepository } from './hosts.mjs';
import { accountView } from './job-tools.mjs';
import {
  checkDeps,
  projectParams,
  projectsAccountBody,
  tokenBody,
  tokenParams,
} from './manage-inputs.mjs';
import { parseRemote } from './remote.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { TokenUse } from '#services/git-project.mjs' */
/** @import { ActionReader } from './sensitive-actions.mjs' */
/** @import { GitRouteContext } from './routes.mjs' */
/** @import { GitAccount, HostType, RepoRef } from './types.d.ts' */

/** @typedef {{ host: string, hostType: HostType, apiUrl: string | null }} TokenTarget */

/** Where the dashboard has these. */
const PROJECTS_PAGE = /** @type {const} */ ({
  line: 'waysIn',
  page: '/#/projects',
  where: 'Projects',
});

const UNCONFIRMED =
  'Not confirmed that it may read GitHub Projects. A classic token needs the read:project scope. A fine-grained token needs the organization permission Projects, and cannot read the projects of a user account.';

/**
 * The host of a repository and what it runs, as an account that serves it
 * says, else as Vespiary knows it.
 *
 * @param {GitAccount[]} accounts - The shared accounts and the project's own
 * @param {RepoRef} repo - The repository
 * @returns {TokenTarget | null} Null where a token could not reach it
 */
const hostOf = (accounts, repo) => {
  const like = accounts
    .filter(
      account =>
        account.host === repo.host &&
        relativeRepository(installationBase(account), repo, account.method)
    )
    .toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault))[0];
  const hostType =
    like?.hostType ??
    KNOWN_HOSTS[/** @type {keyof typeof KNOWN_HOSTS} */ (repo.host)]?.type;

  return hostType
    ? { host: repo.host, hostType, apiUrl: like?.apiUrl ?? null }
    : null;
};

/**
 * The host a project's own token is for. A token for GitHub Projects is
 * GitHub's, wherever the code is.
 *
 * @param {GitAccount[]} accounts - The shared accounts and the project's own
 * @param {Pick<Project, 'sourceKind' | 'source'>} project - The project
 * @param {TokenUse} use - What the token is for
 * @returns {TokenTarget | null} Null for a project a token cannot serve
 */
export const tokenTarget = (accounts, project, use) => {
  const repo =
    project.sourceKind === 'git' ? parseRemote(project.source) : null;
  const target = repo ? hostOf(accounts, repo) : null;
  if (use === 'git') {
    return target;
  }

  return target?.hostType === 'github'
    ? target
    : { host: 'github.com', hostType: 'github', apiUrl: null };
};

/**
 * The integration kind whose terms a token is connected under.
 *
 * @param {TokenTarget} target - Its host
 * @returns {string} The kind
 */
export const termsKind = ({ hostType }) =>
  hostType === 'generic' ? 'git' : hostType;

/**
 * What stands between an account and reading GitHub Projects, as far as its
 * last test tells.
 *
 * @param {GitAccount | null} account - The account they would be read with
 * @returns {string | null} Null when its scopes or permissions allow it, and
 * without a GitHub account
 */
export const projectsNote = account => {
  if (account?.hostType !== 'github') {
    return null;
  }
  if (account.method === 'ssh') {
    return 'An SSH key cannot read GitHub Projects. Choose a GitHub Projects account, or store a token for them.';
  }
  const scopes = account.lastCheck?.scopes ?? [];
  if (account.method === 'github-app') {
    return scopes.some(scope => scope.startsWith('organization_projects:'))
      ? null
      : 'Not confirmed that it may read GitHub Projects. The app needs the organization permission Projects, and no app can read the projects of a user account.';
  }
  if (!scopes.length) {
    return UNCONFIRMED;
  }

  return scopes.includes('project') || scopes.includes('read:project')
    ? null
    : 'It is missing the read:project scope, which reading GitHub Projects needs.';
};

/**
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ project: Project, use: TokenUse, target: TokenTarget }>}
 * The project, the use and the host of the token
 */
const tokenRequest = async (ctx, request) => {
  const params = validate(tokenParams, request.params, 'params');
  const project = await ctx.services.projects.get(params.project);
  const shared = await ctx.services.git.listAccounts();
  const own = await ctx.services.git.listProjectAccounts();
  const held = own.filter(account => account.projectId === project.id);
  const target = tokenTarget([...shared, ...held], project, params.use);
  if (!target) {
    throw invalid(
      `Vespiary cannot tell which host a token for ${project.name} would be for: it needs a git repository, and for a server of your own a Git account on that host first`
    );
  }

  return { project, use: params.use, target };
};

/**
 * @param {GitRouteContext} ctx - The route context
 * @param {string} projectId - The project
 * @param {string | null} ref - An account, as the request names it
 * @returns {Promise<GitAccount | null>} The shared or own account, if one is
 * named
 */
const namedAccount = async (ctx, projectId, ref) => {
  if (!ref) {
    return null;
  }
  const account = await ctx.services.git.getAccount(ref, { projectId });

  return account;
};

/** Storing a project's token: its jobs then speak in that token's name.
 * @type {ActionReader} */
export const storesProjectToken = async (ctx, request) => {
  // A token may not, whatever it sends.
  if (authOf(request).via === 'token') {
    return { ...PROJECTS_PAGE, sentence: 'Store a token for a project' };
  }
  readWithoutTerms(tokenBody, request);
  const { project, use, target } = await tokenRequest(ctx, request);
  const what = use === 'git' ? 'a token' : 'a GitHub Projects token';

  return {
    ...PROJECTS_PAGE,
    sentence: `Store ${what} on ${shown(target.host)} for the project ${quoted(project.name)} only`,
  };
};

/** Removing a project's token, which no token may do, as none may store one.
 * @type {ActionReader} */
export const removesProjectToken = async (ctx, request) => {
  const params = validate(tokenParams, request.params, 'params');
  const project = await ctx.services.projects.get(params.project);
  const what = params.use === 'git' ? 'token' : 'GitHub Projects token';

  return {
    ...PROJECTS_PAGE,
    sentence: `Remove the ${what} of the project ${quoted(project.name)}`,
  };
};

/** Choosing whose name GitHub Projects are read in.
 * @type {ActionReader} */
export const choosesProjectsAccount = async (ctx, request) => {
  if (authOf(request).via === 'token') {
    return { ...PROJECTS_PAGE, sentence: 'Choose a GitHub Projects account' };
  }
  const params = validate(projectParams, request.params, 'params');
  const body = validate(projectsAccountBody, request.body, 'body');
  const project = await ctx.services.projects.get(params.project);
  const account = await namedAccount(ctx, project.id, body.account);
  const which = account
    ? `the Git account ${quoted(account.label)}`
    : 'its own Git account';

  return {
    ...PROJECTS_PAGE,
    sentence: `Read the GitHub Projects of ${quoted(project.name)} with ${which}`,
  };
};

/**
 * Stores a token for one project, sealed, has the project use it and tests it
 * (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The account that holds it
 */
export const setProjectToken = async (ctx, request) => {
  const { project, use, target } = await tokenRequest(ctx, request);
  const kind = termsKind(target);
  const receipt = await requireTerms(ctx.services, request, '', kind);
  const { secret } = validate(tokenBody, request.body, 'body');
  const stored = await ctx.services.kv.transaction(async () => {
    const account = await ctx.services.git.setProjectToken(project.id, use, {
      ...target,
      secret,
    });
    await recordTerms(ctx.services, receipt, account.id);
    await audit(ctx.services, request, {
      action: 'git.mapping.token.set',
      target: project.id,
      data: { use, accountId: account.id, host: account.host },
    });

    return account;
  });
  const own = { projectId: project.id };
  await testAccount(checkDeps(ctx), stored.id, own);
  const tested = await ctx.services.git.getAccount(stored.id, own);

  return accountView(tested);
};

/**
 * Tests a project's own token against its host again (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The check
 */
export const testProjectToken = async (ctx, request) => {
  const { project: ref, use } = validate(tokenParams, request.params, 'params');
  const project = await ctx.services.projects.get(ref);
  const own = await ctx.services.git.listProjectAccounts();
  const held = own.find(
    account =>
      account.projectId === project.id &&
      account.label === PROJECT_TOKENS[use].label
  );
  if (!held) {
    throw notFound(`project ${project.name} has no token of its own for this`);
  }
  await assertStillReviewed(ctx.services.kv, termsKind(held), held.id);
  const check = await testAccount(checkDeps(ctx), held.id, {
    projectId: project.id,
  });

  return check;
};

/**
 * Removes a project's own token (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const removeProjectToken = async (ctx, request, reply) => {
  const { project: ref, use } = validate(tokenParams, request.params, 'params');
  const project = await ctx.services.projects.get(ref);
  await ctx.services.kv.transaction(async () => {
    await ctx.services.git.removeProjectToken(project.id, use);
    await audit(ctx.services, request, {
      action: 'git.mapping.token.delete',
      target: project.id,
      data: { use },
    });
  });
  reply.status(204);
};

/**
 * Sets the account a project's GitHub Projects are read with (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The choice and what its account lacks
 */
export const setProjectsAccount = async (ctx, request) => {
  const params = validate(projectParams, request.params, 'params');
  const body = validate(projectsAccountBody, request.body, 'body');
  const project = await ctx.services.projects.get(params.project);
  const account = await namedAccount(ctx, project.id, body.account);
  if (account && (account.hostType !== 'github' || account.method === 'ssh')) {
    throw invalid(
      `GitHub Projects are read with a GitHub token or sign-in, which ${account.label} is not`
    );
  }
  const projectsAccountId = await ctx.services.kv.transaction(async () => {
    const id = await ctx.services.git.setProjectsAccount(
      project.id,
      account?.id ?? null
    );
    await audit(ctx.services, request, {
      action: 'git.mapping.projects-account',
      target: project.id,
      data: { accountId: id },
    });

    return id;
  });

  let read = account;
  if (!read) {
    const resolution = await resolveProject(ctx.services, project);
    read = resolution.account;
  }

  return {
    projectId: project.id,
    projectsAccountId,
    projectsNote: projectsNote(read),
  };
};

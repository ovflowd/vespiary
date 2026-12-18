import { z } from 'zod';

import { audit, authOf, validate } from '#api/helpers.mjs';
import { invalid } from '#core/errors.mjs';
import { signInQr, signInQrQuery } from '#core/qr.mjs';
import { publicView } from '#services/git.mjs';

import { checkProfile, testAccount } from './checks.mjs';
import { cliLoginDir, cliLoginName, removeCliLoginDir } from './cli-login.mjs';
import { resolveAccount, resolveProject } from './grant.mjs';
import {
  accountInput,
  deviceBody,
  hostTypeOf,
  profileBody,
  profileInput,
} from './inputs.mjs';
import { accountView, assertJobTools, projectJobTools } from './job-tools.mjs';
import { keyTools } from './keys.mjs';
import { parseRemote } from './remote.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */
/** @import { HostDeps } from './types.d.ts' */

export const idParams = z.strictObject({ id: z.string().min(1).max(100) });

export const projectParams = z.strictObject({
  project: z.string().min(1).max(100),
});

export const accountPatch = z.strictObject({
  label: z.string().trim().min(1).max(64).optional(),
  apiUrl: z
    .url({ protocol: /^https?$/ })
    .nullable()
    .optional(),
  username: z.string().trim().min(1).max(100).nullable().optional(),
  clientId: z.string().trim().min(1).max(200).nullable().optional(),
  secret: z.string().min(1).max(32_768).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().optional(),
});

export const profilePatch = z.strictObject({
  name: z.string().trim().min(1).max(64).optional(),
  userName: z.string().trim().min(1).max(200).optional(),
  userEmail: z.email().max(254).optional(),
  signerSocket: z.string().startsWith('/').nullable().optional(),
  accountId: z.string().min(1).max(100).nullable().optional(),
  githubUser: profileBody.shape.githubUser,
  hosts: z.array(z.string().min(1).max(255)).max(32).optional(),
  isDefault: z.boolean().optional(),
});

export const mappingBody = z.strictObject({
  account: z.string().min(1).max(100).nullable().default(null),
  profile: z.string().min(1).max(100).nullable().default(null),
  tools: z.boolean().default(false),
});

/**
 * What a check needs from the route context.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {{ services: ModuleContext['services'], host: HostDeps, home: string }}
 * The check dependencies
 */
const checkDeps = ctx => ({
  services: ctx.services,
  host: ctx.host,
  home: ctx.paths.home,
});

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
  const rows = [];
  for (const project of projects) {
    const resolution = await resolveProject(ctx.services, project);
    rows.push({
      projectId: project.id,
      project: project.name,
      repo: resolution.repo,
      mapped: mappings.some(mapping => mapping.projectId === project.id),
      accountId: resolution.account?.id ?? null,
      accountFrom: resolution.accountFrom,
      profileId: resolution.profile?.id ?? null,
      profileFrom: resolution.profileFrom,
      tools: resolution.tools,
      jobTools: projectJobTools(resolution),
    });
  }

  return rows;
};

/**
 * Adds an account (admin): a token, App key or SSH key, which never comes
 * back.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The account (201)
 */
const addAccount = async (ctx, request, reply) => {
  const input = await accountInput(keyTools(ctx.host), request.body);
  const account = await ctx.services.git.createAccount(
    /** @type {any} */ (input)
  );
  await audit(ctx.services, request, {
    action: 'git.account.create',
    target: account.id,
    data: { label: account.label, host: account.host, method: account.method },
  });
  reply.status(201);

  return accountView(account);
};

/**
 * Changes an account (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The account
 */
const updateAccount = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const patch = validate(accountPatch, request.body, 'body');
  if (patch.secret !== undefined) {
    const current = await ctx.services.git.getAccount(id);
    if (current.method === 'cli') {
      throw invalid(
        `${current.label} holds a gh or glab sign-in: sign it in again instead`
      );
    }
  }

  const account = await ctx.services.git.updateAccount(id, patch);
  await audit(ctx.services, request, {
    action: 'git.account.update',
    target: account.id,
    data: { fields: Object.keys(patch) },
  });

  return accountView(account);
};

/**
 * Removes an account and its secret (admin), and a gh or glab account's
 * login.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeAccount = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const account = await ctx.services.git.getAccount(id);
  const login = await cliLoginName(ctx.services, account);
  await ctx.services.git.removeAccount(id);
  if (login) {
    await removeCliLoginDir(cliLoginDir(ctx.paths.home, login));
  }
  await audit(ctx.services, request, {
    action: 'git.account.delete',
    target: id,
  });
  reply.status(204);
};

/**
 * Tests an account against its host.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The check
 */
const testAccountRoute = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const check = await testAccount(checkDeps(ctx), id);

  return check;
};

/**
 * Labels can be shared by tokens and passkeys. Bind sign-ins to the caller
 * that started them and keep the label for the audit log.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The sign-in owner key
 */
const deviceOwner = request => {
  const auth = authOf(request);
  return `${auth.via}:${auth.tokenId ?? auth.sessionHash ?? auth.actor}`;
};

/**
 * Starts a device sign-in (admin): Vespiary's own, or gh or glab's.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The code to enter (201)
 */
const startDevice = async (ctx, request, reply) => {
  const body = validate(deviceBody, request.body, 'body');
  const hostType = /** @type {'github' | 'gitlab'} */ (
    hostTypeOf(body.host, body.hostType)
  );
  reply.header('cache-control', 'no-store');
  const session = await ctx.devices.start(
    { key: deviceOwner(request), actor: authOf(request).actor },
    {
      ...body,
      hostType,
    }
  );
  reply.status(201);

  return session;
};

/**
 * Reads a device sign-in, polling the host once.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The session
 */
const pollDevice = (ctx, request, reply) => {
  reply.header('cache-control', 'no-store');
  const { id } = validate(idParams, request.params, 'params');

  return ctx.devices.pollNow(id, deviceOwner(request));
};

/**
 * The QR code of a waiting device sign-in's link, for its owner only, never
 * cached.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The link and its code
 */
const deviceQr = (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const { format } = validate(signInQrQuery, request.query, 'query');
  reply.header('cache-control', 'no-store');

  return signInQr(ctx.devices.link(id, deviceOwner(request)), format);
};

/**
 * Cancels a device sign-in.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {unknown} The session
 */
const cancelDevice = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.devices.cancel(id, deviceOwner(request));
};

/**
 * Adds a profile (admin), generating or importing its key.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The profile with its public key (201)
 */
const addProfile = async (ctx, request, reply) => {
  const executor = await ctx.services.settings.get('executor');
  const input = await profileInput(keyTools(ctx.host), request.body, {
    signerPublicKey: executor.signing.publicKey,
    signerSocket: executor.signing.socket,
  });
  const profile = await ctx.services.git.createProfile(
    /** @type {any} */ (input)
  );
  await audit(ctx.services, request, {
    action: 'git.profile.create',
    target: profile.id,
    data: { name: profile.name, signing: profile.signing },
  });
  reply.status(201);

  return publicView(profile);
};

/**
 * Changes a profile (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The profile
 */
const updateProfile = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const patch = validate(profilePatch, request.body, 'body');
  const profile = await ctx.services.git.updateProfile(id, patch);
  await audit(ctx.services, request, {
    action: 'git.profile.update',
    target: profile.id,
    data: { fields: Object.keys(patch) },
  });

  return publicView(profile);
};

/**
 * Removes a profile and its key (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeProfile = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  await ctx.services.git.removeProfile(id);
  await audit(ctx.services, request, {
    action: 'git.profile.delete',
    target: id,
  });
  reply.status(204);
};

/**
 * Checks a profile's key is registered on its host.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The check
 */
const checkProfileRoute = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const check = await checkProfile(checkDeps(ctx), id);

  return check;
};

/**
 * Maps a project to an account and a profile (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The mapping
 */
const setMapping = async (ctx, request) => {
  const params = validate(projectParams, request.params, 'params');
  const body = validate(mappingBody, request.body, 'body');
  const project = await ctx.services.projects.get(params.project);
  if (body.tools) {
    // The account the job would use: the mapping's, else its host's
    // default, as the grant resolves it.
    const repo =
      project.sourceKind === 'git' ? parseRemote(project.source) : null;
    const { account } = await resolveAccount(
      ctx.services,
      { accountId: body.account },
      repo
    );
    assertJobTools({ account, repo });
  }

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
const removeMapping = async (ctx, request, reply) => {
  const params = validate(projectParams, request.params, 'params');
  const project = await ctx.services.projects.get(params.project);
  await ctx.services.git.removeMapping(project.id);
  await audit(ctx.services, request, {
    action: 'git.mapping.delete',
    target: project.id,
  });
  reply.status(204);
};

/**
 * Lists accounts.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The accounts
 */
const listAccounts = async ctx => {
  const accounts = await ctx.services.git.listAccounts();

  return { accounts: accounts.map(accountView) };
};

/**
 * Lists profiles.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The profiles
 */
const listProfiles = async ctx => {
  const profiles = await ctx.services.git.listProfiles();

  return { profiles: profiles.map(publicView) };
};

/**
 * What each project uses.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The projects
 */
const listMappings = async ctx => {
  const projects = await projectRows(ctx);

  return { projects };
};

/**
 * The account, device sign-in, profile and mapping routes.
 *
 * @param {{ admin: RouteSpec<GitRouteContext>['preHandler'], read: RouteSpec<GitRouteContext>['preHandler'], whole: RouteSpec<GitRouteContext>['preHandler'] }}
 * guards - The admin and read preHandlers, and the read one that keeps out
 * a person limited to some projects, for reads that name every project
 * @returns {RouteSpec<GitRouteContext>[]} The routes
 */
export const manageRoutes = ({ admin, read, whole }) =>
  /** @type {const} */ ([
    ['GET', '/git/accounts', read, listAccounts],
    ['POST', '/git/accounts', admin, addAccount],
    ['PATCH', '/git/accounts/:id', admin, updateAccount],
    ['DELETE', '/git/accounts/:id', admin, removeAccount],
    ['POST', '/git/accounts/:id/test', admin, testAccountRoute],
    ['POST', '/git/device', admin, startDevice],
    ['POST', '/git/device/:id/poll', admin, pollDevice],
    ['GET', '/git/device/:id/qr', admin, deviceQr],
    ['DELETE', '/git/device/:id', admin, cancelDevice],
    ['GET', '/git/profiles', read, listProfiles],
    ['POST', '/git/profiles', admin, addProfile],
    ['PATCH', '/git/profiles/:id', admin, updateProfile],
    ['DELETE', '/git/profiles/:id', admin, removeProfile],
    ['POST', '/git/profiles/:id/check', admin, checkProfileRoute],
    ['GET', '/git/mappings', whole, listMappings],
    ['PUT', '/git/mappings/:project', admin, setMapping],
    ['DELETE', '/git/mappings/:project', admin, removeMapping],
  ]).map(([method, url, preHandler, handler]) => ({
    method,
    url,
    preHandler,
    handler,
  }));

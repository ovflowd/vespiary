import { z } from 'zod';

import { shown } from '#access/sensitive.mjs';
import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireSelf } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { invalid } from '#core/errors.mjs';
import { installationBase, requireApi } from '#git/hosts.mjs';
import { hostName } from '#services/git.mjs';
import { finishLinkOAuth, startLinkOAuth } from '#src/githosts/link-oauth.mjs';

import { ownHosts } from './personal.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { GitAccountRecord } from './types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */
/** @import { OwnHost } from './personal.mjs' */
/** @import { OAuthApp } from '#src/githosts/link-oauth.mjs' */

/** @typedef {OwnHost & { hostType: 'github' | 'gitlab' | 'gitea' } & ({ via: 'code', clientId?: string } | { via: 'redirect', app: OAuthApp })} LinkHost */

/** `POST /auth/profile/git/links`. */
export const linkBody = z.strictObject({ host: hostName });

/** `POST /auth/profile/git/links/finish`: what the host sent back. */
export const linkFinishBody = z.strictObject({
  code: z.string().min(1).max(2048),
  state: z.string().regex(/^vgs_[\w-]{43}$/),
});

/**
 * How an account is linked on a host, if it can be. A self-managed GitLab needs
 * the client id of an application for `glab`, and Gitea that of an application
 * kept for linking.
 *
 * @param {GitAccountRecord[]} accounts - Vespiary's accounts
 * @param {Record<string, string>} apps - The applications for linking, by host
 * @param {OwnHost} target - A host people can connect
 * @returns {LinkHost[]} It, if an account can be linked on it
 */
const linkHost = (accounts, apps, target) => {
  const configured = accounts.filter(account => account.host === target.host);
  const { host, hostType } = target;
  const app = apps[host];

  if (configured.length === 0 || hostType === 'generic') {
    return [];
  }

  if (hostType === 'gitea') {
    const shared = configured.some(account => account.clientId === app);

    return app && !shared
      ? [
          {
            ...target,
            hostType,
            via: 'redirect',
            app: {
              clientId: app,
              baseUrl: installationBase(target),
              server: requireApi(target),
            },
          },
        ]
      : [];
  }

  if (hostType === 'github' || host === 'gitlab.com') {
    return [{ ...target, hostType, via: 'code' }];
  }

  const clientId = app ?? configured.find(item => item.clientId)?.clientId;

  return clientId ? [{ ...target, hostType, via: 'code', clientId }] : [];
};

/**
 * The hosts an account can be linked on: those Vespiary has a Git account for,
 * that a person can sign in to.
 *
 * @param {Pick<Services, 'git' | 'settings'>} services - Vespiary's accounts and
 * the applications for linking
 * @returns {Promise<LinkHost[]>} The hosts
 */
export const linkHosts = async services => {
  const accounts = await services.git.listAccounts();
  const hosts = await ownHosts(services);
  const instance = await services.settings.get('instance');
  const apps = instance.gitLinkApps ?? {};

  return hosts.flatMap(target => linkHost(accounts, apps, target));
};

/**
 * @param {FastifyRequest} request - The request
 * @returns {string} The person it is from: `requireSelf` let nobody else in
 */
const selfOf = request => String(authOf(request).personId);

/**
 * The session a sign-in belongs to: nobody else can go on with it. A sign-in
 * with a code goes on through the routes of a person's Git sign-ins.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The key
 */
const sessionOf = request => {
  const { sessionKey, personId } = authOf(request);

  return `self:${personId}:${sessionKey}`;
};

/**
 * A person's linked accounts, and the hosts they can link one on.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ links: unknown[], hosts: unknown[] }>} Both
 */
const overview = async (ctx, request) => {
  const links = await ctx.services.git.of(selfOf(request)).gitLinks();
  const hosts = await linkHosts(ctx.services);

  return {
    links,
    hosts: hosts.map(({ host, hostType, via }) => ({ host, hostType, via })),
  };
};

/**
 * Starts the sign-in that links an account.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The code to enter, or the address to go to (201)
 */
const start = async (ctx, request, reply) => {
  const host = validate(linkBody, request.body, 'body').host;
  const hosts = await linkHosts(ctx.services);
  const target = hosts.find(item => item.host === host);

  if (!target) {
    throw invalid(
      `${host} is not on the list: an owner has to add a Git account of Vespiary's for it first`
    );
  }

  const personId = selfOf(request);
  const given = await ctx.services.git.of(personId).passkeyGiven();
  const owner = {
    key: sessionOf(request),
    actor: authOf(request).actor,
    personId,
    given,
  };
  const started = await (target.via === 'redirect'
    ? startLinkOAuth(ctx, target.app, owner)
    : ctx.devices.start(owner, {
        host: target.host,
        // A Gitea host goes the other way.
        hostType: /** @type {'github' | 'gitlab'} */ (target.hostType),
        apiUrl: target.apiUrl,
        label: target.host,
        method: 'cli',
        clientId: target.clientId,
        link: true,
      }));
  reply.header('cache-control', 'no-store');
  reply.status(201);

  return started;
};

/**
 * Finishes a sign-in the browser came back from.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The linked accounts, and which is new (201)
 */
const finish = async (ctx, request, reply) => {
  const body = validate(linkFinishBody, request.body, 'body');
  const linked = await finishLinkOAuth(ctx, body, sessionOf(request));
  const own = await overview(ctx, request);
  reply.header('cache-control', 'no-store');
  reply.status(201);

  return { ...own, linked };
};

/**
 * Removes a linked account of a person, for them or for an owner.
 *
 * @param {Pick<GitRouteContext, 'services'>} ctx - The route context
 * @param {FastifyRequest} request - The request, for the audit log
 * @param {{ personId: string, id: string }} item - Whose, and which
 * @returns {Promise<void>}
 */
export const removeLinkOf = async (ctx, request, { personId, id }) => {
  const git = ctx.services.git.of(personId);
  await ctx.services.kv.transaction(async () => {
    const removed = await git.removeGitLink(id);
    await audit(ctx.services, request, {
      action: 'git.link.remove',
      target: id,
      data: { host: removed.host, personId },
    });
  });
};

/**
 * Removes a linked account of the caller.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const remove = async (ctx, request, reply) => {
  const id = validate(idParams, request.params, 'params').id;
  await removeLinkOf(ctx, request, { personId: selfOf(request), id });
  reply.status(204);
};

/**
 * What linking an account does, for the passkey prompt.
 *
 * @param {GitRouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const links = (_ctx, request) => {
  const host = validate(linkBody, request.body, 'body').host;

  return {
    line: 'waysIn',
    page: '/#/profile',
    where: 'Profile',
    sentence: `Link your account on ${shown(host)} to yourself`,
  };
};

const PATH = '/auth/profile/git/links';

/**
 * Linking one's own accounts at Git hosts. Every route is for the person's
 * dashboard session alone: no owner, token, agent or command on the server can
 * add one, and none takes a person's id.
 *
 * @returns {RouteSpec<GitRouteContext>[]} The routes
 */
export const linkRoutes = () => {
  const self = requireSelf();

  return /** @type {Omit<RouteSpec<GitRouteContext>, 'preHandler'>[]} */ ([
    { method: 'GET', url: PATH, handler: overview },
    {
      method: 'POST',
      url: PATH,
      noToken: true,
      sensitive: { lines: ['waysIn'], action: links },
      handler: start,
    },
    { method: 'POST', url: `${PATH}/finish`, noToken: true, handler: finish },
    { method: 'DELETE', url: `${PATH}/:id`, noToken: true, handler: remove },
  ]).map(route => ({ ...route, preHandler: self }));
};

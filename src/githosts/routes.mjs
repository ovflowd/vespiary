import { z } from 'zod';

import { audit, authOf, idParams, validate } from '#api/helpers.mjs';
import { accountView } from '#git/job-tools.mjs';
import {
  addsAccount,
  replacesCredential,
  waysIn,
} from '#git/sensitive-actions.mjs';
import { requireTerms } from '#integrations/terms.mjs';

import {
  browserStart,
  browserFinish,
  startBrowserOAuth,
  finishBrowserOAuth,
} from './browser-oauth.mjs';
import { authKind, selection } from './catalogue.mjs';
import {
  connectionTarget,
  hostInput,
  plan,
  replacePat,
  verifyConnection,
} from './connection.mjs';
import { discover } from './inspection.mjs';

/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { GitRouteContext } from '#git/routes.mjs' */

export const planBody = hostInput.extend({ auth: authKind, selection });

export const replaceBody = z.strictObject({
  confirmWrites: z.boolean().optional(),
  selection,
  token: z.string().trim().min(1).max(32768),
});

/**
 * Bind the OAuth round trip to a single browser or CLI session.
 * @param {import('fastify').FastifyRequest} request - Administrator
 * @returns {{key:string,actor:string,web:boolean}} Sign-in owner
 */
const browserOwner = request => {
  const auth = authOf(request);
  return {
    key: JSON.stringify([auth.via, auth.sessionKey, auth.tokenId, auth.actor]),
    actor: auth.actor,
    web: auth.via === 'web',
  };
};

/**
 * Mount browser authorization entry points.
 * @param {ReturnType<typeof import('#api/auth/guard.mjs').requireAdmin>} admin - Integrations guard
 * @returns {RouteSpec<GitRouteContext>[]} Browser OAuth routes
 */
const browserRoutes = admin => [
  {
    method: 'POST',
    url: '/git/hosts/oauth',
    preHandler: admin,
    sensitive: waysIn(addsAccount(browserStart)),
    /**
     * Begin a browser sign-in.
     * @param ctx - Host services
     * @param request - OAuth app and installation
     * @param reply - No-store response
     */
    async handler(ctx, request, reply) {
      const receipt = await requireTerms(
        ctx.services,
        request,
        '/git/hosts/oauth',
        'gitea'
      );
      const body = validate(browserStart, request.body, 'body');
      reply.header('cache-control', 'no-store');
      return startBrowserOAuth(ctx, body, {
        ...browserOwner(request),
        receipt,
      });
    },
  },
  {
    method: 'POST',
    url: '/git/hosts/oauth/finish',
    preHandler: admin,
    /**
     * Complete a browser sign-in.
     * @param ctx - Host services
     * @param request - Callback code and state
     * @param reply - No-store response
     */
    async handler(ctx, request, reply) {
      const body = validate(browserFinish, request.body, 'body');
      reply.header('cache-control', 'no-store');
      const account = await finishBrowserOAuth(
        ctx,
        body,
        browserOwner(request)
      );
      return accountView(account);
    },
  },
];

/**
 * Register administrator-only host configuration and verification.
 * @param {ReturnType<typeof import('#api/auth/guard.mjs').requireAdmin>} admin - Integrations guard
 * @returns {RouteSpec<GitRouteContext>[]} Host routes
 */
export const gitHostRoutes = admin => [
  ...browserRoutes(admin),
  {
    method: 'POST',
    url: '/git/hosts/discover',
    preHandler: admin,
    /**
     * Report public server information.
     * @param ctx - Host transport
     * @param request - Discovery input
     */
    handler: (ctx, request) =>
      discover(ctx.host.fetch, validate(hostInput, request.body, 'body')),
  },
  {
    method: 'POST',
    url: '/git/hosts/permissions',
    preHandler: admin,
    /**
     * Prepare a scope string or PAT settings URL.
     * @param _ctx - Integration services
     * @param request - Permission selection
     */
    handler: (_ctx, request) => {
      const body = validate(planBody, request.body, 'body');
      return plan(body, body.auth, body.selection);
    },
  },
  {
    method: 'POST',
    url: '/git/accounts/:id/verify-grants',
    preHandler: admin,
    /**
     * Verify the current credential.
     * @param ctx - Integration services
     * @param request - Account identifier
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const account = await ctx.services.git.getAccount(id, { idOnly: true });
      const verified = await verifyConnection(ctx, account);
      return accountView(verified);
    },
  },
  {
    method: 'PATCH',
    url: '/git/accounts/:id/permissions',
    preHandler: admin,
    sensitive: waysIn(replacesCredential(replaceBody, 'token')),
    /**
     * Verify and replace a PAT.
     * @param ctx - Integration services
     * @param request - Account identifier and replacement
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const body = validate(replaceBody, request.body, 'body');
      const account = await ctx.services.git.getAccount(id, { idOnly: true });
      connectionTarget(account);
      const updated = await replacePat(ctx, account, body.selection, body);
      await audit(ctx.services, request, {
        action: 'git.account.permissions',
        target: id,
        data: {
          capabilities: updated.connection?.selection,
          confirmWrites: body.confirmWrites,
        },
      });
      return accountView(updated);
    },
  },
];

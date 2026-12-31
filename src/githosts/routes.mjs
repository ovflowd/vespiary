import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { idParams, validate } from '#api/validation.mjs';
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
import { setCiWrite } from './ci-write.mjs';
import {
  connectionTarget,
  hostInput,
  plan,
  replacePat,
  verifyConnection,
} from './connection.mjs';
import { discover } from './inspection.mjs';

/** @import { requireAdmin } from '#api/auth/guard.mjs' */
/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { GitRouteContext } from '#git/routes.mjs' */

export const planBody = hostInput.extend({ auth: authKind, selection });

const replaceBody = z.strictObject({
  confirmWrites: z.boolean().optional(),
  selection,
  token: z.string().trim().min(1).max(32768),
});
export const updatePermissionsBody = z.union([
  replaceBody,
  z.strictObject({ enableCiWrite: z.boolean() }),
]);

/**
 * Bind the OAuth round trip to a single browser or CLI session.
 * @param {FastifyRequest} request - Administrator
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
 * @param {ReturnType<typeof requireAdmin>} admin - Integrations guard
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
     * @param {GitRouteContext} ctx - Host services
     * @param {FastifyRequest} request - OAuth app and installation
     * @param {FastifyReply} reply - No-store response
     * @returns {Promise<{ url: string; }>} The URL to open on the Git host.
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
     * @param {GitRouteContext} ctx - Host services
     * @param {FastifyRequest} request - Callback code and state
     * @param {FastifyReply} reply - No-store response
     * @returns {Promise<ReturnType<typeof accountView>>}
     * The saved account with its job-tool capabilities.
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
 * @param {ReturnType<typeof requireAdmin>} admin - Integrations guard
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
     * @param {GitRouteContext} ctx - Host transport
     * @param {FastifyRequest} request - Discovery input
     * @returns {ReturnType<typeof discover>}
     * Public capabilities and the outcome of the connection and TLS checks.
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
     * @param {GitRouteContext} _ctx - Integration services
     * @param {FastifyRequest} request - Permission selection
     * @returns {{ permissions: string[];
     * scope: string;
     * patUrl: string | null;
     * }}
     * Required permissions and the host's token settings URL, when available.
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
     * @param {GitRouteContext} ctx - Integration services
     * @param {FastifyRequest} request - Account identifier
     * @returns {Promise<ReturnType<typeof accountView>>}
     * The verified account with its current job-tool capabilities.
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
    sensitive: waysIn(replacesCredential(updatePermissionsBody, 'token')),
    /**
     * Verify a replacement credential or change CI write for a GitHub connection.
     * @param {GitRouteContext} ctx - Integration services
     * @param {FastifyRequest} request - Account identifier and replacement
     * @returns {Promise<ReturnType<typeof accountView>>}
     * The updated account with the new credential's job-tool capabilities.
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const body = validate(updatePermissionsBody, request.body, 'body');
      const account = await ctx.services.git.getAccount(id, { idOnly: true });
      connectionTarget(account);
      let updated;
      if ('enableCiWrite' in body) {
        updated = await setCiWrite(ctx, account, body.enableCiWrite);
      } else {
        updated = await replacePat(ctx, account, body.selection, body);
      }
      await audit(ctx.services, request, {
        action: 'git.account.permissions',
        target: id,
        data: {
          capabilities: updated.connection?.selection,
          ...('enableCiWrite' in body
            ? { enableCiWrite: body.enableCiWrite }
            : { confirmWrites: body.confirmWrites }),
        },
      });
      return accountView(updated);
    },
  },
];

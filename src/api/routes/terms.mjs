import {
  challengeBody,
  issueTerms,
  recordTerms,
  requireTerms,
  termsOwner,
} from '#integrations/terms.mjs';
import { installVersion } from '#services/terms.mjs';

import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';

/** @import {FastifyInstance, FastifyRequest} from 'fastify' */
/** @import {RouteContext,RouteSpec} from '../types.d.ts' */

/** @type {RouteSpec[]} */
const routes = [
  {
    method: 'POST',
    url: '/integrations/terms/challenge',
    // Everybody reviews the terms of the accounts they connect for themselves.
    // `issueTerms` refuses tokens.
    preHandler: requireRead(),
    /**
     * Start a personal review.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - A person's request
     * @returns {Promise<{ challengeId: string, kind: string, termsVersion: string, expiresAt: number, acknowledgedVersion: string | undefined }>}
     * The challenge and the version already acknowledged, if any.
     */
    handler: async (ctx, request) => {
      const challenge = await issueTerms(ctx.services, request);
      const versions = await ctx.services.terms.versions();
      return {
        ...challenge,
        acknowledgedVersion: installVersion(versions, challenge.kind),
      };
    },
  },
  {
    method: 'POST',
    url: '/integrations/terms/install',
    preHandler: requireAdmin(),
    /**
     * Standalone installs have no integration creation request.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Owner request
     * @returns {ReturnType<typeof requireTerms>}
     * The receipt for the standalone acknowledgement.
     */
    handler: async (ctx, request) => {
      termsOwner(request);
      const { kind } = validate(challengeBody.loose(), request.body, 'body');
      const receipt = await requireTerms(ctx.services, request, '', kind);
      await recordTerms(ctx.services, receipt, 'install');
      return receipt;
    },
  },
];

/** Account creation and settings imports need terms even without the integrations module.
 * @param {FastifyInstance} app - API scope
 * @param {RouteContext} ctx - Daemon
 */
export const registerTermsRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, routes);
};

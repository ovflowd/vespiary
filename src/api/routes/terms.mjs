import {
  challengeBody,
  issueTerms,
  requireTerms,
  termsOwner,
} from '#integrations/terms.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes, validate } from '../helpers.mjs';

/** @import {FastifyInstance, FastifyRequest} from 'fastify' */
/** @import {RouteContext,RouteSpec} from '../types.d.ts' */

/** @type {RouteSpec[]} */
const routes = [
  {
    method: 'POST',
    url: '/integrations/terms/challenge',
    preHandler: requireAdmin(),
    /** Start a personal review.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Owner request
     */
    handler: (ctx, request) => issueTerms(ctx.services, request),
  },
  {
    method: 'POST',
    url: '/integrations/terms/install',
    preHandler: requireAdmin(),
    /** Standalone installs have no integration creation request.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Owner request
     */
    handler: (ctx, request) => {
      termsOwner(request);
      const { kind } = validate(challengeBody.loose(), request.body, 'body');
      return requireTerms(ctx.services, request, '', kind);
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

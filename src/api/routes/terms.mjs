import { issueTerms } from '#integrations/terms.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../helpers.mjs';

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
];

/** Account creation and settings imports need terms even without the integrations module.
 * @param {FastifyInstance} app - API scope
 * @param {RouteContext} ctx - Daemon
 */
export const registerTermsRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, routes);
};

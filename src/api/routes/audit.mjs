import { z } from 'zod';

import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes, validate } from '../helpers.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  before: z.string().min(1).optional(),
  action: z.string().min(1).optional(),
  actor: z.string().min(1).optional(),
});

/**
 * Lists audit entries, newest first.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ entries: unknown[] }>} The entries
 */
const listAudit = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const entries = await ctx.services.audit.list(query);

  return { entries };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/audit',
    preHandler: requireAdmin(),
    handler: listAudit,
  },
];

/**
 * The audit log, for admins.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerAuditRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

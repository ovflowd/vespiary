import { z } from 'zod';

import { idCursor } from '#services/utils.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes, validate } from '../helpers.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  area: z.literal('integrations').optional(),
  search: z.string().trim().min(1).max(200).optional(),
  since: z.iso.date().optional(),
  until: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  before: idCursor.optional(),
  action: z.string().min(1).optional(),
  actor: z.string().min(1).optional(),
});

/**
 * Lists audit entries, newest first.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ entries: unknown[], next: string | null }>} The entries
 */
const listAudit = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  return ctx.services.audit.page(query);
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

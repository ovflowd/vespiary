import { z } from 'zod';

import { TOKEN_ROLES } from '#services/constants.mjs';

import { audit } from '../audit.mjs';
import { tokenOwnerOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { OAUTH_SCOPE_PREFIX } from '../auth/oauth/constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const createBody = z.strictObject({
  label: z.string().trim().min(1).max(200),
  role: z.enum(TOKEN_ROLES),
  ttlSec: z.number().int().min(60).nullable().optional(),
  scope: z
    .string()
    .min(1)
    .max(200)
    .refine(
      scope => !scope.startsWith(OAUTH_SCOPE_PREFIX),
      `an ${OAUTH_SCOPE_PREFIX} scope is only for MCP clients that sign in`
    )
    .optional(),
});

export const listQuery = z.object({ all: queryFlag });

/**
 * Lists API tokens (never their plaintext).
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ tokens: unknown[] }>} The tokens
 */
const listTokens = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const tokens = await ctx.services.tokens.list({ includeRevoked: query.all });

  return { tokens };
};

/**
 * Creates a token. The plaintext token is in this response only; it is
 * stored as a SHA-256 digest.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The token with its plaintext (201)
 */
const createToken = async (ctx, request, reply) => {
  const body = validate(createBody, request.body, 'body');
  const created = await ctx.services.tokens.create({
    ownerId: tokenOwnerOf(request),
    label: body.label,
    role: body.role,
    ttl: body.ttlSec ? body.ttlSec * 1000 : null,
    scope: body.scope ?? null,
  });

  await audit(ctx.services, request, {
    action: 'token.create',
    target: created.id,
    data: { label: body.label, role: body.role, ttlSec: body.ttlSec },
  });

  reply.status(201);
  reply.header('cache-control', 'no-store');

  return created;
};

/**
 * Revokes a token (admin only) and audits it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const revokeToken = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  await ctx.services.tokens.revoke(id);
  await audit(ctx.services, request, { action: 'token.revoke', target: id });

  reply.status(204);
};

const admin = requireAdmin();

/** @type {RouteSpec[]} */
const ROUTES = [
  { method: 'GET', url: '/tokens', preHandler: admin, handler: listTokens },
  { method: 'POST', url: '/tokens', preHandler: admin, handler: createToken },
  {
    method: 'DELETE',
    url: '/tokens/:id',
    preHandler: admin,
    handler: revokeToken,
  },
];

/**
 * API tokens, for admins.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTokenRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

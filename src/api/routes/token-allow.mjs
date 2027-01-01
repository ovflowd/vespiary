/** A token the caller may act on, and letting one act from an address. */

import { z } from 'zod';

import { quoted, shown } from '#access/sensitive.mjs';
import { notFound } from '#core/errors.mjs';
import { TOKEN_ADDRESS_MAX } from '#services/token-guard-constants.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext } from '../types.d.ts' */
export const allowBody = z.strictObject({
  address: z
    .string()
    .min(1)
    .max(TOKEN_ADDRESS_MAX)
    .describe('The address, as the list of tokens shows it.'),
});

/**
 * A token the caller may act on: an owner any, anybody else their own.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {string} id - The token
 * @returns {Promise<{ id: string, label: string }>} The token
 */
export const ownToken = async (ctx, request, id) => {
  const auth = authOf(request);
  const tokens = await ctx.services.tokens.list({
    includeRevoked: true,
    ...(auth.role !== 'admin' && { personId: String(auth.personId) }),
  });
  const token = tokens.find(item => item.id === id);

  if (!token) {
    throw notFound(`token ${id} not found`);
  }

  return token;
};

/**
 * Letting a token act from an address: what the guard held there then goes
 * through.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
export const lets = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const address = validate(allowBody, request.body, 'body').address;
  const token = await ownToken(ctx, request, id);

  return {
    line: 'tokens',
    sentence: `Let the token ${quoted(token.label)} act from ${shown(address)}`,
  };
};

/**
 * Allows a token from an address and audits it. No token can: a person ends
 * what the guard holds.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const allowToken = async (ctx, request, reply) => {
  const id = validate(idParams, request.params, 'params').id;
  const address = validate(allowBody, request.body, 'body').address;
  const auth = authOf(request);

  await ownToken(ctx, request, id);
  await ctx.services.tokenGuard.allow({
    tokenId: id,
    address,
    by: auth.personId ?? auth.actor,
  });
  await audit(ctx.services, request, {
    action: 'token.allow',
    target: id,
    data: { address },
  });

  reply.status(204);
};

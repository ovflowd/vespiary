import { principalOf } from '#access/principal.mjs';
import { unauthenticated } from '#core/errors.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Auth } from '../types.d.ts' */

/**
 * The caller of a request that must be authenticated.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Auth} Who is calling
 * @throws {VespiaryError} `E_UNAUTHENTICATED`
 * when nobody is
 */
export const authOf = request => {
  if (!request.auth) {
    throw unauthenticated('authentication required');
  }

  return request.auth;
};

/**
 * The `{ by }` actor passed to service mutations.
 *
 * @param {FastifyRequest} request - The request
 * @returns {{ by: string, principal:string, personId?:string|null }} The caller's actor label
 */
export const actorOf = request => {
  const auth = authOf(request);
  return {
    by: auth.actor,
    personId: auth.personId,
    principal: principalOf(auth),
  };
};

/**
 * Who a token the caller creates belongs to, so it ends with them. One made
 * through another token belongs to that token's owner, else to the token.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The person's id, `cli`, or the calling token's id
 */
export const tokenOwnerOf = request => {
  const auth = authOf(request);

  return auth.personId ?? auth.ownerId ?? auth.principal ?? auth.actor;
};

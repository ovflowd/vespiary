import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { signInQr, signInQrQuery } from '#core/qr.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/** @import { LoginOwner } from './types.d.ts' */

export const loginCodeBody = z.strictObject({
  code: z.string().trim().min(1).max(4096),
});

/**
 * Who calls, as the owner of the sign-ins they start: the same token or web
 * session, not only the same person.
 *
 * @param {FastifyRequest} request - The request
 * @returns {LoginOwner} The owner
 */
export const ownerOf = request => {
  const auth = authOf(request);

  return {
    actor: auth.actor,
    personId: auth.personId,
    via: auth.via,
    key: `${auth.via}:${auth.tokenId ?? auth.sessionHash ?? auth.actor}`,
  };
};

/**
 * Keeps a sign-in's answer, which may carry its link and code, out of every
 * cache.
 *
 * @param {FastifyReply} reply - The reply
 * @returns {void}
 */
export const noStore = reply => {
  reply.header('cache-control', 'no-store');
};

/**
 * Mounts the routes of a running sign-in, admin only: follow it, draw its
 * link's QR code, paste its code, cancel it. Each answers only the token or
 * web session that started it.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {LoginSessions} logins - The node's sign-ins
 * @returns {void}
 */
export const registerSessionRoutes = (app, logins) => {
  app.get(
    '/login-sessions/:id',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);

      noStore(reply);

      return logins.get(id, ownerOf(request));
    }
  );

  app.get(
    '/login-sessions/:id/qr',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { format } = validate(signInQrQuery, request.query);

      noStore(reply);

      return signInQr(logins.link(id, ownerOf(request)), format);
    }
  );

  app.post(
    '/login-sessions/:id/code',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { code } = validate(loginCodeBody, request.body);

      noStore(reply);

      return logins.submitCode(id, ownerOf(request), code);
    }
  );

  app.delete(
    '/login-sessions/:id',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);

      noStore(reply);

      return logins.cancel(id, ownerOf(request));
    }
  );
};

import { notFound } from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { clearSessionCookies } from './relying-party.mjs';
import { sessionParams } from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { AuthContext } from './types.d.ts' */

/**
 * Lists the dashboard sessions, marking the caller's own.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ sessions: { id: string; label: string | null; credentialId: string | null; person: { id: string; name: string | null; } | null; createdAt: number; expiresAt: number; lastSeenAt: number; ip: string | null; userAgent: string | null; current: boolean; }[]; }>} The sessions,
 * identified by the hash of their id
 */
export const listSessions = async (ctx, request) => {
  const sessions = await ctx.services.webSessions.list();

  return {
    sessions: sessions.map(session => ({
      id: session.idHash,
      label: session.userLabel,
      credentialId: session.credentialId,
      person: session.personId
        ? { id: session.personId, name: session.personName }
        : null,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      lastSeenAt: session.lastSeenAt,
      ip: session.ip,
      userAgent: session.userAgent,
      current: session.idHash === request.auth?.sessionHash,
    })),
  };
};

/**
 * Ends a dashboard session by its hash (admin only).
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const revokeSession = async (ctx, request, reply) => {
  const { id } = validate(sessionParams, request.params, 'params');
  const removed = await ctx.services.webSessions.revokeByHash(id);

  if (!removed) {
    throw notFound('session not found or already ended');
  }

  await audit(ctx.services, request, {
    action: 'auth.session.revoke',
    target: id.slice(0, 16),
  });

  if (request.auth?.sessionHash === id) {
    clearSessionCookies(request, reply);
  }

  reply.status(204);
};

/**
 * Ends every session.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<{ revoked: number }>} How many sessions ended
 */
export const revokeAllSessions = async (ctx, request, reply) => {
  const revoked = await ctx.services.webSessions.revokeAll();

  await audit(ctx.services, request, {
    action: 'auth.session.revoke-all',
    data: { revoked },
  });

  if (request.auth?.via === 'web') {
    clearSessionCookies(request, reply);
  }

  return { revoked };
};

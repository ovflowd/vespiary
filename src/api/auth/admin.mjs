import { HOUR_MS } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';

import { audit, authOf, validate } from '../helpers.mjs';
import { requireAdmin } from './guard.mjs';
import { toPasskey } from './passkeys.mjs';
import { clearSessionCookies, dashboardBaseUrl } from './relying-party.mjs';
import {
  inviteBody,
  inviteParams,
  passkeyParams,
  sessionParams,
} from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '../types.d.ts' */
/** @import { AuthContext } from './types.d.ts' */

/**
 * Hands out a fresh first-run setup code.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<{ code: string, expiresAt: number }>} The code (201)
 */
const createSetupCode = async (ctx, request, reply) => {
  const created = await ctx.services.webSessions.createSetupCode();

  if (!created) {
    throw conflict(
      'setup is already complete: add passkeys with `vespiary auth invite` instead'
    );
  }

  ctx.setupThrottle.reset();

  await audit(ctx.services, request, {
    action: 'auth.setup-code',
    data: { expiresAt: created.expiresAt },
  });

  reply.header('cache-control', 'no-store');
  reply.status(201);

  return created;
};

/**
 * Lists the registered passkeys, marking the caller's own.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ passkeys: ReturnType<typeof toPasskey>[] }>} The passkeys
 */
const listPasskeys = async (ctx, request) => {
  const credentials = await ctx.services.webSessions.listCredentials();

  return {
    passkeys: credentials.map(credential =>
      toPasskey(credential, request.auth?.credentialId)
    ),
  };
};

/**
 * Removes a passkey. From the dashboard, the last one cannot go: that would
 * lock everybody out.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removePasskey = async (ctx, request, reply) => {
  const { webSessions } = ctx.services;
  const { id } = validate(passkeyParams, request.params, 'params');
  const auth = authOf(request);
  const credential = await webSessions.getCredential(id);

  if (!credential) {
    throw notFound(`passkey ${id} not found`);
  }

  if (auth.via === 'web') {
    const all = await webSessions.listCredentials();

    if (all.length === 1) {
      throw conflict(
        'this is the last passkey: add another one first, or remove it with `vespiary auth revoke`'
      );
    }
  }

  await webSessions.removeCredential(id);
  await audit(ctx.services, request, {
    action: 'auth.passkey.remove',
    target: id,
    data: { label: credential.userLabel },
  });

  if (auth.via === 'web' && auth.credentialId === id) {
    clearSessionCookies(request, reply);
  }

  reply.status(204);
};

/**
 * Lists the dashboard sessions, marking the caller's own.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ sessions: Record<string, unknown>[] }>} The sessions,
 * identified by the hash of their id
 */
const listSessions = async (ctx, request) => {
  const sessions = await ctx.services.webSessions.list();

  return {
    sessions: sessions.map(session => ({
      id: session.idHash,
      label: session.userLabel,
      credentialId: session.credentialId,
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
const revokeSession = async (ctx, request, reply) => {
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
const revokeAllSessions = async (ctx, request, reply) => {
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

/**
 * Lists the open invites.
 *
 * @param {AuthContext} ctx - The auth route context
 * @returns {Promise<{ invites: unknown[] }>} The invites
 */
const listInvites = async ctx => {
  const invites = await ctx.services.webSessions.listInvites();

  return { invites };
};

/**
 * Revokes an open invite.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ id: string, revoked: true }>} The revoked invite
 */
const revokeInvite = async (ctx, request) => {
  const { id } = validate(inviteParams, request.params, 'params');
  const removed = await ctx.services.webSessions.revokeInvite(id);

  if (!removed) {
    throw notFound(`no open invite ${id}`);
  }

  await audit(ctx.services, request, {
    action: 'auth.invite.revoke',
    target: id,
  });

  return { id, revoked: true };
};

/**
 * Creates an invite link that registers one more passkey.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<Record<string, unknown>>} The invite and its URL (201)
 */
const createInvite = async (ctx, request, reply) => {
  const body = validate(inviteBody, request.body, 'body');
  const invite = await ctx.services.webSessions.createInvite({
    label: body.label,
    ttlMs: body.ttlHours * HOUR_MS,
  });
  const instance = await ctx.services.settings.get('instance');
  const dashboard = await ctx.dashboardSettings();
  const base = dashboardBaseUrl(request, {
    publicUrl: instance.publicUrl,
    origins: dashboard.origins,
    port: ctx.config.listen.port,
  });

  await audit(ctx.services, request, {
    action: 'auth.invite.create',
    data: { label: invite.label, ttlHours: body.ttlHours },
  });

  reply.header('cache-control', 'no-store');
  reply.status(201);

  return { ...invite, url: `${base}/#/invite/${invite.code}` };
};

const admin = requireAdmin();

/** @type {RouteSpec<AuthContext>[]} */
export const ADMIN_ROUTES = [
  {
    method: 'POST',
    url: '/auth/setup-code',
    preHandler: admin,
    handler: createSetupCode,
  },
  {
    method: 'GET',
    url: '/auth/passkeys',
    preHandler: admin,
    handler: listPasskeys,
  },
  {
    method: 'DELETE',
    url: '/auth/passkeys/:id',
    preHandler: admin,
    handler: removePasskey,
  },
  {
    method: 'GET',
    url: '/auth/sessions',
    preHandler: admin,
    handler: listSessions,
  },
  {
    method: 'DELETE',
    url: '/auth/sessions/:id',
    preHandler: admin,
    handler: revokeSession,
  },
  {
    method: 'POST',
    url: '/auth/sessions/revoke-all',
    preHandler: admin,
    handler: revokeAllSessions,
  },
  {
    method: 'GET',
    url: '/auth/invites',
    preHandler: admin,
    handler: listInvites,
  },
  {
    method: 'DELETE',
    url: '/auth/invites/:id',
    preHandler: admin,
    handler: revokeInvite,
  },
  {
    method: 'POST',
    url: '/auth/invites',
    preHandler: admin,
    handler: createInvite,
  },
];

import { HOUR_MS } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { wizardBody } from '#services/web-setup.mjs';

import { audit, authOf, validate } from '../helpers.mjs';
import { requireAdmin, requireRead } from './guard.mjs';
import { toPasskey } from './passkeys.mjs';
import { clearSessionCookies, dashboardBaseUrl } from './relying-party.mjs';
import {
  inviteBody,
  inviteParams,
  passkeyParams,
  passkeyUpdateBody,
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
      'setup is already complete: add passkeys with `vespiary people invite` instead'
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
 * lock everybody out. The CLI's socket may, since it can always invite again.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removePasskey = async (ctx, request, reply) => {
  const { id } = validate(passkeyParams, request.params, 'params');
  const auth = authOf(request);
  const removed = await ctx.services.webSessions.removeCredential(id, {
    keepLast: auth.via === 'web',
  });

  await audit(ctx.services, request, {
    action: 'auth.passkey.remove',
    target: id,
    data: { label: removed.userLabel, person: removed.personName },
  });

  if (auth.via === 'web' && auth.credentialId === id) {
    clearSessionCookies(request, reply);
  }

  reply.status(204);
};

/**
 * Renames a passkey, or gives it to another person, by id, name or alias.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<ReturnType<typeof toPasskey>>} The passkey
 */
const updatePasskey = async (ctx, request) => {
  const { id } = validate(passkeyParams, request.params, 'params');
  const body = validate(passkeyUpdateBody, request.body, 'body');
  let person;

  if (body.person !== undefined) {
    person = await ctx.services.people.get(body.person);
  }

  const { before, after } = await ctx.services.webSessions.updateCredential(
    id,
    { userLabel: body.label, personId: person?.id },
    { keepLast: authOf(request).via === 'web' }
  );

  // Sessions are audited as `passkey:<label>`: the old name and person keep
  // earlier entries readable after a rename or a move.
  await audit(ctx.services, request, {
    action: 'auth.passkey.update',
    target: id,
    data: {
      label: after.userLabel,
      person: after.personName,
      personId: after.personId,
      from: {
        label: before.userLabel,
        person: before.personName,
        personId: before.personId,
      },
    },
  });

  return toPasskey(after, request.auth?.credentialId);
};

/**
 * Lists the dashboard sessions, marking the caller's own.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns The sessions,
 * identified by the hash of their id
 */
const listSessions = async (ctx, request) => {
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
    data: { person: removed.person?.name, personId: removed.person?.id },
  });

  return { id, revoked: true };
};

/**
 * Creates an invite link that registers a passkey for a person, adding the
 * person first when they are new.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<Record<string, unknown>>} The invite and its URL (201)
 */
const createInvite = async (ctx, request, reply) => {
  const body = validate(inviteBody, request.body, 'body');
  const invite = await ctx.services.webSessions.inviteFor({
    person: body.person,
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

  if (invite.created) {
    await audit(ctx.services, request, {
      action: 'person.create',
      target: invite.person.id,
      data: body.person,
    });
  }

  await audit(ctx.services, request, {
    action: 'auth.invite.create',
    target: invite.person.id,
    data: {
      person: invite.person.name,
      idHash: invite.idHash,
      label: invite.label,
      ttlHours: body.ttlHours,
    },
  });

  reply.header('cache-control', 'no-store');
  reply.status(201);

  return { ...invite, url: `${base}/#/invite/${invite.code}` };
};

/**
 * Only the session identifies whose profile to return. Tokens have no profile.
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The signed-in caller
 * @returns {Promise<unknown>} Their person and sign-in records
 */
const profile = async (ctx, request) => {
  const auth = authOf(request);
  if (auth.via !== 'web' || !auth.personId) {
    throw notFound('no linked person');
  }
  const person = await ctx.services.people.get(auth.personId);
  if (person.id !== auth.personId) {
    throw notFound('no linked person');
  }
  const { passkeys } = await listPasskeys(ctx, request);
  const { sessions } = await listSessions(ctx, request);
  return {
    person,
    passkeys: passkeys.filter(key => key.person?.id === auth.personId),
    sessions: sessions.filter(session => session.person?.id === auth.personId),
  };
};

const admin = requireAdmin();

/** @type {RouteSpec<AuthContext>[]} */
export const ADMIN_ROUTES = [
  {
    method: 'GET',
    url: '/auth/profile',
    preHandler: requireRead(),
    handler: profile,
  },
  {
    method: 'POST',
    url: '/auth/wizard',
    preHandler: admin,
    /**
     * Attribute setup to the owner even when they use another passkey.
     * @param {AuthContext} ctx - Instance services
     * @param {FastifyRequest} request - Owner transition
     */
    handler: (ctx, request) => {
      const auth = authOf(request);
      return ctx.services.webSessions.updateWizard(
        validate(wizardBody, request.body, 'body'),
        auth.personId ?? auth.actor
      );
    },
  },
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
    method: 'PATCH',
    url: '/auth/passkeys/:id',
    preHandler: admin,
    handler: updatePasskey,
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

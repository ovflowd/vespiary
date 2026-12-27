import { conflict, notFound, forbidden } from '#core/errors.mjs';
import { wizardBody } from '#services/web-setup.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { authOf } from './caller.mjs';
import { requireAdmin, requireEverywhere, requireRead } from './guard.mjs';
import {
  createInvite,
  listInvites,
  revokeInvite,
  invites,
} from './invites.mjs';
import {
  listPasskeys,
  removePasskey,
  updatePasskey,
  movesPasskey,
} from './passkey-admin.mjs';
import {
  listSessions,
  revokeAllSessions,
  revokeSession,
} from './session-admin.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { VespiaryError } from '#core/errors.mjs' */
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
 * The setup code makes the first owner. Nobody has a passkey before that, so
 * a token is sent to the server instead of the dashboard.
 *
 * @param {AuthContext} _ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 * @throws {VespiaryError} `E_FORBIDDEN` for a token
 */
const opensSetup = (_ctx, request) => {
  if (authOf(request).via === 'token') {
    throw forbidden(
      'a token cannot make a setup code: run `vespiary setup-code` on the server'
    );
  }

  return {
    line: 'waysIn',
    sentence: 'Make the code that sets up the first owner',
  };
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
  const open = await ctx.services.webSessions.listInvites({
    personId: auth.personId,
  });
  return {
    person,
    passkeys: passkeys.filter(key => key.person?.id === auth.personId),
    invites: open,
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
     * @returns {ReturnType<AuthContext['services']['webSessions']['updateWizard']>}
     * Wizard progress with completion recorded separately.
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
    sensitive: { lines: ['waysIn'], action: opensSetup },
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
    sensitive: { lines: ['waysIn'], action: movesPasskey },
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
    preHandler: requireEverywhere('manage'),
    sensitive: { lines: ['waysIn'], action: invites },
    handler: createInvite,
  },
];

import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

import { invalid, notFound, unauthenticated } from '#core/errors.mjs';

import { validate } from '../helpers.mjs';
import { sessionIdOf } from './guard.mjs';
import {
  clearSessionCookies,
  resolveRelyingParty,
  setSessionCookie,
} from './relying-party.mjs';
import {
  CEREMONY_TIMEOUT_MS,
  ceremonyBody,
  codeBody,
  PUBLIC_LIMIT,
  SECRET_LIMIT,
} from './schemas.mjs';

/** @import { AuthenticationResponseJSON } from '@simplewebauthn/server' */
/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth, RouteSpec } from '../types.d.ts' */
/** @import { AuthContext } from './types.d.ts' */

/**
 * Re-reads the caller's web session and slides its cookie to the session's
 * expiry.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request carrying the cookie
 * @param {FastifyReply} reply - The reply that refreshes the cookie
 * @returns {Promise<{ expiresAt: number } | null>} The session's expiry, or
 * null when it ended
 */
const currentSession = async (ctx, request, reply) => {
  const sessionId = /** @type {string} */ (sessionIdOf(request));
  const ttlMs = await ctx.sessionTtlMs();
  const current = await ctx.services.webSessions.verify(sessionId, { ttlMs });

  if (!current) {
    return null;
  }

  setSessionCookie(reply, {
    request,
    sessionId,
    ttlMs: current.expiresAt - ctx.clock.now(),
  });

  return { expiresAt: current.expiresAt };
};

/**
 * The caller as the dashboard shows it.
 *
 * @param {Auth | null} auth - The caller
 * @returns
 * {{ actor: string, via: string, role: string, credentialId: string | null } | null}
 * The caller's public fields, or null when anonymous
 */
const userOf = auth =>
  auth
    ? {
        actor: auth.actor,
        via: auth.via,
        role: auth.role,
        credentialId: auth.credentialId ?? null,
      }
    : null;

/**
 * What the dashboard needs before it renders: setup state, the caller and
 * their session.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<Record<string, unknown>>} The auth state
 */
const authState = async (ctx, request, reply) => {
  const setup = await ctx.services.webSessions.setupState();
  const instance = await ctx.services.settings.get('instance');
  const dashboard = await ctx.dashboardSettings();
  const auth = request.auth;
  let session = null;

  if (auth?.via === 'web') {
    session = await currentSession(ctx, request, reply);
  }

  reply.header('cache-control', 'no-store');

  return {
    setup: { completed: setup.completed, codeActive: setup.codeActive },
    authenticated: Boolean(auth && auth.role !== 'node'),
    user: userOf(auth),
    session,
    instance: { name: instance.name, rpName: dashboard.rpName },
  };
};

/**
 * Checks a setup code before the browser starts a registration.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ ok: true, expiresAt: number | null }>} When the code
 * expires
 */
const checkSetup = async (ctx, request) => {
  const body = validate(codeBody, request.body, 'body');

  await ctx.checkSetupCode(request, body.code);

  const state = await ctx.services.webSessions.setupState();

  return { ok: true, expiresAt: state.codeExpiresAt };
};

/**
 * Checks an invite code before the browser starts a registration.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The invite's label and expiry
 */
const checkInvite = async (ctx, request) => {
  const body = validate(codeBody, request.body, 'body');
  const invite = await ctx.services.webSessions.checkInvite(body.code);

  if (!invite) {
    throw notFound(
      'this invite link is invalid or has expired: ask for a new one'
    );
  }

  return invite;
};

/**
 * Starts a sign-in ceremony.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ ceremonyId: string, options: unknown }>} The ceremony id
 * and the WebAuthn request options
 */
const loginOptions = async (ctx, request) => {
  const dashboard = await ctx.dashboardSettings();
  const relyingParty = resolveRelyingParty(request, dashboard);
  const options = await generateAuthenticationOptions({
    rpID: relyingParty.rpId,
    userVerification: 'required',
    timeout: CEREMONY_TIMEOUT_MS,
  });

  const ceremonyId = await ctx.ceremonies.begin({
    kind: 'login',
    challenge: options.challenge,
    rpId: relyingParty.rpId,
    origins: relyingParty.origins,
    purpose: null,
    secret: null,
    label: null,
  });

  return { ceremonyId, options };
};

/**
 * Completes a sign-in: verifies the assertion and starts a session.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply, which gets the session cookie
 * @returns
 * {Promise<{ signedIn: true, expiresAt: number, passkey: { id: string, label: string } }>}
 * The session expiry and the passkey used
 */
const loginVerify = async (ctx, request, reply) => {
  const { webSessions } = ctx.services;
  const body = validate(ceremonyBody, request.body, 'body');
  const dashboard = await ctx.dashboardSettings();

  resolveRelyingParty(request, dashboard);

  const ceremony = await ctx.ceremonies.take(body.ceremonyId, 'login');

  if (!ceremony) {
    throw invalid('this sign-in expired or was already used: try again');
  }

  const stored = await webSessions.getCredential(body.response.id);

  if (!stored) {
    throw unauthenticated('this passkey is not registered here');
  }

  let verification;

  try {
    verification = await verifyAuthenticationResponse({
      response: /** @type {AuthenticationResponseJSON} */ (
        /** @type {unknown} */ (body.response)
      ),
      expectedChallenge: ceremony.challenge,
      expectedOrigin: ceremony.origins,
      expectedRPID: ceremony.rpId,
      credential: {
        id: stored.id,
        publicKey: new Uint8Array(stored.publicKey),
        counter: stored.counter,
        transports: /** @type {any} */ (stored.transports),
      },
      requireUserVerification: true,
    });
  } catch (error) {
    request.log.info(
      { err: error, credentialId: stored.id },
      'passkey sign-in rejected'
    );

    throw unauthenticated('the passkey could not be verified');
  }

  if (!verification.verified) {
    throw unauthenticated('the passkey could not be verified');
  }

  await webSessions.touchCredential(
    stored.id,
    verification.authenticationInfo.newCounter
  );

  const expiresAt = await ctx.startSession(request, reply, stored.id);

  await ctx.services.audit.record({
    actor: `passkey:${stored.userLabel}`,
    via: 'web',
    action: 'auth.login',
    target: stored.id,
    data: { ip: request.ip ?? null },
  });

  return {
    signedIn: true,
    expiresAt,
    passkey: { id: stored.id, label: stored.userLabel },
  };
};

/**
 * Ends the caller's session and clears its cookie.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const logout = async (ctx, request, reply) => {
  const sessionId = sessionIdOf(request);

  if (sessionId) {
    await ctx.services.webSessions.revoke(sessionId);
  }

  if (request.auth?.via === 'web') {
    await ctx.services.audit.record({
      actor: request.auth.actor,
      via: 'web',
      action: 'auth.logout',
      target: request.auth.credentialId ?? null,
      data: {},
    });
  }

  clearSessionCookies(request, reply);
  reply.status(204);
};

/** @type {RouteSpec<AuthContext>[]} */
export const LOGIN_ROUTES = [
  { method: 'GET', url: '/auth/state', handler: authState },
  {
    method: 'POST',
    url: '/auth/setup/check',
    config: SECRET_LIMIT,
    handler: checkSetup,
  },
  {
    method: 'POST',
    url: '/auth/invites/check',
    config: SECRET_LIMIT,
    handler: checkInvite,
  },
  {
    method: 'POST',
    url: '/auth/login/options',
    config: PUBLIC_LIMIT,
    handler: loginOptions,
  },
  {
    method: 'POST',
    url: '/auth/login/verify',
    config: PUBLIC_LIMIT,
    handler: loginVerify,
  },
  { method: 'POST', url: '/auth/logout', handler: logout },
];

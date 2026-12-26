import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

import { invalid, notFound, unauthenticated } from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { sessionIdOf } from './guard.mjs';
import { recordFailedLogin } from './login-failures.mjs';
import {
  clearSessionCookies,
  resolveRelyingParty,
  setSessionCookie,
} from './relying-party.mjs';
import { rightsOf } from './rights.mjs';
import {
  CEREMONY_TIMEOUT_MS,
  ceremonyBody,
  codeBody,
  PUBLIC_LIMIT,
  SECRET_LIMIT,
} from './schemas.mjs';

/** @import { AuthenticationResponseJSON } from '@simplewebauthn/server' */
/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { WebAuthnCredential } from '#services/types.d.ts' */
/** @import { Auth, Rights, RouteSpec } from '../types.d.ts' */
/** @import { AuthContext, Ceremony } from './types.d.ts' */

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
 * A caller's rights with each project they are limited to named by both its
 * id and its name: a permission holds whichever was typed, and the dashboard
 * knows some things' project by id, others' by name. An entry no project
 * matches any more is dropped.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {Auth} auth - The caller
 * @returns {Promise<Rights>} Its rights
 */
const resolvedRights = async (ctx, auth) => {
  const rights = rightsOf(auth);

  if (rights.projects === null) {
    return rights;
  }

  const limited = new Set(rights.projects);
  const known = await ctx.services.projects.list();
  const projects = known.flatMap(project =>
    limited.has(project.id) || limited.has(project.name)
      ? [project.id, project.name]
      : []
  );

  return { ...rights, projects };
};

/**
 * The caller as the dashboard shows it, with the person a web session's
 * passkey belongs to, as the session's lookup found them, and what the
 * dashboard lets them do.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {Auth | null} auth - The caller
 * @returns
 * {Promise<{ actor: string, via: string, role: string, roles: readonly string[], credentialId: string | null, person: { id: string, name: string } | null, rights: Rights } | null>}
 * The caller's public fields, or null when anonymous
 */
const userOf = async (ctx, auth) => {
  if (!auth) {
    return null;
  }

  const rights = await resolvedRights(ctx, auth);

  return {
    actor: auth.actor,
    via: auth.via,
    role: auth.role,
    roles: auth.personRoles ?? [],
    credentialId: auth.credentialId ?? null,
    person: auth.personId
      ? { id: auth.personId, name: auth.personName ?? '' }
      : null,
    rights,
  };
};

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
  const { auth } = request;
  let session = null;

  if (auth?.via === 'web') {
    session = await currentSession(ctx, request, reply);
  }

  const user = await userOf(ctx, auth ?? null);

  let wizard;
  if (user?.rights.admin) {
    wizard = await ctx.services.webSessions.wizardState();
  }
  reply.header('cache-control', 'no-store');

  return {
    setup: { completed: setup.completed, codeActive: setup.codeActive },
    wizard,
    authenticated: Boolean(auth && auth.role !== 'node'),
    user,
    session,
    instance: { name: instance.name, rpName: dashboard.rpName },
  };
};

/**
 * Checks a setup code before the browser starts a registration. A right code
 * also tells who the owners are, so the first passkey can be one of theirs,
 * and which chat platforms have a channel, for the owner's chat identity.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns
 * {Promise<{ ok: true, expiresAt: number | null, owners: { id: string, name: string }[], platforms: string[] }>}
 * When the code expires, the owners and the platforms
 */
const checkSetup = async (ctx, request) => {
  const body = validate(codeBody, request.body, 'body');

  await ctx.checkSetupCode(request, body.code);

  const state = await ctx.services.webSessions.setupState();
  const owners = await ctx.services.people.withRoles(['owner']);
  const messaging = await ctx.services.settings.get('messaging');

  return {
    ok: true,
    expiresAt: state.codeExpiresAt,
    owners: owners.map(person => ({ id: person.id, name: person.name })),
    platforms: [
      ...new Set(messaging.channels.map(channel => channel.platform)),
    ],
  };
};

/**
 * Checks an invite code before the browser starts a registration. An invite
 * without a person, stored by a cluster member on an older version, fails
 * here as registration would refuse it, until the next start gives it the
 * owner.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns
 * {Promise<{ label: string, expiresAt: number, person: { name: string } }>}
 * The invite's suggested passkey name, its expiry, and whose passkey it adds
 */
const checkInvite = async (ctx, request) => {
  const body = validate(codeBody, request.body, 'body');
  const invite = await ctx.services.webSessions.checkInvite(body.code);

  if (!invite?.person) {
    throw notFound(
      'this invite link is invalid or has expired: ask for a new one'
    );
  }

  return {
    label: invite.label,
    expiresAt: invite.expiresAt,
    person: { name: invite.person.name },
  };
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
 * Checks a sign-in's assertion against the passkey it names.
 *
 * @param {FastifyRequest} request - The request, for its log
 * @param
 * {{ ceremony: Ceremony, stored: WebAuthnCredential, response: unknown }}
 * assertion - The
 * ceremony, the stored passkey and the browser's response
 * @returns {Promise<Awaited<ReturnType<typeof verifyAuthenticationResponse>> | null>}
 * The verification, null when it threw
 */
const verifyAssertion = async (request, { ceremony, stored, response }) => {
  try {
    const verification = await verifyAuthenticationResponse({
      response: /** @type {AuthenticationResponseJSON} */ (response),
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

    return verification;
  } catch (error) {
    request.log.info(
      { err: error, credentialId: stored.id },
      'passkey sign-in rejected'
    );

    return null;
  }
};

/**
 * Completes a sign-in: verifies the assertion and starts a session.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply, which gets the session cookie
 * @returns
 * {Promise<{ signedIn: true, expiresAt: number, passkey: { id: string, label: string }, person: { id: string | null, name: string | null } }>}
 * The session expiry, the passkey used and its person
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
    await recordFailedLogin(ctx, request, {
      reason: 'unknown passkey',
    });

    throw unauthenticated('this passkey is not registered here');
  }

  const verification = await verifyAssertion(request, {
    ceremony,
    stored,
    response: body.response,
  });

  if (!verification?.verified) {
    await recordFailedLogin(ctx, request, {
      reason: 'not verified',
      credentialId: stored.id,
    });

    throw unauthenticated('the passkey could not be verified');
  }

  await webSessions.touchCredential(
    stored.id,
    verification.authenticationInfo.newCounter
  );

  const expiresAt = await ctx.startSession(request, reply, stored.id);

  await ctx.services.audit.record({
    actor: `passkey:${stored.userLabel}`,
    actorPersonId: stored.personId,
    via: 'web',
    action: 'auth.login',
    target: stored.id,
    data: { ip: request.ip ?? null },
  });

  return {
    signedIn: true,
    expiresAt,
    passkey: { id: stored.id, label: stored.userLabel },
    person: { id: stored.personId, name: stored.personName },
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
    await audit(ctx.services, request, {
      action: 'auth.logout',
      target: request.auth.credentialId,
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

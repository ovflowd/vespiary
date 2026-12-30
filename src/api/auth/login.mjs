import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

import {
  forbidden,
  invalid,
  notFound,
  unauthenticated,
} from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { assertAllowedOrigin, sessionIdOf } from './guard.mjs';
import { recordFailedLogin } from './login-failures.mjs';
import {
  clearSessionCookies,
  resolveRelyingParty,
  setSessionCookie,
} from './relying-party.mjs';
import { rightsOf } from './rights.mjs';
import {
  CEREMONY_TIMEOUT_MS,
  codeBody,
  loginOptionsBody,
  loginVerifyBody,
  PUBLIC_LIMIT,
  SECRET_LIMIT,
} from './schemas.mjs';

/** @import { AuthenticationResponseJSON } from '@simplewebauthn/server' */
/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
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

  const { origins } = await ctx.dashboardSettings();

  setSessionCookie(reply, {
    request,
    sessionId,
    keys: ctx.services.webSessions.browserKeys(sessionId),
    ttlMs: current.expiresAt - ctx.clock.now(),
    origins,
  });

  return { expiresAt: current.expiresAt };
};

/**
 * A caller's rights with each project of their groups named by both its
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

  if (rights.groups.every(({ projects }) => projects === null)) {
    return rights;
  }

  const known = await ctx.services.projects.list();
  /**
   * Names the projects of one list.
   *
   * @param {string[] | null} projects - The projects, by id or name
   * @returns {string[] | null} Those that exist, by both
   */
  const named = projects =>
    projects &&
    known.flatMap(({ id, name }) =>
      projects.includes(id) || projects.includes(name) ? [id, name] : []
    );

  return {
    ...rights,
    projects: named(rights.projects),
    groups: rights.groups.map(group => ({
      ...group,
      projects: named(group.projects),
    })),
  };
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
  const user = await userOf(ctx, auth ?? null);

  let wizard;
  if (user?.rights.admin) {
    wizard = await ctx.services.webSessions.wizardState();
  }

  let session = null;

  // Last: a confirmation in another tab meanwhile gives the browser a new
  // cookie, and this answer would put the old one back.
  if (auth?.via === 'web') {
    session = await currentSession(ctx, request, reply);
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
 * The session a passkey confirmation is for.
 *
 * @param {FastifyRequest} request - The request
 * @returns {{ sessionId: string, sessionKey: string, personId: string }} Its
 * id, what stays the same of it and its person
 * @throws {VespiaryError} `E_UNAUTHENTICATED` without a session of a person
 */
const confirmingSession = request => {
  const { auth } = request;
  const sessionId = sessionIdOf(request);

  if (auth?.via !== 'web' || !auth.sessionKey || !sessionId) {
    throw unauthenticated('your session ended: sign in again');
  }

  if (!auth.personId) {
    throw forbidden('this passkey belongs to nobody on People');
  }

  return {
    sessionId,
    sessionKey: auth.sessionKey,
    personId: auth.personId,
  };
};

/**
 * Starts a sign-in ceremony, or one that confirms in the caller's session.
 * That one is bound to the session and offers its person's passkeys only.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ ceremonyId: string, options: unknown }>} The ceremony id
 * and the WebAuthn request options
 */
const loginOptions = async (ctx, request) => {
  const body = validate(loginOptionsBody, request.body, 'body');
  const session = body.confirm ? confirmingSession(request) : null;
  const dashboard = await ctx.dashboardSettings();
  const relyingParty = resolveRelyingParty(request, dashboard);
  let own;

  if (session) {
    own = await ctx.services.webSessions.listCredentials({
      personId: session.personId,
    });
  }

  const options = await generateAuthenticationOptions({
    rpID: relyingParty.rpId,
    userVerification: 'required',
    timeout: CEREMONY_TIMEOUT_MS,
    allowCredentials: own?.map(({ id, transports }) => ({ id, transports })),
  });

  const ceremonyId = await ctx.ceremonies.begin({
    kind: session ? 'confirm' : 'login',
    ...(session && { sessionKey: session.sessionKey }),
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
 * Renews the caller's session after a passkey of its own person confirmed in
 * it. Nobody else is signed in, and no other session is started.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply, which gets the new session cookie
 * @param {string} credentialId - The passkey that confirmed
 * @returns {Promise<number>} When the session expires
 */
const renewSession = async (ctx, request, reply, credentialId) => {
  const { sessionId, personId } = confirmingSession(request);
  const ttlMs = await ctx.sessionTtlMs();
  const renewed = await ctx.services.webSessions.confirm(sessionId, {
    personId,
    credentialId,
    ttlMs,
  });

  if (!renewed) {
    throw unauthenticated('your session ended: sign in again');
  }

  setSessionCookie(reply, {
    request,
    sessionId: renewed.sessionId,
    keys: ctx.services.webSessions.browserKeys(renewed.sessionId),
    ttlMs,
  });

  return renewed.expiresAt;
};

/**
 * Takes the ceremony a browser completes. A confirmation counts only in the
 * session it was started in.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {{ ceremonyId: string, confirm: boolean }} body - The ceremony, and
 * whether it confirms
 * @returns {Promise<Ceremony>} The ceremony
 */
const takeCeremony = async (ctx, request, { ceremonyId, confirm }) => {
  const session = confirm ? confirmingSession(request) : null;
  const ceremony = await ctx.ceremonies.take(
    ceremonyId,
    session ? 'confirm' : 'login'
  );

  if (!ceremony) {
    throw invalid(
      `this ${session ? 'confirmation' : 'sign-in'} expired or was already used: try again`
    );
  }

  if (session && ceremony.sessionKey !== session.sessionKey) {
    throw forbidden('this confirmation was started in another session');
  }

  return ceremony;
};

/**
 * Completes a sign-in: verifies the assertion and starts a session, or, with
 * `confirm`, renews the one the caller has.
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
  const body = validate(loginVerifyBody, request.body, 'body');
  const dashboard = await ctx.dashboardSettings();

  resolveRelyingParty(request, dashboard);

  const ceremony = await takeCeremony(ctx, request, body);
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

  if (body.confirm && stored.personId !== request.auth?.personId) {
    await recordFailedLogin(ctx, request, {
      reason: "confirmed with another person's passkey",
      credentialId: stored.id,
    });

    throw forbidden(
      'this passkey belongs to somebody else: confirm with one of yours'
    );
  }

  await webSessions.touchCredential(
    stored.id,
    verification.authenticationInfo.newCounter
  );

  const expiresAt = await (body.confirm
    ? renewSession(ctx, request, reply, stored.id)
    : ctx.startSession(request, reply, stored.id));

  await ctx.services.audit.record({
    actor: `passkey:${stored.userLabel}`,
    actorPersonId: stored.personId,
    via: 'web',
    action: body.confirm ? 'auth.confirm' : 'auth.login',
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
  const { origins } = await ctx.dashboardSettings();

  if (request.auth?.via === 'web' && sessionId) {
    await ctx.services.webSessions.revoke(sessionId);
    await audit(ctx.services, request, {
      action: 'auth.logout',
      target: request.auth.credentialId,
      data: {},
    });
  }

  // Without the page's key, another port of this host name may be asking: its
  // browser names it in `Origin`, and it may not take the cookie away.
  if (request.headers.origin) {
    assertAllowedOrigin(request, origins);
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
  // Logout sends nothing.
  { method: 'POST', url: '/auth/logout', bodyLimit: 1024, handler: logout },
];

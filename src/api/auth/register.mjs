import { randomBytes } from 'node:crypto';

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

import { conflict, invalid, unauthenticated } from '#core/errors.mjs';

import { validate } from '../helpers.mjs';
import { toPasskey } from './passkeys.mjs';
import { resolveRelyingParty } from './relying-party.mjs';
import {
  CEREMONY_TIMEOUT_MS,
  ceremonyBody,
  EMPTY_AAGUID,
  PUBLIC_LIMIT,
  registerOptionsBody,
} from './schemas.mjs';

/** @import { RegistrationResponseJSON } from '@simplewebauthn/server' */
/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { output } from 'zod' */
/** @import { RouteSpec } from '../types.d.ts' */
/** @import { AuthContext, Ceremony, CeremonyPurpose } from './types.d.ts' */

/** @typedef {output<typeof registerOptionsBody>} RegisterOptionsBody */
/** @typedef {output<typeof ceremonyBody>} CeremonyBody */

/**
 * Works out why a passkey is being registered: the first-run setup, an
 * invite, or a signed-in admin adding one more.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The options request
 * @param {RegisterOptionsBody} body - The validated body
 * @returns
 * {Promise<{ purpose: CeremonyPurpose, secret: string | null, label: string }>}
 * The purpose, the code to re-check on completion, and the passkey label
 */
const registrationPurpose = async (ctx, request, body) => {
  const { webSessions } = ctx.services;
  const setup = await webSessions.setupState();

  if (body.setupCode !== undefined) {
    if (setup.completed) {
      throw conflict(
        'setup is already complete: sign in, or use an invite link'
      );
    }

    await ctx.checkSetupCode(request, body.setupCode);

    return {
      purpose: 'setup',
      secret: body.setupCode,
      label: body.label ?? 'passkey',
    };
  }

  if (body.invite !== undefined) {
    const invite = await webSessions.checkInvite(body.invite);

    if (!invite) {
      throw unauthenticated(
        'this invite link is invalid or has expired: ask for a new one'
      );
    }

    return {
      purpose: 'invite',
      secret: body.invite,
      label: body.label ?? invite.label ?? 'passkey',
    };
  }

  if (request.auth?.role === 'admin') {
    return { purpose: 'session', secret: null, label: body.label ?? 'passkey' };
  }

  throw unauthenticated(
    setup.completed
      ? 'sign in first, or use an invite link'
      : 'enter the setup code to register the first passkey'
  );
};

/**
 * Starts a passkey registration ceremony.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ ceremonyId: string, options: unknown }>} The ceremony id
 * and the WebAuthn creation options
 */
const registerOptions = async (ctx, request) => {
  const body = validate(registerOptionsBody, request.body, 'body');
  const dashboard = await ctx.dashboardSettings();
  const relyingParty = resolveRelyingParty(request, dashboard);
  const { purpose, secret, label } = await registrationPurpose(
    ctx,
    request,
    body
  );
  const instance = await ctx.services.settings.get('instance');
  const existing = await ctx.services.webSessions.listCredentials();

  const options = await generateRegistrationOptions({
    rpName: dashboard.rpName,
    rpID: relyingParty.rpId,
    userName: `${label} @ ${instance.name}`,
    userDisplayName: label,
    userID: new Uint8Array(randomBytes(16)),
    attestationType: 'none',
    timeout: CEREMONY_TIMEOUT_MS,
    excludeCredentials: existing.map(credential => ({
      id: credential.id,
      transports: credential.transports,
    })),
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
  });

  const ceremonyId = await ctx.ceremonies.begin({
    kind: 'register',
    challenge: options.challenge,
    rpId: relyingParty.rpId,
    origins: relyingParty.origins,
    purpose,
    secret,
    label,
  });

  return { ceremonyId, options };
};

/**
 * Verifies the browser's attestation against the ceremony.
 *
 * @param {FastifyRequest} request - The verify request, for logging
 * @param {{ body: CeremonyBody, ceremony: Ceremony }} attempt - The browser's
 * response and the ceremony it answers
 * @returns
 * {Promise<NonNullable<Awaited<ReturnType<typeof verifyRegistrationResponse>>['registrationInfo']>>}
 * The verified credential
 */
const verifyAttestation = async (request, { body, ceremony }) => {
  let verification;

  try {
    verification = await verifyRegistrationResponse({
      response: /** @type {RegistrationResponseJSON} */ (
        /** @type {unknown} */ (body.response)
      ),
      expectedChallenge: ceremony.challenge,
      expectedOrigin: ceremony.origins,
      expectedRPID: ceremony.rpId,
      requireUserVerification: true,
    });
  } catch (error) {
    request.log.info({ err: error }, 'passkey registration rejected');

    throw invalid(
      `the passkey could not be verified: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  }

  if (!verification.verified) {
    throw invalid('the passkey could not be verified');
  }

  return verification.registrationInfo;
};

/**
 * Re-checks, at completion, what allowed the ceremony to start: the setup
 * code is still valid, the invite is consumed now, or the admin session is
 * still there.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The verify request
 * @param {Ceremony} ceremony - The completed ceremony
 * @returns {Promise<void>}
 */
const recheckPurpose = async (ctx, request, ceremony) => {
  const { webSessions } = ctx.services;
  const secret = /** @type {string} */ (ceremony.secret);

  if (ceremony.purpose === 'setup') {
    const state = await webSessions.setupState();

    if (state.completed) {
      throw conflict('setup was completed meanwhile: sign in instead');
    }

    const stillValid = await webSessions.verifySetupCode(secret);

    if (!stillValid) {
      throw unauthenticated(
        'the setup code expired: get a new one with `vespiary setup-code`'
      );
    }

    return;
  }

  if (ceremony.purpose === 'invite') {
    const consumed = await webSessions.consumeInvite(secret);

    if (!consumed) {
      throw unauthenticated(
        'this invite link was used meanwhile or has expired'
      );
    }

    return;
  }

  if (request.auth?.role !== 'admin') {
    throw unauthenticated('your session ended: sign in again to add a passkey');
  }
};

/**
 * Records the new passkey in the audit log, and closes setup when it was the
 * first one.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The verify request
 * @param {{ id: string, label: string, purpose: Ceremony['purpose'] }} added
 * - The new passkey and why it was registered
 * @returns {Promise<void>}
 */
const recordPasskey = async (ctx, request, added) => {
  if (added.purpose === 'setup') {
    await ctx.services.webSessions.completeSetup();
    ctx.setupThrottle.reset();
    ctx.log.info(
      { passkey: added.label },
      'first passkey registered: setup is closed'
    );
  }

  const actor =
    request.auth?.role === 'admin'
      ? request.auth.actor
      : `passkey:${added.label}`;

  await ctx.services.audit.record({
    actor,
    via: request.auth?.via ?? 'web',
    action: 'auth.passkey.add',
    target: added.id,
    data: { label: added.label, purpose: added.purpose },
  });
};

/**
 * Completes a registration: verifies the attestation, re-checks what allowed
 * it, stores the passkey and signs the browser in.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply, which gets the session cookie
 * @returns
 * {Promise<{ passkey: ReturnType<typeof toPasskey>, signedIn: boolean, expiresAt: number | null }>}
 * The new passkey and the session state
 */
const registerVerify = async (ctx, request, reply) => {
  const { webSessions } = ctx.services;
  const body = validate(ceremonyBody, request.body, 'body');
  const dashboard = await ctx.dashboardSettings();

  resolveRelyingParty(request, dashboard);

  const ceremony = await ctx.ceremonies.take(body.ceremonyId, 'register');

  if (!ceremony) {
    throw invalid('this registration expired or was already used: start again');
  }

  const { credential, aaguid } = await verifyAttestation(request, {
    body,
    ceremony,
  });
  const known = await webSessions.getCredential(credential.id);

  if (known) {
    throw conflict('this passkey is already registered');
  }

  await recheckPurpose(ctx, request, ceremony);

  const label = ceremony.label ?? 'passkey';
  const { transports } = body.response.response;
  const added = await webSessions.addCredential({
    id: credential.id,
    userLabel: label,
    publicKey: credential.publicKey,
    counter: credential.counter,
    transports: Array.isArray(transports)
      ? transports.filter(item => typeof item === 'string')
      : (credential.transports ?? []),
    aaguid: aaguid === EMPTY_AAGUID ? null : aaguid,
  });

  await recordPasskey(ctx, request, {
    id: added.id,
    label,
    purpose: ceremony.purpose,
  });

  const signIn = ceremony.purpose !== 'session' || request.auth?.via !== 'web';
  let expiresAt = null;

  if (signIn) {
    expiresAt = await ctx.startSession(request, reply, added.id);
  }

  reply.status(201);

  return { passkey: toPasskey(added, added.id), signedIn: signIn, expiresAt };
};

/** @type {RouteSpec<AuthContext>[]} */
export const REGISTER_ROUTES = [
  {
    method: 'POST',
    url: '/auth/register/options',
    config: PUBLIC_LIMIT,
    handler: registerOptions,
  },
  {
    method: 'POST',
    url: '/auth/register/verify',
    config: PUBLIC_LIMIT,
    handler: registerVerify,
  },
];

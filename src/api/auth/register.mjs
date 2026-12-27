import { randomBytes } from 'node:crypto';

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

import {
  conflict,
  hasErrorCode,
  invalid,
  notFound,
  unauthenticated,
  VespiaryError,
} from '#core/errors.mjs';
import { removeCliLogins } from '#git/cli-login.mjs';
import { SERVER } from '#services/git-personal.mjs';
import { assertMayGrant } from '#services/members.mjs';

import { validate } from '../validation.mjs';
import { giverOf, recordPasskey, toPasskey } from './passkeys.mjs';
import { resolveRelyingParty } from './relying-party.mjs';
import {
  CEREMONY_TIMEOUT_MS,
  ceremonyBody,
  EMPTY_AAGUID,
  PUBLIC_LIMIT,
  registerOptionsBody,
} from './schemas.mjs';
import { orNull } from './scope/stream-access.mjs';

/** @import { RegistrationResponseJSON } from '@simplewebauthn/server' */
/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { output } from 'zod' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { GitGone } from '#services/git-personal.mjs' */
/** @import { RouteSpec } from '../types.d.ts' */
/**
 * @import {
 *   Identities,
 *   Person,
 *   PersonTarget,
 *   Platform,
 *   WebAuthnCredential,
 * } from '#services/types.d.ts'
 */
/** @import { AuthContext, Ceremony, CeremonyPurpose } from './types.d.ts' */

/** @typedef {output<typeof registerOptionsBody>} RegisterOptionsBody */
/** @typedef {output<typeof ceremonyBody>} CeremonyBody */

/**
 * Checks the owner the first passkey is for, before the browser makes it: an
 * existing owner, or a name nobody has yet.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {RegisterOptionsBody['person']} person - Who the owner is
 * @returns {Promise<PersonTarget>} The owner
 */
const setupOwner = async (ctx, person) => {
  if (person === undefined) {
    throw invalid(
      "say who you are: the first passkey is the owner's (person: a name)"
    );
  }

  const existing = await findPerson(
    ctx,
    typeof person === 'string' ? person : person.name
  );

  if (typeof person === 'string') {
    if (!existing) {
      throw notFound(`person ${person} not found`);
    }

    if (!existing.roles.includes('owner')) {
      throw invalid(
        `${existing.name} is not an owner: give the owner's name, or a new name`
      );
    }

    return existing.id;
  }

  if (existing) {
    throw conflict(`${person.name} already names ${existing.name}: pick them`);
  }

  await assertIdentitiesFree(ctx, person.identities);

  return person;
};

/**
 * Rejects chat ids someone else has, before the browser makes a passkey the
 * server would then refuse to store.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {Identities | undefined} identities - The new owner's chat ids
 * @returns {Promise<void>}
 */
const assertIdentitiesFree = async (ctx, identities = {}) => {
  for (const [platform, ids] of Object.entries(identities)) {
    for (const id of ids ?? []) {
      const owner = await ctx.services.people.findByIdentity(
        /** @type {Platform} */ (platform),
        id
      );

      if (owner) {
        throw conflict(
          `${platform} identity ${id} already belongs to ${owner.name}`
        );
      }
    }
  }
};

/**
 * A person by id, name or alias, or null when there is none.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {string} idOrName - The person's id, name or alias
 * @returns {Promise<Person | null>} The person
 */
const findPerson = async (ctx, idOrName) => {
  try {
    const person = await ctx.services.people.get(idOrName);

    return person;
  } catch (error) {
    if (error instanceof VespiaryError && error.code === 'E_NOT_FOUND') {
      return null;
    }

    throw error;
  }
};

/**
 * Whose passkey a signed-in admin adds: the person they name, or their own.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The options request
 * @param {RegisterOptionsBody['person']} person - The person named, if any
 * @returns {Promise<string>} The person's id
 */
const sessionPerson = async (ctx, request, person) => {
  if (person !== undefined && typeof person !== 'string') {
    throw invalid('add the person first, then their passkey');
  }

  const wanted = person ?? request.auth?.personId;

  if (!wanted) {
    throw invalid('say whose passkey this is (person)');
  }

  const found = await ctx.services.people.get(wanted);

  return found.id;
};

/**
 * Works out why a passkey is being registered, and whose it is: the owner's
 * at first-run setup, the invited person's, or, from a signed-in admin, their
 * own or the person they name.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The options request
 * @param {RegisterOptionsBody} body - The validated body
 * @returns
 * {Promise<{ purpose: CeremonyPurpose, secret: string | null, label: string, person: PersonTarget }>}
 * The purpose, the code to re-check on completion, the passkey label and its
 * person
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

    const owner = await setupOwner(ctx, body.person);

    return {
      purpose: 'setup',
      secret: body.setupCode,
      label: body.label ?? 'passkey',
      person: owner,
    };
  }

  if (body.invite !== undefined) {
    const invite = await webSessions.checkInvite(body.invite);

    if (!invite?.person) {
      throw unauthenticated(
        'this invite link is invalid or has expired: ask for a new one'
      );
    }

    if (body.person !== undefined) {
      throw invalid('an invite adds a passkey for its own person');
    }

    return {
      purpose: 'invite',
      secret: body.invite,
      label: body.label ?? (invite.label || 'passkey'),
      person: invite.person.id,
    };
  }

  if (request.auth?.role === 'admin') {
    const person = await sessionPerson(ctx, request, body.person);

    return {
      purpose: 'session',
      secret: null,
      label: body.label ?? 'passkey',
      person,
    };
  }

  throw unauthenticated(
    setup.completed
      ? 'sign in first, or use an invite link'
      : 'enter the setup code to register the first passkey'
  );
};

/**
 * A signed-in owner adding a passkey. A setup code or an invite allows the
 * other ways itself, and nobody has a session there to confirm in.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
const addsPasskey = async (ctx, request) => {
  const body = validate(registerOptionsBody, request.body, 'body');

  if (
    body.setupCode !== undefined ||
    body.invite !== undefined ||
    request.auth?.role !== 'admin'
  ) {
    return null;
  }

  const id = await sessionPerson(ctx, request, body.person);
  const person = await ctx.services.people.get(id);

  return { line: 'waysIn', sentence: `Add a passkey for ${person.name}` };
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
  const { purpose, secret, label, person } = await registrationPurpose(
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
    person,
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
 * Whoever made a link holds it. So one made by somebody who is no owner works
 * only while they could still take everything from its person: an owner who
 * has given that person more since would otherwise give the maker it too.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {{ by: string | null, personId: string | null }} invite - Who made
 * the link, and whom it is for
 * @returns {Promise<boolean>} Whether it still works
 */
const withinMaker = async ({ services }, { by, personId }) => {
  if (!by || by === SERVER || !personId) {
    return true;
  }

  const maker = await orNull(services.people.get(by, { idOnly: true }));

  if (!maker || maker.roles.includes('owner')) {
    return Boolean(maker);
  }

  const person = await services.people.get(personId, { idOnly: true });
  const projects = await services.projects.list();

  try {
    assertMayGrant(maker, { before: person, after: null }, projects);

    return true;
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      return false;
    }

    throw error;
  }
};

/**
 * Re-checks, at completion, what allowed the ceremony to start: the setup
 * code is still valid, the invite is consumed now, or the admin session is
 * still there.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The verify request
 * @param {Ceremony} ceremony - The completed ceremony
 * @returns {Promise<string | null>} Who gives the passkey: a person, or the
 * command on the server; null when nobody knows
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

    return null;
  }

  if (ceremony.purpose === 'invite') {
    const consumed = await webSessions.consumeInvite(secret);
    const good = await (consumed
      ? withinMaker(ctx, consumed)
      : Promise.resolve(false));

    if (!consumed || !good) {
      throw unauthenticated(
        'this invite link was used meanwhile or has expired'
      );
    }

    return consumed.by;
  }

  if (request.auth?.role !== 'admin') {
    throw unauthenticated('your session ended: sign in again to add a passkey');
  }

  return giverOf(request.auth);
};

/**
 * Stores the passkey for its person; the first one also adds the owner when
 * they are new, and closes setup.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {Ceremony} ceremony - The completed ceremony
 * @param {Omit<Parameters<AuthContext['services']['webSessions']['addPasskeyFor']>[0], 'person'>} passkey
 * - The verified passkey, and who gives it
 * @returns
 * {Promise<{ credential: WebAuthnCredential, person: Person, created: boolean, git?: GitGone }>}
 * The stored passkey, its person, whether they were added, and what went of
 * their Git accounts
 */
const storePasskey = async (ctx, ceremony, { credential, by }) => {
  const { webSessions } = ctx.services;
  const person = /** @type {PersonTarget} */ (ceremony.person);

  if (ceremony.purpose === 'setup') {
    const first = await webSessions.addFirstPasskey({ credential, person });

    ctx.setupThrottle.reset();
    ctx.log.info(
      { passkey: credential.userLabel, owner: first.person.name },
      'first passkey registered: setup is closed'
    );

    return first;
  }

  const added = await webSessions.addPasskeyFor({
    credential,
    person: /** @type {string} */ (person),
    by,
  });
  await removeCliLogins(ctx.paths.home, added.git.logins);

  return { ...added, created: false };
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

  const by = await recheckPurpose(ctx, request, ceremony);

  const { transports } = body.response.response;
  const stored = await storePasskey(ctx, ceremony, {
    by,
    credential: {
      id: credential.id,
      userLabel: ceremony.label ?? 'passkey',
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: Array.isArray(transports)
        ? transports.filter(item => typeof item === 'string')
        : (credential.transports ?? []),
      aaguid: aaguid === EMPTY_AAGUID ? null : aaguid,
    },
  });
  const added = stored.credential;

  await recordPasskey(ctx, request, { ...stored, purpose: ceremony.purpose });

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
    sensitive: { lines: ['waysIn'], action: addsPasskey },
    handler: registerOptions,
  },
  {
    method: 'POST',
    url: '/auth/register/verify',
    config: PUBLIC_LIMIT,
    handler: registerVerify,
  },
];

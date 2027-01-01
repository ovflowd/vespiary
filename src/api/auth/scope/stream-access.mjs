import { isDeepStrictEqual } from 'node:util';

import { hasErrorCode } from '#core/errors.mjs';

import {
  EVENT_SCOPE_EARLY_MS,
  EVENT_SCOPE_RECHECK_MS,
} from '../../constants.mjs';
import {
  authOfSession,
  authOfToken,
  rightsOf,
  taggedAuth,
} from '../rights.mjs';
import { readScope } from './visibility.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Auth } from '../../types.d.ts' */

/**
 * What a read resolves to, or null when what it reads is gone.
 *
 * @template T
 * @param {Promise<T>} pending - The read
 * @returns {Promise<T | null>} Its value, or null for `E_NOT_FOUND`
 */
export const orNull = async pending => {
  try {
    return await pending;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * Whether two scopes name the same projects; null is every project.
 *
 * @param {readonly string[] | null} one - Project ids
 * @param {readonly string[] | null} other - Project ids
 * @returns {boolean} True when they do
 */
const sameScope = (one, other) =>
  one === null || other === null
    ? one === other
    : one.length === other.length && one.every(id => other.includes(id));

/**
 * The caller as they would be let in now, or null once their session or token
 * ended.
 *
 * @param {Services} services - Sessions and tokens
 * @param {Auth} auth - The caller as it was let in
 * @returns {Promise<Auth | null>} The caller now
 */
const callerNow = async (services, auth) => {
  if (auth.via === 'web') {
    const session = await services.webSessions.lookup(auth.sessionHash ?? '');

    return session && authOfSession(session);
  }

  const token = await services.tokens.lookup(auth.tokenId ?? '');

  if (!token) {
    return null;
  }

  const now = authOfToken(token);

  return auth.tag ? taggedAuth(now, auth.tag) : now;
};

/**
 * Whether a caller's access is still what it was: its session or token not
 * ended, and its person with the same role, rights and projects. The unix
 * socket always is.
 *
 * @param {Services} services - Sessions, tokens, people and projects
 * @param {Auth} auth - The caller as it was let in
 * @param {readonly string[] | null} scope - The projects it was given
 * @returns {Promise<boolean>} True while it is
 */
export const accessUnchanged = async (services, auth, scope) => {
  if (auth.via === 'socket') {
    return true;
  }

  const now = await callerNow(services, auth);

  if (
    !now ||
    now.role !== auth.role ||
    (now.personId ?? null) !== (auth.personId ?? null) ||
    !isDeepStrictEqual(now.boxes, auth.boxes)
  ) {
    return false;
  }

  // An owner may do everything, whatever else changes.
  if (
    now.role !== 'admin' &&
    !isDeepStrictEqual(rightsOf(now), rightsOf(auth))
  ) {
    return false;
  }

  const projects = await readScope(services, now);

  return sameScope(projects, scope);
};

/**
 * Whether who started something as an owner is one still, for what ends long
 * after its answer, such as a sign-in at a host. Signing out does not end it,
 * losing the role or the token does. What it lets through runs in the same
 * transaction: `alone` holds the lock that every change of a role takes.
 *
 * @param {Services} services - Tokens and people
 * @param {Auth} auth - The caller as it was let in
 * @param {() => Promise<unknown>} [work] - What to do while they are
 * @returns {Promise<boolean>} True while they are
 */
export const whileOwner = (services, auth, work) =>
  services.people.alone(async () => {
    let owner = auth.via === 'socket';

    if (auth.via === 'web') {
      const person = await orNull(
        services.people.get(auth.personId ?? '', { idOnly: true })
      );
      owner = person?.roles.includes('owner') ?? false;
    } else if (!owner) {
      const now = await callerNow(services, auth);
      owner = now?.role === 'admin';
    }

    if (owner) {
      await work?.();
    }

    return owner;
  });

/**
 * A check of whether a streaming caller may still read what it was let in
 * to: its session or token and its person's roles and permissions are read
 * again about every `EVENT_SCOPE_RECHECK_MS`, and it fails for good once
 * the session ends, the token is revoked, the person is removed, or what
 * they may do changes, by a group of theirs too. A stream calls it on a
 * timer, and before sending.
 *
 * @param {Services} services - Sessions, tokens, people and projects
 * @param {Auth} auth - The caller
 * @returns {Promise<() => Promise<boolean>>} The check
 */
export const accessHolds = async (services, auth) => {
  const scope = await readScope(services, auth);
  let checkedAt = Date.now();
  let holding = true;

  return async () => {
    const age = Date.now() - checkedAt;

    if (!holding || age < EVENT_SCOPE_RECHECK_MS - EVENT_SCOPE_EARLY_MS) {
      return holding;
    }

    checkedAt = Date.now();
    holding = await accessUnchanged(services, auth, scope);

    return holding;
  };
};

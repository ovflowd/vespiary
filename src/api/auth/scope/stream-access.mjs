import { isDeepStrictEqual } from 'node:util';

import { hasErrorCode } from '#core/errors.mjs';

import {
  EVENT_SCOPE_EARLY_MS,
  EVENT_SCOPE_RECHECK_MS,
} from '../../constants.mjs';
import { authOfSession, authOfToken, rightsOf } from '../rights.mjs';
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

  return token && authOfToken(token);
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
    (now.personId ?? null) !== (auth.personId ?? null)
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

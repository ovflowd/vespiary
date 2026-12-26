import { hasErrorCode } from '#core/errors.mjs';

import { EVENT_SCOPE_RECHECK_MS } from '../../constants.mjs';
import { authOfSession } from '../rights.mjs';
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
 * Whether a caller's access is still what it was: a dashboard session still
 * signed in, of the same person, with the same role and the same projects;
 * a token not revoked or expired. The unix socket always is.
 *
 * @param {Services} services - Sessions, tokens, people and projects
 * @param {Auth} auth - The caller as it was let in
 * @param {readonly string[] | null} scope - The projects it was given
 * @returns {Promise<boolean>} True while it is
 */
const accessUnchanged = async (services, auth, scope) => {
  if (auth.via === 'web') {
    const session = await services.webSessions.lookup(auth.sessionHash ?? '');

    if (!session || session.personId !== (auth.personId ?? null)) {
      return false;
    }

    const now = authOfSession(session);

    if (now.role !== auth.role) {
      return false;
    }

    const projects = await readScope(services, now);

    return sameScope(projects, scope);
  }

  if (auth.via === 'token') {
    const token = await orNull(services.tokens.get(auth.tokenId ?? ''));

    return (
      token !== null &&
      !token.revoked &&
      (token.expiresAt === null || token.expiresAt > Date.now())
    );
  }

  return true;
};

/**
 * A check of whether a streaming caller may still read what it was let in
 * to: its session or token and its person's roles and permissions are read
 * again at most every `EVENT_SCOPE_RECHECK_MS`, and it fails for good once
 * the session ends, the token is revoked, the person is removed, or their
 * role or projects change. A stream calls it on a timer, and before sending.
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
    if (!holding || Date.now() - checkedAt < EVENT_SCOPE_RECHECK_MS) {
      return holding;
    }

    checkedAt = Date.now();
    holding = await accessUnchanged(services, auth, scope);

    return holding;
  };
};

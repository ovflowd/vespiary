import { rateLimitWait } from '#runners/github/client.mjs';

import { KEY_CACHE_MS } from './constants.mjs';
import { requireApi } from './hosts.mjs';
import { expectOk, hostError, hostRequest } from './http.mjs';

/**
 * @import {
 *   GitAccount,
 *   HostDeps,
 *   KeyCache,
 *   KeyListing,
 * } from './types.d.ts'
 */
/** @import { HostResponse } from './http.mjs' */

/**
 * @typedef {object} KeyOwner
 * @property {Pick<GitAccount, 'host' | 'hostType' | 'apiUrl'>} host - Where
 * the keys are listed
 * @property {string} login - The user
 * @property {string | null} userId - Their numeric id, which GitLab lists GPG
 * keys by
 * @property {'ssh' | 'gpg'} kind - Which keys
 */

/**
 * Why a host gave no answer to read: no such user, a rate limit until a
 * time, or nothing shown without a token (`detail` is the host's words).
 *
 * @typedef {{ state: 'no-user' } | { state: 'limited', until: number } | { state: 'refused', detail: string }} NoAnswer
 */

/**
 * What a lookup found: the key or not, or why the host did not say.
 *
 * @typedef {{ state: 'found' } | { state: 'missing' } | NoAnswer} KeyLookup
 */

/**
 * An empty cache, one per daemon.
 *
 * @returns {KeyCache} The cache
 */
export const createKeyCache = () => ({
  listings: new Map(),
  logins: new Map(),
  limitedUntil: new Map(),
});

/**
 * The URL that lists a user's keys of one kind. GitHub lists signing SSH keys
 * apart from authentication ones; Gitea has one list for both.
 *
 * @param {KeyOwner} owner - The user, host and kind
 * @returns {string} The URL
 */
const listingUrl = ({ host, login, userId, kind }) => {
  const base = requireApi(host);
  if (host.hostType === 'gitlab') {
    const id = encodeURIComponent(userId ?? login);

    return `${base}/users/${id}/${kind === 'ssh' ? 'keys' : 'gpg_keys'}`;
  }

  const name = encodeURIComponent(login);
  if (kind === 'gpg') {
    return `${base}/users/${name}/gpg_keys`;
  }

  return `${base}/users/${name}/${host.hostType === 'github' ? 'ssh_signing_keys' : 'keys'}`;
};

/**
 * The keys in a listing: SSH key lines (GitLab's usable for signing only),
 * OpenPGP key ids with their subkeys (GitHub, Gitea) or armored keys (GitLab).
 *
 * @param {KeyOwner} owner - The host and kind
 * @param {any[]} body - The listing
 * @returns {KeyListing} The keys
 */
const parseListing = ({ host, kind }, body) => {
  const gitlab = host.hostType === 'gitlab';
  /** @type {KeyListing} */
  const keys = { ssh: [], gpgKeyIds: [], gpgArmored: [] };
  if (kind === 'ssh') {
    keys.ssh = body
      .filter(key => !gitlab || key.usage_type !== 'auth')
      .map(key => String(key.key));
  } else if (gitlab) {
    keys.gpgArmored = body.map(key => String(key.key));
  } else {
    keys.gpgKeyIds = body
      .flatMap(key => [
        key.key_id,
        ...(key.subkeys ?? []).map((/** @type {any} */ sub) => sub.key_id),
      ])
      .map(id => String(id ?? '').toUpperCase())
      .filter(Boolean);
  }

  return keys;
};

/**
 * What an answer says of the host's rate limit: whether it refused this
 * request, and until when it refuses more. An answer that spent the last
 * request is read as the refusal the next one would get, with its wait.
 *
 * @param {HostResponse} response - The answer
 * @param {number} now - The time
 * @returns {{ refused: boolean, until: number | null }} The limit
 */
const rateLimitOf = (response, now) => {
  const wait = rateLimitWait(response, now);
  if (wait !== null) {
    return { refused: true, until: now + wait };
  }

  const spent =
    response.headers.get('x-ratelimit-remaining') === '0'
      ? rateLimitWait({ ...response, status: 429 }, now)
      : null;

  return { refused: false, until: spent === null ? null : now + spent };
};

/**
 * Reads a public page of a host's API without a token, unless the host's
 * rate limit ran out, and notes until when an answer says it refuses more.
 * 404 is no such user; 401 and 403 a host that shows nothing without a
 * token; any other failure throws.
 *
 * @param {HostDeps} deps - fetch, the clock and the cache
 * @param {{ base: string, url: string, what: string }} request - The API
 * base the limit counts for, the URL, and what is asked, for errors
 * @returns {Promise<HostResponse | NoAnswer>} The answer, or why there is
 * none
 */
const readPublic = async (deps, { base, url, what }) => {
  const now = deps.now();
  const limitedUntil = deps.keyCache?.limitedUntil.get(base) ?? 0;
  if (limitedUntil > now) {
    return { state: 'limited', until: limitedUntil };
  }

  const response = await hostRequest(deps.fetch, url);
  const limit = rateLimitOf(response, now);
  if (limit.until !== null) {
    deps.keyCache?.limitedUntil.set(base, limit.until);
  }

  if (limit.refused) {
    return { state: 'limited', until: limit.until ?? now };
  }

  if (response.status === 404) {
    return { state: 'no-user' };
  }

  if (response.status === 401 || response.status === 403) {
    return { state: 'refused', detail: hostError(response) };
  }

  return expectOk(response, what);
};

/**
 * Looks for a key in what a host lists publicly for a user, without a token.
 * A listing that has the key is reused for a while; one without it is read
 * again. Once the host's rate limit runs out, no request goes to it until
 * the limit resets.
 *
 * @param {HostDeps} deps - fetch, the clock and the cache
 * @param {KeyOwner} owner - The user, host and kind
 * @param {(keys: KeyListing) => Promise<boolean>} holds - Whether a listing
 * has the key
 * @returns {Promise<KeyLookup>} Found, missing, or why the host did not say
 */
export const findSigningKey = async (deps, owner, holds) => {
  const url = listingUrl(owner);
  const now = deps.now();
  const cached = deps.keyCache?.listings.get(url);
  if (cached && now - cached.at < KEY_CACHE_MS) {
    const found = await holds(cached.keys);
    if (found) {
      return { state: 'found' };
    }
  }

  const answer = await readPublic(deps, {
    base: requireApi(owner.host),
    url,
    what: `list ${owner.login}'s ${owner.kind} keys`,
  });
  if ('state' in answer) {
    return answer;
  }

  const keys = parseListing(
    owner,
    Array.isArray(answer.body) ? answer.body : []
  );
  deps.keyCache?.listings.set(url, { at: now, keys });
  const found = await holds(keys);

  return { state: found ? 'found' : 'missing' };
};

/**
 * The login a GitHub user id has now (`GET /user/{id}`, without a token). A
 * noreply email's id is what GitHub attributes commits by, so this finds its
 * user even after a rename, when the login in the email is out of date.
 *
 * @param {HostDeps} deps - fetch, the clock and the cache
 * @param {Pick<GitAccount, 'host' | 'hostType' | 'apiUrl'>} host - The
 * GitHub host
 * @param {string} id - The user id
 * @returns {Promise<{ state: 'found', login: string } | NoAnswer>} The login,
 * or why the host did not say
 */
export const findGithubLogin = async (deps, host, id) => {
  const base = requireApi(host);
  const url = `${base}/user/${encodeURIComponent(id)}`;
  const now = deps.now();
  const cached = deps.keyCache?.logins.get(url);
  if (cached && now - cached.at < KEY_CACHE_MS) {
    return { state: 'found', login: cached.login };
  }

  const answer = await readPublic(deps, {
    base,
    url,
    what: `look up GitHub user ${id}`,
  });
  if ('state' in answer) {
    return answer;
  }

  const login = answer.body?.login;
  if (typeof login !== 'string' || login === '') {
    return { state: 'no-user' };
  }

  deps.keyCache?.logins.set(url, { at: now, login });

  return { state: 'found', login };
};

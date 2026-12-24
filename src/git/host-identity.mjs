import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { sameAddress } from '#services/git-addresses.mjs';
import { email as emailSchema } from '#services/git-records.mjs';

import { lacksWriteScope, requiredFor } from './checks.mjs';
import { EXPIRY_WARNING_MS } from './constants.mjs';
import { authHeader, requireApi, whoami } from './hosts.mjs';
import { canAskAgain, expectOk, hostRequest } from './http.mjs';

/** @import { Whoami } from './hosts.mjs' */
/**
 * @import {
 *   GitAccount,
 *   GitAccountRecord,
 *   GitCheck,
 *   HostDeps,
 * } from './types.d.ts'
 */

/** @typedef {Pick<GitAccount, 'host' | 'hostType' | 'apiUrl' | 'method' | 'emails'>} Target - With the addresses stored so far, if the account is there already */
/** @typedef {{ check: GitCheck, emails: string[], expiresAt?: number | null, userId?: string | null }} Identity */

/** What to do about a GitHub token that may not list its user's addresses. */
const NO_LIST =
  'This token may not list your addresses. It needs “Email addresses: read” (classic: user:email).';
const PRIVATE_ONLY = ' Until then only GitHub’s private address can be used.';

/**
 * Whether a host lets us ask who a credential belongs to. A plain Git host has
 * no API, and an SSH key opens none.
 *
 * @param {Pick<GitAccount, 'hostType' | 'method'>} account - The account
 * @returns {boolean} True when it does
 */
export const canAsk = ({ hostType, method }) =>
  hostType !== 'generic' && method !== 'ssh';

/**
 * The addresses a list of the host marks as verified.
 *
 * @param {any} body - The answer of `GET /user/emails`
 * @returns {string[]} The addresses
 */
const verified = body =>
  (Array.isArray(body) ? body : [])
    .filter(item => item?.verified === true)
    .map(item => item.email);

/**
 * GitHub's private address of a user. GitHub Enterprise Server has some of its
 * own.
 *
 * @param {Pick<Target, 'host'>} account - The host
 * @param {{ userId?: string | null, login?: string | null }} user - The user
 * @returns {string[]} The address, if there is one
 */
const privateAddress = ({ host }, { userId, login }) =>
  host === 'github.com' && userId
    ? [`${userId}+${login}@users.noreply.github.com`]
    : [];

/**
 * GitHub's list, and the private address it gives everybody. A token without
 * the permission for the list still has that one. Any other failure says
 * nothing about the token, so it is thrown and what is stored stays.
 *
 * @param {HostDeps} deps - fetch
 * @param {Target} account - The host
 * @param {{ token: string, user: Whoami }} credential - The token and its user
 * @returns {Promise<{ emails: string[], listed: boolean }>} The addresses, and
 * whether the token may list them all
 */
const githubEmails = async (deps, account, { token, user }) => {
  const path = '/user/emails';
  const list = await hostRequest(
    deps.fetch,
    `${requireApi(account)}${path}?per_page=100`,
    { auth: authHeader(account, token) }
  );
  const own = privateAddress(account, user);

  try {
    expectOk(list, `GET ${path}`);
  } catch (error) {
    if (![403, 404].includes(list.status) || canAskAgain(error)) {
      throw error;
    }

    return { emails: own, listed: false };
  }

  return { emails: [...verified(list.body), ...own], listed: true };
};

/**
 * The addresses a host confirmed as those of a token's user. GitLab names the
 * main one with the user, and says since when it is confirmed.
 *
 * @param {HostDeps} deps - fetch
 * @param {Target} account - The host
 * @param {{ token: string, user: Whoami }} credential - The token and its user
 * @returns {Promise<{ emails: string[], listed: boolean }>} The addresses, and
 * whether the token may list them all
 */
const confirmedEmails = async (deps, account, credential) => {
  let found;

  if (account.hostType === 'github') {
    found = await githubEmails(deps, account, credential);
  } else {
    const path = account.hostType === 'gitlab' ? '/user' : '/user/emails';
    const response = await hostRequest(
      deps.fetch,
      `${requireApi(account)}${path}`,
      { auth: authHeader(account, credential.token) }
    );
    expectOk(response, `GET ${path}`);
    const { body } = response;
    const main = body?.confirmed_at ? [body.email] : [];
    found = {
      emails: account.hostType === 'gitlab' ? main : verified(body),
      listed: true,
    };
  }

  return {
    ...found,
    emails: [...new Set(found.emails)].filter(
      item => emailSchema.safeParse(item).success
    ),
  };
};

/**
 * The stored check of an account a host answered for. Its detail is for the
 * person who connected it: what to do, or nothing.
 *
 * @param {Target} account - The host
 * @param {Whoami} user - Who it belongs to
 * @param {{ advice: string | null, now: number }} found - What to do about the
 * addresses, if anything, and the time
 * @returns {GitCheck} The check
 */
const checkOf = (account, { login, scopes, expiresAt }, { advice, now }) => {
  const blocked = lacksWriteScope(account.hostType, scopes);
  const missing = blocked ? requiredFor(account) : [];
  const problems = [
    ...(blocked
      ? [`This token cannot push. It lacks ${missing.join(', ')}.`]
      : []),
    ...(advice ? [advice] : []),
  ];
  const expiring = expiresAt !== null && expiresAt - now < EXPIRY_WARNING_MS;
  /** @type {GitCheck['status']} */
  let status = problems.length > 0 || expiring ? 'warn' : 'ok';

  if (blocked) {
    status = 'fail';
  }

  return { status, at: now, detail: problems.join(' '), login, scopes };
};

/**
 * The addresses of an account, and what to do if its token may not list them.
 * Those stored earlier then stay: the host has not taken them back.
 *
 * @param {Target} account - The account
 * @param {{ emails: string[], listed: boolean }} found - What the host said
 * @returns {{ emails: string[], advice: string | null }} Both
 */
const addressesOf = ({ host, emails: stored = [] }, { emails, listed }) => {
  if (listed) {
    return { emails, advice: null };
  }

  const kept = stored.filter(
    item => !emails.some(email => sameAddress(email, item))
  );
  const isPrivateOnly = host === 'github.com' && kept.length === 0;

  return {
    emails: [...kept, ...emails],
    advice: `${NO_LIST}${isPrivateOnly ? PRIVATE_ONLY : ''}`,
  };
};

/**
 * Asks a host who a token belongs to, what it may do and which addresses are
 * that user's. Nothing is stored, so a wrong token never replaces a good one.
 *
 * @param {HostDeps} deps - fetch and the clock
 * @param {Target} account - The host
 * @param {string} token - The token
 * @returns {Promise<Identity>} What to store with the account
 */
export const askHost = async (deps, account, token) => {
  const user = await whoami(deps, /** @type {GitAccount} */ (account), token);
  const found = await confirmedEmails(deps, account, { token, user });
  const { emails, advice } = addressesOf(account, found);

  return {
    emails,
    userId: user.userId,
    expiresAt: user.expiresAt,
    check: checkOf(account, user, { advice, now: deps.now() }),
  };
};

/**
 * Refuses a new credential of another user than the account's. The names that
 * go with the account were confirmed for that one. On GitHub the number in the
 * private address tells a user who changed their login.
 *
 * @param {Pick<GitAccountRecord, 'label' | 'host' | 'lastCheck' | 'emails'>} account
 * - The account as it is stored
 * @param {Identity} identity - Whose the new credential is
 * @returns {void}
 */
export const assertSameUser = (account, { check, userId }) => {
  const { label, lastCheck, emails = [] } = account;
  const known = lastCheck?.login;
  const [address] = privateAddress(account, { userId, login: check.login });
  const isRenamed =
    address !== undefined && emails.some(item => sameAddress(item, address));

  if (
    known &&
    known.toLowerCase() !== check.login?.toLowerCase() &&
    !isRenamed
  ) {
    throw conflict(
      `${label} is ${known}, but this signs in as ${check.login}: connect it as another account`
    );
  }
};

/**
 * What a test that failed leaves of an account: why, and still whose it is.
 *
 * @param {Pick<GitAccountRecord, 'lastCheck'>} account - The account
 * @param {unknown} error - What the host answered
 * @param {number} now - The time
 * @returns {GitCheck} The check
 */
export const failedCheck = ({ lastCheck }, error, now) => ({
  status: 'fail',
  at: now,
  detail: scrubText(/** @type {Error} */ (error).message, 300),
  login: lastCheck?.login ?? null,
});

import { getProvider } from '#providers/registry.mjs';
import { loginStamp } from '#src/orchestrator/login-stamp.mjs';

import { limitedNow } from './account-limits.mjs';
import * as terms from './account-terms.mjs';
import { ACCOUNT_COOLDOWN_MS, PRIMARY_ACCOUNTS } from './constants.mjs';
import { getValue } from './kv.mjs';
import {
  accountShares,
  rankByHeadroom,
  roomAgainAt,
} from './usage-windows.mjs';

/** @import {Account,AccountHold,AccountsDeps,PickOptions} from './types.d.ts' */

/** Weight 0 keeps an account for the runs pinned to it.
 * @param {Account} account - Candidate
 * @returns {boolean} Whether unpinned runs may be given this account.
 */
export const inRotation = account => account.weight > 0;

/** Whether one of the accounts came from this node's primary.
 * @param {AccountsDeps} deps - The node's store
 * @param {Account[]} accounts - Accounts of one provider
 * @returns {Promise<boolean>} True if the primary provided one of them.
 */
const anyFromPrimary = async (deps, accounts) => {
  for (const { id } of accounts) {
    const noted = await getValue(deps, PRIMARY_ACCOUNTS, id);
    if (noted) {
      return true;
    }
  }
  return false;
};

/** Resolve without marking an account used so a blocked job consumes no attempt.
 * @param {AccountsDeps} deps - Local logins
 * @param {string} provider - Requested provider
 * @param {PickOptions} options - Account policy
 * @param {Account[]} all - Provider accounts
 * @returns {Promise<{account?:Account} & Partial<AccountHold>>} Selection or hold
 */
export const resolveAccounts = async (deps, provider, options, all) => {
  const { pinned } = options;
  // Without a pin or an enabled account, runs use the CLI's own login. That is
  // not what a primary meant when it switched its accounts off.
  if (!pinned && all.every(account => !account.enabled)) {
    const held = await anyFromPrimary(deps, all);
    return held
      ? { reason: `every ${provider} account on this node is switched off` }
      : {};
  }
  const now = deps.clock.now();
  const { free, holds } = await checkAccounts(deps, all, now, options);
  const ranked = await rankByHeadroom(deps, free, now);
  for (const { id, label } of free) {
    if (!ranked.some(account => account.id === id)) {
      const until = await roomAgainAt(deps, id, now);
      holds.set(id, { reason: `account ${label} is out of quota`, until });
    }
  }
  const pinHold = holds.get(pinned ?? '') ?? {
    reason: `account ${pinned} is unavailable for ${provider}`,
  };
  if (pinned && !options.accountFailover) {
    const account = ranked.find(a => a.id === pinned);
    return account ? { account } : pinHold;
  }

  /** @param {Account} account - Candidate
   * @returns {boolean} True for accounts in rotation and for the pinned one. */
  const allowed = account => inRotation(account) || account.id === pinned;
  const reviewed = await terms.preferReviewed(deps, ranked.filter(allowed));
  const account =
    reviewed.find(a => a.id === pinned) ?? preferredAccount(reviewed, options);
  if (account) {
    return { account };
  }
  const enabled = all.filter(a => a.enabled);
  const [first] = enabled
    .filter(allowed)
    .flatMap(({ id }) => holds.get(id) ?? [])
    .toSorted((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity) || 0);
  return (
    first ??
    (enabled.length
      ? { reason: `every ${provider} account is kept for pinned runs` }
      : pinHold)
  );
};

/** Split the accounts a run could use now from those that must wait.
 * @param {AccountsDeps} deps - Local login homes
 * @param {Account[]} accounts - Candidates
 * @param {number} now - Check time
 * @param {PickOptions} options - Cooldown
 * @returns {Promise<{ free: Account[], holds: Map<string, AccountHold> }>}
 * Usable accounts, and why each other one is held, by account id.
 */
export async function checkAccounts(deps, accounts, now, options) {
  /** @type {Map<string,AccountHold>} */
  const holds = new Map();
  /** @type {Account[]} */
  const free = [];
  for (const account of accounts) {
    const hold = await accountHold(deps, account, now, options);
    if (hold) {
      const reason = `account ${account.label} is ${hold.reason}`;
      let { until } = hold;
      if (until !== undefined) {
        const room = await roomAgainAt(deps, account.id, now);
        until = Math.max(until, room);
      }
      holds.set(account.id, { reason, until });
    } else {
      free.push(account);
    }
  }
  return { free, holds };
}

/** Show how the next Automatic runs divide between a provider's accounts.
 * @param {AccountsDeps} deps - Local logins
 * @param {Account[]} accounts - Every account of the providers shown
 * @returns {Promise<(Account & {share:number})[]>} Percentages, 0 while unused
 */
export const withShares = async (deps, accounts) => {
  const now = deps.clock.now();
  const pools = Map.groupBy(accounts.filter(inRotation), a => a.provider);
  /** @type {Map<string,number>} */
  const shares = new Map();
  for (const pool of pools.values()) {
    const { free } = await checkAccounts(deps, pool, now, {});
    const reviewed = await terms.preferReviewed(deps, free);
    const shared = await accountShares(deps, reviewed, now);
    for (const [id, share] of shared) {
      shares.set(id, share);
    }
  }
  return accounts.map(account => ({
    ...account,
    share: shares.get(account.id) ?? 0,
  }));
};

/** Whether an account has no login, or its provider refused the one it has.
 * @param {string} home - Vespiary's home
 * @param {Account} account - The account
 * @returns {Promise<boolean>} True without a login, or with a refused one.
 */
export const signedOut = async (home, account) => {
  const stamp = await loginStamp(home, getProvider(account.provider), account);
  return (
    stamp === null ||
    (account.authKind !== 'cli_login' && !account.secret.set) ||
    (account.lastErrorClass === 'auth' && stamp <= (account.lastErrorAt ?? 0))
  );
};

/** @param {AccountsDeps} deps - Local login homes
 * @param {Account} account - Candidate
 * @param {number} now - Check time
 * @param {PickOptions} options - Cooldown
 * @returns {Promise<AccountHold|null>} Why it must wait, if it must
 */
async function accountHold(deps, account, now, options) {
  if (!account.enabled) {
    return { reason: 'disabled' };
  }
  if (limitedNow(account, now)) {
    return {
      reason: 'usage limited',
      until: /** @type {number} */ (account.cooldownUntil),
    };
  }
  const out = await signedOut(deps.paths.home, account);
  if (out) {
    return { reason: 'signed out' };
  }
  const coolUntil =
    (account.lastErrorAt ?? -Infinity) +
    (options.cooldownMs ?? ACCOUNT_COOLDOWN_MS);
  if (account.lastErrorClass !== 'auth' && coolUntil > now) {
    return { reason: 'cooling down', until: coolUntil };
  }
  return null;
}

/** @param {Account[]} ranked - Eligible accounts
 * @param {PickOptions} options - Session and review preferences
 * @returns {Account} The preferred login, else a subscription when asked for,
 * else the first ranked.
 */
export function preferredAccount(ranked, options) {
  return (
    ranked.find(candidate => candidate.id === options.prefer) ??
    (options.preferSubscription
      ? ranked.find(candidate => candidate.authKind !== 'api_key')
      : undefined) ??
    ranked[0]
  );
}

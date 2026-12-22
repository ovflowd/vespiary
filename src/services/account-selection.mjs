import { getProvider } from '#providers/registry.mjs';
import { loginStamp } from '#src/orchestrator/login-stamp.mjs';

import { limitedNow } from './account-limits.mjs';
import * as terms from './account-terms.mjs';
import { ACCOUNT_COOLDOWN_MS } from './constants.mjs';
import { rankByHeadroom } from './usage-windows.mjs';

/** @import {Account,AccountsDeps,PickOptions} from './types.d.ts' */

/** Resolve without marking an account used so a blocked job consumes no attempt.
 * @param {AccountsDeps} deps - Local logins
 * @param {string} provider - Requested provider
 * @param {PickOptions} options - Account policy
 * @param {Account[]} all - Provider accounts
 * @returns {Promise<{account?:Account,reason?:string}>} Selection or hold
 */
export const resolveAccounts = async (deps, provider, options, all) => {
  // Without a pin or an enabled account, runs use the CLI's own login.
  if (!options.pinned && all.every(account => !account.enabled)) {
    return {};
  }
  const now = deps.clock.now();
  const free = [];
  const reasons = new Map();
  for (const account of all) {
    const reason = await unavailableReason(deps, account, now, options);
    if (reason) {
      reasons.set(account.id, `account ${account.label} is ${reason}`);
    } else {
      free.push(account);
    }
  }
  const ranked = await rankByHeadroom(deps, free, now);
  if (options.pinned && !options.accountFailover) {
    const id = options.pinned;
    const account = ranked.find(a => a.id === id);
    if (account) {
      return { account };
    }
    const label = all.find(a => a.id === id)?.label;
    return {
      reason:
        reasons.get(id) ??
        (label
          ? `account ${label} is out of quota`
          : `account ${id} is unavailable for ${provider}`),
    };
  }
  return automatic(deps, options, ranked, reasons);
};

/** @param {AccountsDeps} deps - Local store
 * @param {PickOptions} options - Preferences
 * @param {Account[]} ranked - Eligible accounts
 * @param {Map<string,string>} reasons - Account holds
 */
async function automatic(deps, options, ranked, reasons) {
  const reviewed = await terms.preferReviewed(deps, ranked);
  const account =
    reviewed.find(a => a.id === options.pinned) ??
    preferredAccount(reviewed, options);
  return account
    ? { account }
    : {
        reason:
          reasons.get(options.pinned ?? '') ??
          reasons.values().next().value ??
          'No account with available quota',
      };
}

/** @param {AccountsDeps} deps - Local login homes
 * @param {Account} account - Candidate
 * @param {number} now - Check time
 * @param {PickOptions} options - Cooldown
 */
async function unavailableReason(deps, account, now, options) {
  if (!account.enabled) {
    return 'disabled';
  }
  if (limitedNow(account, now)) {
    return 'usage limited';
  }
  const stamp = await loginStamp(
    deps.paths.home,
    getProvider(account.provider),
    account
  );
  if (
    stamp === null ||
    (account.authKind !== 'cli_login' && !account.secret.set) ||
    (account.lastErrorClass === 'auth' && stamp <= (account.lastErrorAt ?? 0))
  ) {
    return 'signed out';
  }
  if (
    account.lastErrorAt !== null &&
    account.lastErrorClass !== 'auth' &&
    now - account.lastErrorAt < (options.cooldownMs ?? ACCOUNT_COOLDOWN_MS)
  ) {
    return 'cooling down';
  }
  return null;
}

/** @param {Account[]} ranked - Eligible accounts
 * @param {PickOptions} options - Session and review preferences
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

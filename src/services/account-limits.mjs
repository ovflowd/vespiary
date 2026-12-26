/** @import { Account, ExhaustedProvider, ServiceDeps } from './types.d.ts' */

/**
 * Whether an account waits for a usage limit to reset.
 *
 * @param {Account} account - The account
 * @param {number} now - The current time
 * @returns {boolean} True until its reset
 */
export const limitedNow = (account, now) =>
  account.cooldownUntil !== null && account.cooldownUntil > now;

/**
 * Providers whose Automatic accounts all wait for a usage limit to reset, with
 * the earliest reset. The queue holds their jobs meanwhile.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<ExhaustedProvider[]>} The providers, by name
 */
export const exhausted = async ({ store, clock }) => {
  const rows = await store.all(
    `SELECT provider, MIN(cooldown_until) AS until FROM accounts WHERE enabled = 1 AND weight > 0
     GROUP BY provider HAVING MIN(COALESCE(cooldown_until, 0)) > ?
     ORDER BY provider`,
    [clock.now()]
  );

  return rows.map(row => ({
    provider: String(row.provider),
    until: Number(row.until),
  }));
};

/**
 * Picks the account to try first once all of them are cooling down.
 *
 * @param {Account[]} enabled - Accounts on cooldown
 * @param {number} now - Check time
 * @returns {Account} The account that resets soonest
 */
export function nextReset(enabled, now) {
  /**
   * When an account's usage limit resets, or 0 when it has none now.
   *
   * @param {Account} account - The account
   * @returns {number} The reset
   */
  const resetOf = account =>
    limitedNow(account, now)
      ? /** @type {number} */ (account.cooldownUntil)
      : 0;

  return enabled.toSorted(
    (a, b) =>
      resetOf(a) - resetOf(b) || (a.lastErrorAt ?? 0) - (b.lastErrorAt ?? 0)
  )[0];
}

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
 * Providers whose every enabled account waits for a usage limit to reset, with
 * the earliest reset. The queue holds their jobs meanwhile (the same test as
 * its lease query).
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<ExhaustedProvider[]>} The providers, by name
 */
export const exhausted = async ({ store, clock }) => {
  const rows = await store.all(
    `SELECT provider, MIN(cooldown_until) AS until FROM accounts WHERE enabled = 1
     GROUP BY provider HAVING MIN(COALESCE(cooldown_until, 0)) > ?
     ORDER BY provider`,
    [clock.now()]
  );

  return rows.map(row => ({
    provider: String(row.provider),
    until: Number(row.until),
  }));
};

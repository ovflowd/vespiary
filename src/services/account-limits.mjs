import { scrubText } from '#core/scrub.mjs';

import { ACCOUNT_ERROR_MAX } from './constants.mjs';

/** @import { Account, ExhaustedProvider, ServiceDeps } from './types.d.ts' */

/**
 * Rules an account out until a usage limit resets, keeping why. A short rate
 * limit only sets the last error, which the fixed cooldown reads.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The account id
 * @param {{ until: number, error: string }} cooldown - When it may be used
 * again, and the error that said so
 * @returns {Promise<void>}
 */
export const setCooldown = async ({ store, clock }, id, { until, error }) => {
  await store.run(
    'UPDATE accounts SET last_error = ?, last_error_at = ?, cooldown_until = ? WHERE id = ?',
    [scrubText(error, ACCOUNT_ERROR_MAX), clock.now(), until, id]
  );
};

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

import { scrubText } from '#core/scrub.mjs';

import { ACCOUNT_ERROR_MAX } from './constants.mjs';

/** @import { Account, ExhaustedProvider, ServiceDeps } from './types.d.ts' */

/**
 * Update one source under the account row lock. Queue queries read the
 * materialized maximum, including when two sources have equal deadlines.
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - Account id
 * @param {{until:number|null, error?:string,source?:'execution'|'manual'|'probe'}} cooldown - Source deadline
 */
export const setCooldown = (
  { store, clock, tx },
  id,
  { until, error, source = 'execution' }
) =>
  tx.run(async () => {
    const now = clock.now();
    const column = {
      execution: 'execution_until',
      manual: 'manual_until',
      probe: 'probe_until',
    }[source];
    const diagnostic =
      error === undefined ? [] : [scrubText(error, ACCOUNT_ERROR_MAX), now];
    await store.run(
      `UPDATE accounts SET ${column} = ?${diagnostic.length ? ', last_error = ?, last_error_at = ?' : ''} WHERE id = ?`,
      [until, ...diagnostic, id]
    );
    const row = await store.get(
      'SELECT execution_until,manual_until,probe_until FROM accounts WHERE id = ?',
      [id]
    );
    if (row) {
      const effective = Math.max(...Object.values(row).map(Number));
      await store.run('UPDATE accounts SET cooldown_until = ? WHERE id = ?', [
        effective > now ? effective : null,
        id,
      ]);
    }
  });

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

import assert from 'node:assert/strict';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { TERMS } from '#web/lib/terms.mjs';

/** @import { Account, Services } from '#services/types.d.ts' */
/** @import { TestDaemon } from './types.d.ts' */

/** @param {TestDaemon} daemon - Local owner socket
 * @param {string} kind - Kind about to be connected
 * @returns {Promise<{accepted: true, challengeId: string, termsVersion:
 * string}>}
 */
export const acknowledge = async (daemon, kind) => {
  const response = await daemon.adminFetch(
    '/api/v1/integrations/terms/challenge',
    { method: 'POST', body: { kind } }
  );
  assert.equal(response.status, 200);
  const { challengeId, termsVersion } = /** @type {any} */ (
    await response.json()
  );
  return { accepted: true, challengeId, termsVersion };
};

/** Set up an account whose owner has already reviewed this version.
 * @param {Services} services - Fixture
 * @param {Parameters<typeof services.accounts.create>[0]} input - Account
 * @returns {Promise<Account>}
 */
export const reviewedAccount = async (services, input) => {
  const account = await services.accounts.create(input);
  await services.kv.set(
    'integration.terms',
    `${account.provider}:${account.id}`,
    { version: TERMS[account.provider].version, person: 'Owner', at: 1 }
  );
  return account;
};

/** Report provider availability as a worker does.
 * @param {...string} ready - Providers the worker can start
 * @returns {Record<string,string>} Providers that cannot start
 */
export const unavailableExcept = (...ready) =>
  Object.fromEntries(
    PROVIDER_IDS.filter(provider => !ready.includes(provider)).map(provider => [
      provider,
      'is unavailable',
    ])
  );

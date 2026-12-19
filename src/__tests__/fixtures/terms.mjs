import assert from 'node:assert/strict';

import { TERMS } from '#web/lib/terms.mjs';

/** @param {import('./types.d.ts').TestDaemon} daemon - Local owner socket
 * @param {string} kind - Kind about to be connected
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

/**
 * Seed a reviewed account for tests that exercise provider use.
 * @param {import('#services/types.d.ts').Services} services - Fixture
 * @param {Pick<import('#services/types.d.ts').Account,'id'|'provider'>} account - Integration
 */
export const reviewAccount = async (services, account) => {
  await services.terms.record(
    {
      challengeId: 'fixture',
      via: 'socket',
      person: 'tester',
      personId: null,
      termsAccepted: true,
      kind: account.provider,
      version: TERMS[account.provider].version,
    },
    account.id
  );
};

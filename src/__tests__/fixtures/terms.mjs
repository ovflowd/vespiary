import assert from 'node:assert/strict';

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

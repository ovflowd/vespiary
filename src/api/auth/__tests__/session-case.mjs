import { PAGE_KEY_HEADER, SESSION_COOKIE_INSECURE } from '#api/constants.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { TestSessionOptions } from './types.d.ts' */

/**
 * The headers a signed-in dashboard page sends: its session's cookie and the
 * key that goes with it.
 *
 * @param {Services} services - The daemon's services
 * @param {string} sessionId - The raw session id
 * @returns {{ cookie: string, 'x-vespiary-key': string }} The headers
 */
export const webHeaders = (services, sessionId) => ({
  cookie: `${SESSION_COOKIE_INSECURE}=${sessionId}`,
  [PAGE_KEY_HEADER]: services.webSessions.browserKeys(sessionId).key,
});

/**
 * Creates a test passkey session for an existing person.
 * @param {Services} services - The test instance's services
 * @param {TestSessionOptions} options - Credential and session input
 * @returns {Promise<{ personId: string, credentialId: string, sessionId: string, headers: ReturnType<typeof webHeaders> }>}
 */
export const testSession = async (
  services,
  {
    credentialId,
    personId,
    userLabel,
    publicKey = new Uint8Array([1]),
    ttlMs = 3_600_000,
  }
) => {
  await services.webSessions.addCredential({
    id: credentialId,
    userLabel,
    personId,
    publicKey,
  });
  const session = await services.webSessions.create({ credentialId, ttlMs });

  return {
    personId,
    credentialId,
    sessionId: session.sessionId,
    headers: webHeaders(services, session.sessionId),
  };
};

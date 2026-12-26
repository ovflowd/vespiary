import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { TestSessionOptions } from './types.d.ts' */

/**
 * Creates a test passkey session for an existing person.
 * @param {Services} services - The test instance's services
 * @param {TestSessionOptions} options - Credential and session input
 * @returns {Promise<{ personId: string, credentialId: string, sessionId: string, cookie: string }>}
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
    cookie: `${SESSION_COOKIE_INSECURE}=${session.sessionId}`,
  };
};

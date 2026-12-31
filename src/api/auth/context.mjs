import { unauthenticated } from '#core/errors.mjs';

import { createCeremonyStore } from './ceremonies.mjs';
import { sessionIdOf } from './guard.mjs';
import { setSessionCookie } from './relying-party.mjs';
import { dashboardSessionTtlMs } from './session-lifetime.mjs';
import { createFailureThrottle } from './throttle.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AuthContext } from './types.d.ts' */

/**
 * The module context plus what every auth route shares: the ceremony store,
 * the setup code throttle and session helpers.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {AuthContext} The auth route context
 */
export const createAuthContext = ctx => {
  const { services, clock } = ctx;
  const { webSessions } = services;
  const setupThrottle = createFailureThrottle({
    clock,
    what: 'setup code attempts',
  });

  /**
   * Reads the dashboard settings.
   *
   * @returns {ReturnType<AuthContext['dashboardSettings']>} The dashboard
   * section
   */
  const dashboardSettings = () => services.settings.get('dashboard');

  /**
   * Read the session lifetime under the current dashboard policy.
   * @returns {Promise<number>} Lifetime in milliseconds.
   */
  const sessionTtlMs = () => dashboardSessionTtlMs(services.settings);

  /**
   * Throws unless the setup code is right; counts wrong guesses per client.
   *
   * @param {FastifyRequest} request - The request carrying the code
   * @param {string} value - The code the client sent
   * @returns {Promise<void>}
   */
  const checkSetupCode = async (request, value) => {
    setupThrottle.check(request.ip);
    // Counted before the wait for the store, or guesses sent at once would all
    // be let in before the first one counts.
    const takeBack = setupThrottle.fail(request.ip);
    /** @type {boolean} */
    let valid;

    try {
      valid = await webSessions.verifySetupCode(value);
    } catch (error) {
      // Nobody said that the code is wrong.
      takeBack();
      throw error;
    }

    if (!valid) {
      throw unauthenticated(
        'the setup code is wrong or expired: get a new one with `vespiary setup-code`'
      );
    }

    takeBack();
  };

  /**
   * Starts a session for the passkey that just signed in or registered,
   * replacing any session cookie the browser already carried (no session
   * fixation).
   *
   * @param {FastifyRequest} request - The ceremony's request
   * @param {FastifyReply} reply - The reply that sets the cookie
   * @param {string} credentialId - The passkey
   * @returns {Promise<number>} When the session expires
   */
  const startSession = async (request, reply, credentialId) => {
    const previous = sessionIdOf(request);

    const ttlMs = await sessionTtlMs();
    const { confirmationMinutes } = await dashboardSettings();
    const session = await webSessions.create({
      credentialId,
      previous,
      ttlMs,
      confirmationMinutes,
      ip: request.ip ?? null,
      userAgent: request.headers['user-agent'] ?? null,
    });

    setSessionCookie(reply, {
      request,
      sessionId: session.sessionId,
      keys: webSessions.browserKeys(session.sessionId),
      ttlMs,
    });

    return session.expiresAt;
  };

  return {
    ...ctx,
    ceremonies: createCeremonyStore({ kv: services.kv, clock }),
    setupThrottle,
    dashboardSettings,
    sessionTtlMs,
    checkSetupCode,
    startSession,
  };
};

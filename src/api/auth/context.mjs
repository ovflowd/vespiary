import { HOUR_MS } from '#core/constants.mjs';
import { unauthenticated } from '#core/errors.mjs';

import { createCeremonyStore } from './ceremonies.mjs';
import { sessionIdOf } from './guard.mjs';
import { setSessionCookie } from './relying-party.mjs';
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
   * How long a dashboard session lives.
   *
   * @returns {Promise<number>} The session lifetime in ms
   */
  const sessionTtlMs = async () => {
    const dashboard = await dashboardSettings();

    return dashboard.sessionTtlHours * HOUR_MS;
  };

  /**
   * Throws unless the setup code is right; counts wrong guesses per client.
   *
   * @param {FastifyRequest} request - The request carrying the code
   * @param {string} value - The code the client sent
   * @returns {Promise<void>}
   */
  const checkSetupCode = async (request, value) => {
    setupThrottle.check(request.ip);

    const valid = await webSessions.verifySetupCode(value);

    if (!valid) {
      setupThrottle.fail(request.ip);

      throw unauthenticated(
        'the setup code is wrong or expired: get a new one with `vespiary setup-code`'
      );
    }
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

    if (previous) {
      await webSessions.revoke(previous);
    }

    const ttlMs = await sessionTtlMs();
    const session = await webSessions.create({
      credentialId,
      ttlMs,
      ip: request.ip ?? null,
      userAgent: request.headers['user-agent'] ?? null,
    });

    setSessionCookie(reply, { request, sessionId: session.sessionId, ttlMs });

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

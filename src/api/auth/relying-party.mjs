import { isIP } from 'node:net';

import { forbidden, invalid } from '#core/errors.mjs';

import { SESSION_COOKIE, SESSION_COOKIE_INSECURE } from '../constants.mjs';
import { assertSameOrigin, sessionCookieName } from './guard.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { PublicSite, RelyingParty, SessionCookie } from './types.d.ts' */

const COOKIE_OPTIONS = /** @type {const} */ ({
  httpOnly: true,
  sameSite: 'strict',
  path: '/',
});

/**
 * A URL host name without the brackets of an IPv6 literal.
 *
 * @param {string} host - The host name from a URL
 * @returns {string} The bare host
 */
const hostOf = host => host.replace(/^\[(.*)\]$/, '$1');

/**
 * Works out the WebAuthn relying party for a browser request:
 * `dashboard.origins` when configured, otherwise the request's own origin,
 * which `assertSameOrigin` only accepts from loopback, and here only with the
 * port the request arrived on. The RP ID defaults to the origin's host name.
 *
 * @param {FastifyRequest} request - The browser request
 * @param {{ rpId: string | null, origins: string[] }} dashboard - The
 * dashboard settings
 * @returns {RelyingParty} The RP ID and the origins a ceremony may complete on
 */
export const resolveRelyingParty = (request, dashboard) => {
  const origin = request.headers.origin;

  if (!origin) {
    throw forbidden('missing Origin header');
  }

  assertSameOrigin(request, dashboard.origins);

  const url = new URL(origin);
  const origins = dashboard.origins.length > 0 ? dashboard.origins : [origin];
  const host = hostOf(url.hostname);
  const rpId = dashboard.rpId ?? host;
  const originPort = url.port || (url.protocol === 'https:' ? '443' : '80');

  if (
    dashboard.origins.length === 0 &&
    Number(originPort) !== request.socket.localPort
  ) {
    throw forbidden(
      `to use passkeys at ${origin}, list it in dashboard.origins with every other address you use: with none set, only the dashboard's own port is accepted`
    );
  }

  if (isIP(host) !== 0 && dashboard.rpId === null) {
    const port = url.port ? `:${url.port}` : '';

    throw invalid(
      `passkeys need a host name, not an IP address: open ${url.protocol}//localhost${port} instead`
    );
  }

  if (host !== rpId && !host.endsWith(`.${rpId}`)) {
    throw invalid(
      `dashboard.rpId ${rpId} does not match ${host}: it must be that host or a parent domain of it`
    );
  }

  return { rpId, origins, origin };
};

/**
 * Sets the session cookie for the request's protocol.
 *
 * @param {FastifyReply} reply - The reply to set it on
 * @param {SessionCookie} session - The request, the session id and how long
 * the cookie lives
 * @returns {void}
 */
export const setSessionCookie = (reply, { request, sessionId, ttlMs }) => {
  reply.setCookie(sessionCookieName(request), sessionId, {
    ...COOKIE_OPTIONS,
    secure: request.protocol === 'https',
    maxAge: Math.floor(ttlMs / 1000),
  });
};

/**
 * Clears both cookie names: the browser may hold the plain-HTTP one from an
 * earlier loopback visit.
 *
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply to clear them on
 * @returns {void}
 */
export const clearSessionCookies = (request, reply) => {
  const secure = request.protocol === 'https';

  reply.clearCookie(SESSION_COOKIE_INSECURE, {
    ...COOKIE_OPTIONS,
    secure,
  });

  if (secure) {
    reply.clearCookie(SESSION_COOKIE, {
      ...COOKIE_OPTIONS,
      secure: true,
    });
  }
};

/**
 * Base URL for links handed out to humans (invites): `instance.publicUrl`,
 * else the first dashboard origin, else the caller's own origin over TCP,
 * else localhost on the listen port (CLI over the unix socket).
 *
 * @param {FastifyRequest} request - The request asking for the link
 * @param {PublicSite} site - The public URL, the dashboard origins and the
 * listen port
 * @returns {string} The base URL, without a trailing slash
 */
export const dashboardBaseUrl = (request, { publicUrl, origins, port }) => {
  if (publicUrl) {
    return publicUrl.replace(/\/+$/, '');
  }

  if (origins[0]) {
    return origins[0];
  }

  if (!request.isSocket && request.headers.host) {
    return `${request.protocol}://${request.headers.host}`;
  }

  return `http://localhost:${port}`;
};

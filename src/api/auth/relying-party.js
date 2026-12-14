import { isIP } from "node:net";

import { forbidden, invalid } from "../../core/errors.js";
import { assertSameOrigin, SESSION_COOKIE, SESSION_COOKIE_INSECURE, sessionCookieName } from "./guard.js";

/** @import { FastifyReply, FastifyRequest } from 'fastify' */

/**
 * @typedef {object} RelyingParty
 * @property {string} rpId        WebAuthn RP ID (a host name, never an IP address)
 * @property {string[]} origins   origins a ceremony may complete on
 * @property {string} origin      the origin this request came from
 */

/** @param {string} host */
const hostOf = (host) => host.replace(/^\[(.*)\]$/, "$1");

/**
 * Works out the WebAuthn relying party for a browser request: `dashboard.origins` when configured, otherwise the
 * request's own origin, which `assertSameOrigin` only accepts from loopback (SSH tunnel, local reverse proxy). The RP
 * ID defaults to the origin's host name.
 * @param {FastifyRequest} request
 * @param {{ rpId: string | null, origins: string[] }} dashboard
 * @returns {RelyingParty}
 */
export function resolveRelyingParty(request, dashboard) {
  const origin = request.headers.origin;
  if (!origin) throw forbidden("missing Origin header");
  assertSameOrigin(request, dashboard.origins);
  const origins = dashboard.origins.length > 0 ? dashboard.origins : [origin];
  const host = hostOf(new URL(origin).hostname);
  const rpId = dashboard.rpId ?? host;
  if (isIP(host) !== 0 && dashboard.rpId === null) {
    const port = new URL(origin).port;
    throw invalid(
      `passkeys need a host name, not an IP address: open ${new URL(origin).protocol}//localhost${port ? `:${port}` : ""} instead`,
    );
  }
  if (host !== rpId && !host.endsWith(`.${rpId}`)) {
    throw invalid(`dashboard.rpId ${rpId} does not match ${host}: it must be that host or a parent domain of it`);
  }
  return { rpId, origins, origin };
}

/**
 * @param {FastifyRequest} request
 * @param {FastifyReply} reply
 * @param {string} sessionId
 * @param {number} ttlMs
 */
export function setSessionCookie(request, reply, sessionId, ttlMs) {
  reply.setCookie(sessionCookieName(request), sessionId, {
    httpOnly: true,
    secure: request.protocol === "https",
    sameSite: "strict",
    path: "/",
    maxAge: Math.floor(ttlMs / 1000),
  });
}

/**
 * Clears both cookie names: the browser may hold the plain-HTTP one from an earlier loopback visit.
 * @param {FastifyRequest} request
 * @param {FastifyReply} reply
 */
export function clearSessionCookies(request, reply) {
  const secure = request.protocol === "https";
  reply.clearCookie(SESSION_COOKIE_INSECURE, { httpOnly: true, sameSite: "strict", path: "/", secure });
  if (secure) reply.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "strict", path: "/", secure: true });
}

/**
 * The raw session id from the request cookies, if any.
 * @param {FastifyRequest} request
 * @returns {string | undefined}
 */
export function sessionIdOf(request) {
  const cookies = /** @type {Record<string, string | undefined> | undefined} */ (request.cookies);
  return cookies?.[SESSION_COOKIE] ?? cookies?.[SESSION_COOKIE_INSECURE];
}

/**
 * Base URL for links handed out to humans (invites): `instance.publicUrl`, else the first dashboard origin, else the
 * caller's own origin over TCP, else localhost on the listen port (CLI over the unix socket).
 * @param {FastifyRequest} request
 * @param {{ publicUrl: string | null }} instance
 * @param {{ origins: string[] }} dashboard
 * @param {number} port
 */
export function dashboardBaseUrl(request, instance, dashboard, port) {
  if (instance.publicUrl) return instance.publicUrl.replace(/\/+$/, "");
  if (dashboard.origins[0]) return dashboard.origins[0];
  if (!request.isSocket && request.headers.host) return `${request.protocol}://${request.headers.host}`;
  return `http://localhost:${port}`;
}

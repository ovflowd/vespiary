import { isIP } from "node:net";

import { forbidden, unauthenticated } from "../../core/errors.js";

/** @import { FastifyRequest } from 'fastify' */
/** @import { Services } from '../../services/index.js' */

export const ROLES = /** @type {const} */ (["admin", "orchestrator", "agent", "observer", "node"]);
/**
 * Roles that may call read routes. Not `agent`: a job's agent is the caller most exposed to prompt injection, so it
 * reads only its own job, requests and approvals. `node` tokens only reach the cluster routes.
 */
export const READ_ROLES = /** @type {const} */ (["admin", "orchestrator", "observer"]);
/** Roles that may use the MCP server: every role but `node`. */
export const MCP_ROLES = /** @type {const} */ (["admin", "orchestrator", "agent", "observer"]);

/** HTTPS: the `__Host-` prefix pins the cookie to this exact origin (Secure, Path=/, no Domain). */
export const SESSION_COOKIE = "__Host-vsp_session";
/** Plain-HTTP fallback (loopback during development); browsers refuse `__Host-` cookies without HTTPS. */
export const SESSION_COOKIE_INSECURE = "vsp_session";

/** @typedef {typeof ROLES[number]} Role */

/**
 * @typedef {object} Auth
 * @property {Role} role
 * @property {string} actor            stable label for audit rows and `created_by`
 * @property {'socket' | 'token' | 'web'} via
 * @property {string} [tokenId]
 * @property {string | null} [scope]  token scope, e.g. `job:<id>`
 * @property {string} [sessionHash]
 * @property {string | null} [credentialId]
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** @param {FastifyRequest} request */
export function sessionCookieName(request) {
  return request.protocol === "https" ? SESSION_COOKIE : SESSION_COOKIE_INSECURE;
}

/** @param {string | undefined} address */
export function isLoopback(address) {
  if (!address) return false;
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (isIP(plain) === 4) return plain.startsWith("127.");
  return plain === "::1";
}

/**
 * Resolves who is calling. Unix socket → admin. `Authorization: Bearer` → that token's role (an invalid bearer is
 * rejected outright, never downgraded to anonymous). Session cookie → admin (passkey). Otherwise null.
 * @param {FastifyRequest} request
 * @param {{ services: Services, isSocket: boolean, sessionTtlMs: () => Promise<number> }} deps
 * @returns {Promise<Auth | null>}
 */
export async function resolveAuth(request, deps) {
  if (deps.isSocket) return { role: "admin", actor: "cli", via: "socket" };
  const header = request.headers.authorization;
  if (header !== undefined) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!match?.[1]) throw unauthenticated("malformed Authorization header");
    const token = await deps.services.tokens.verify(match[1]);
    if (!token) throw unauthenticated("invalid or expired token");
    return { role: token.role, actor: `token:${token.label}`, via: "token", tokenId: token.id, scope: token.scope };
  }
  const cookies = /** @type {Record<string, string | undefined> | undefined} */ (request.cookies);
  const sessionId = cookies?.[SESSION_COOKIE] ?? cookies?.[SESSION_COOKIE_INSECURE];
  if (sessionId) {
    const ttlMs = await deps.sessionTtlMs();
    const session = await deps.services.webSessions.verify(sessionId, { ttlMs });
    if (session) {
      return {
        role: "admin",
        actor: `passkey:${session.userLabel ?? session.credentialId ?? "unknown"}`,
        via: "web",
        sessionHash: session.idHash,
        credentialId: session.credentialId,
      };
    }
  }
  return null;
}

/**
 * Cookie-authenticated, state-changing requests must come from an allowed origin: one of `dashboard.origins`, or,
 * when none are configured and the client is on loopback, the request's own host. Defends against CSRF on top of
 * SameSite=Strict.
 * @param {FastifyRequest} request
 * @param {string[]} allowedOrigins
 */
export function assertSameOrigin(request, allowedOrigins) {
  if (SAFE_METHODS.has(request.method)) return;
  const origin = request.headers.origin;
  if (!origin) throw forbidden("missing Origin header");
  if (allowedOrigins.length > 0) {
    if (!allowedOrigins.includes(origin)) throw forbidden(`origin ${origin} is not allowed`);
    return;
  }
  if (!isLoopback(request.socket.remoteAddress)) {
    throw forbidden("set dashboard.origins to use the dashboard from a non-loopback address");
  }
  const own = `${request.protocol}://${request.headers.host ?? ""}`;
  if (origin !== own) throw forbidden(`origin ${origin} does not match ${own}`);
}

/**
 * Fastify preHandler allowing the listed roles. `admin` is always allowed.
 * @param {...Role} roles
 */
export function requireRole(...roles) {
  const allowed = new Set([...roles, "admin"]);
  /** @param {FastifyRequest} request */
  return async (request) => {
    const auth = request.auth;
    if (!auth) throw unauthenticated("authentication required");
    if (!allowed.has(auth.role)) throw forbidden(`role ${auth.role} cannot do this`);
  };
}

export const requireRead = () => requireRole(...READ_ROLES);
export const requireAdmin = () => requireRole("admin");

/**
 * The job a job-scoped agent token belongs to (`job:<id>`), or null.
 * @param {Auth} auth
 */
function scopedJob(auth) {
  return auth.scope?.startsWith("job:") ? auth.scope.slice(4) : null;
}

/**
 * Resolves the job an agent acts for. A job-scoped token may only name its own job.
 * @param {Auth} auth
 * @param {string | null | undefined} requested
 * @returns {string | null}
 */
export function jobFor(auth, requested) {
  const scoped = scopedJob(auth);
  if (scoped && requested && requested !== scoped) throw forbidden(`this token belongs to job ${scoped}`);
  return requested ?? scoped;
}

/**
 * Who posted a request, as stored in its `accountRef`: the token, so the requests of one token stay together.
 * @param {Auth} auth
 */
export const callerRef = (auth) => (auth.tokenId ? `token:${auth.tokenId}` : auth.actor);

/**
 * Throws unless the caller may read job `id`: read roles may read any job, an agent token only its own.
 * @param {Auth} auth
 * @param {string} id
 */
export function assertCanReadJob(auth, id) {
  if (auth.role === "agent" && scopedJob(auth) !== id) throw forbidden("an agent token reads only its own job");
}

/**
 * Read roles, plus an agent token on the routes of its own job (`:id`).
 * @returns {(request: FastifyRequest) => Promise<void>}
 */
export function requireReadOrOwnJob() {
  const read = requireRead();
  return async (request) => {
    const auth = request.auth;
    if (auth?.role !== "agent") return read(request);
    assertCanReadJob(auth, /** @type {{ id?: string }} */ (request.params).id ?? "");
  };
}

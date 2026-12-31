import { timingSafeEqual } from 'node:crypto';

import { forbidden, TOKEN_REFUSED, unauthenticated } from '#core/errors.mjs';
import { isLoopbackAddress } from '#core/net.mjs';
import { withoutChatIdentities } from '#services/chat-identities.mjs';

import {
  BASIC_AUTH_PREFIX,
  PAGE_KEY_HEADER,
  READ_ROLES,
  SAFE_METHODS,
  SESSION_COOKIE,
  SESSION_COOKIE_INSECURE,
} from '../constants.mjs';
import { authOf } from './caller.mjs';
import {
  CLIENT_AUTH_PATHS,
  OAUTH_SCOPE_PREFIX,
  PATHS,
} from './oauth/constants.mjs';
import {
  authOfSession,
  authOfToken,
  hasAction,
  holdsEverywhere,
  isInNoGroup,
  isPerson,
  isPersonToken,
  refusal,
} from './rights.mjs';
import { dmKnownBy, isProjectLimited } from './scope/visibility.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Permission } from '#services/types.d.ts' */
/** @import { Auth, Role } from '../types.d.ts' */

/** @import { AuthDeps, PreHandler } from './types.d.ts' */

const BEARER = /^Bearer\s+(\S+)\s*$/i;

/**
 * A request's path, without its query.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The path
 */
const pathOf = request => request.url.split('?')[0] ?? '';

/**
 * The session cookie name for a request's protocol.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The `__Host-` name over HTTPS, the plain one otherwise
 */
export const sessionCookieName = request =>
  request.protocol === 'https' ? SESSION_COOKIE : SESSION_COOKIE_INSECURE;

/**
 * The raw session id from the request cookies, if any.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string | undefined} The session id
 */
export const sessionIdOf = request => {
  const cookies =
    /** @type {Record<string, string | undefined> | undefined} */ (
      request.cookies
    );

  return cookies?.[sessionCookieName(request)];
};

/**
 * Resolves a bearer token.
 *
 * @param {string} header - The Authorization header
 * @param {Services} services - The service layer
 * @returns {Promise<Auth>} The token's caller
 * @throws {VespiaryError} `E_UNAUTHENTICATED` for a
 * malformed header or an invalid token: never downgraded to anonymous
 */
const bearerAuth = async (header, services) => {
  const match = BEARER.exec(header);

  if (!match?.[1]) {
    throw unauthenticated('malformed Authorization header');
  }

  const token = await services.tokens.verify(match[1]);

  if (!token) {
    throw unauthenticated(TOKEN_REFUSED);
  }

  return authOfToken(token);
};

/**
 * Resolves a passkey session cookie.
 *
 * @param {string} sessionId - The session id from the cookie
 * @param {Pick<AuthDeps, 'services' | 'sessionTtlMs'>} deps
 * - The service layer and the session lifetime
 * @returns {Promise<Auth | null>} The caller, as its person's roles make it,
 * or null for an unknown or expired session
 */
const sessionAuth = async (sessionId, deps) => {
  const ttlMs = await deps.sessionTtlMs();
  const session = await deps.services.webSessions.verify(sessionId, { ttlMs });

  if (!session) {
    return null;
  }

  const { confirmationMinutes } = await deps.services.settings.get('dashboard');

  return authOfSession(session, confirmationMinutes);
};

/**
 * Whether what a request sent is the key it should have.
 *
 * @param {unknown} given - The header or query value
 * @param {string} expected - The key
 * @returns {boolean} True when they are the same
 */
export const matchesKey = (given, expected) => {
  const sent = Buffer.from(typeof given === 'string' ? given : '');
  const wanted = Buffer.from(expected);

  return sent.length === wanted.length && timingSafeEqual(sent, wanted);
};

/**
 * Whether a request with a session cookie comes from the dashboard's own
 * page: it sends the page's key. A route the browser loads by itself names in
 * `config.sessionProof` what will do instead: `view`, the key in its address
 * that only such reads take, or `cookie`, for what gives nothing away or asks
 * for the key itself.
 *
 * @param {FastifyRequest} request - The request
 * @param {string} sessionId - The raw session id from its cookie
 * @param {Services} services - The service layer
 * @returns {boolean} True when the cookie may count
 */
const fromOwnPage = (request, sessionId, services) => {
  const { sessionProof } = request.routeOptions.config;

  if (sessionProof === 'cookie') {
    return true;
  }

  const { key, view } = services.webSessions.browserKeys(sessionId);
  const { query } = /** @type {{ query?: { view?: unknown } }} */ (request);

  return (
    matchesKey(request.headers[PAGE_KEY_HEADER], key) ||
    (sessionProof === 'view' && matchesKey(query?.view, view))
  );
};

/**
 * Resolves who is calling. Unix socket → admin. `Authorization: Bearer` →
 * that token's role (an invalid bearer is rejected outright, never downgraded
 * to anonymous; a token OAuth issued works on `/mcp` only). Session cookie
 * with its page's key (`fromOwnPage`) → admin for an owner's passkey, else an
 * observer with its person's actions (`rights.mjs`). Otherwise null.
 *
 * @param {FastifyRequest} request - The request
 * @param {AuthDeps} deps - The service layer, whether the request came over
 * the unix socket, and the session lifetime
 * @returns {Promise<Auth | null>} The caller, or null when anonymous
 */
export const resolveAuth = async (request, deps) => {
  if (deps.isSocket) {
    return { role: 'admin', actor: 'cli', principal: 'cli', via: 'socket' };
  }

  const header = request.headers.authorization;

  // OAuth clients authenticate to the token and revocation endpoints with
  // HTTP Basic (client_secret_basic); those endpoints check it themselves.
  if (
    header !== undefined &&
    BASIC_AUTH_PREFIX.test(header) &&
    CLIENT_AUTH_PATHS.has(pathOf(request))
  ) {
    return null;
  }

  if (header !== undefined) {
    const auth = await bearerAuth(header, deps.services);

    // A token issued through OAuth was issued for the MCP server, its
    // audience: it opens nothing else (MCP authorization spec).
    if (
      auth.scope?.startsWith(OAUTH_SCOPE_PREFIX) &&
      pathOf(request) !== PATHS.resource
    ) {
      throw unauthenticated(
        'this token was issued to an MCP client and works on /mcp only'
      );
    }

    return auth;
  }

  const sessionId = sessionIdOf(request);

  return sessionId && fromOwnPage(request, sessionId, deps.services)
    ? sessionAuth(sessionId, deps)
    : null;
};

/**
 * Throws unless a request comes from an allowed origin: one of
 * `dashboard.origins`, or, when none are configured and the client is on
 * loopback, the request's own host.
 *
 * @param {FastifyRequest} request - The request
 * @param {string[]} allowedOrigins - The configured dashboard origins
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for a
 * missing or foreign origin
 */
export const assertAllowedOrigin = (request, allowedOrigins) => {
  const origin = request.headers.origin;

  if (!origin) {
    throw forbidden('missing Origin header');
  }

  if (allowedOrigins.length > 0) {
    if (!allowedOrigins.includes(origin)) {
      throw forbidden(`origin ${origin} is not allowed`);
    }

    return;
  }

  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    throw forbidden(
      'set dashboard.origins to use the dashboard from a non-loopback address'
    );
  }

  const own = `${request.protocol}://${request.headers.host ?? ''}`;

  if (origin !== own) {
    throw forbidden(`origin ${origin} does not match ${own}`);
  }
};

/**
 * Cookie-authenticated, state-changing requests must come from an allowed
 * origin. Defends against CSRF on top of SameSite=Strict.
 *
 * @param {FastifyRequest} request - The request
 * @param {string[]} allowedOrigins - The configured dashboard origins
 * @returns {void}
 */
export const assertSameOrigin = (request, allowedOrigins) => {
  if (!SAFE_METHODS.has(request.method)) {
    assertAllowedOrigin(request, allowedOrigins);
  }
};

/**
 * Why a caller's role was refused, for the 403.
 *
 * @param {Auth} auth - The caller
 * @returns {string} The message
 */
const roleRefusal = auth => {
  if (!isPerson(auth)) {
    return `role ${auth.role} cannot do this`;
  }

  return auth.via === 'web'
    ? `${auth.personName ?? 'this person'} is not an owner, and only owners can do this from the dashboard`
    : 'only owners can do this, and this token may not do everything an owner can';
};

/**
 * Throws for somebody in no group, whose session and tokens still say who they
 * are but open nothing.
 *
 * @param {Auth} auth - The caller
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
export const assertInGroup = auth => {
  if (isInNoGroup(auth)) {
    throw forbidden(
      `${auth.personName ?? 'this person'} is in no group, and may not even read`
    );
  }
};

/**
 * Fastify preHandler allowing the listed roles. `admin` is always allowed.
 *
 * @param {...Role} roles - The roles to allow besides admin
 * @returns {PreHandler} The preHandler
 */
export const requireRole = (...roles) => {
  const allowed = new Set([...roles, 'admin']);

  return async request => {
    const auth = authOf(request);

    assertInGroup(auth);

    if (!allowed.has(auth.role)) {
      throw forbidden(roleRefusal(auth));
    }
  };
};

/**
 * Fastify preHandler allowing the listed roles, as `requireRole` does, and
 * whoever acts as a person who may take `action`: what their roles or own
 * permissions allow in chat, they may do on the dashboard, and a token of
 * theirs that has it. They have it somewhere, so a route that changes
 * something of one project checks that project with `assertMayIn`.
 *
 * @param {Permission | Permission[]} action - The permission that lets somebody
 * in, or several of which one is enough
 * @param {...Role} roles - The roles to allow besides admin
 * @returns {PreHandler} The preHandler
 */
export const requireAction = (action, ...roles) => {
  const allowed = new Set([...roles, 'admin']);
  const wanted = [action].flat();

  return async request => {
    const auth = authOf(request);

    if (
      !allowed.has(auth.role) &&
      !wanted.some(permission => hasAction(auth, permission))
    ) {
      throw forbidden(refusal(auth, /** @type {Permission} */ (wanted[0])));
    }
  };
};

/**
 * Fastify preHandler for what belongs to no project: the listed roles, and
 * whoever acts as a person with the permission for every project.
 *
 * @param {Permission} permission - The permission that lets somebody in
 * @param {...Role} roles - The roles to allow besides admin
 * @returns {PreHandler} The preHandler
 */
export const requireEverywhere = (permission, ...roles) => {
  const allowed = new Set([...roles, 'admin']);

  return async request => {
    const auth = authOf(request);

    if (!allowed.has(auth.role) && !holdsEverywhere(auth, permission)) {
      throw forbidden(refusal(auth, permission));
    }
  };
};

/**
 * Fastify preHandler allowing the read roles.
 *
 * @returns {PreHandler} The preHandler
 */
export const requireRead = () => requireRole(...READ_ROLES);

/**
 * Fastify preHandler allowing the read roles, but not a person who is limited
 * to some projects, nor their tokens: for reads that cover every
 * project and cannot be cut to some, such as the board, the orchestrators
 * and the brief, which may mention any of them.
 *
 * @returns {PreHandler} The preHandler
 */
export const requireWholeRead = () => {
  const read = requireRead();

  return async request => {
    await read(request);

    const { auth } = request;

    if (isProjectLimited(auth)) {
      throw forbidden(
        `${auth?.personName ?? 'this person'} is limited to some projects, and this covers all of them`
      );
    }
  };
};

/**
 * Fastify preHandler for what is a person's alone: their dashboard session,
 * whatever their role. Owners, tokens and the server's own command have no way
 * around it.
 *
 * @returns {PreHandler} The preHandler
 */
export const requireSelf = () => {
  const read = requireRead();

  return async request => {
    await read(request);

    if (request.auth?.via !== 'web' || !request.auth.personId) {
      throw forbidden(
        'only the person themselves can do this, signed in to the dashboard'
      );
    }
  };
};

/**
 * Fastify preHandler allowing admins only.
 *
 * @returns {PreHandler} The preHandler
 */
export const requireAdmin = () => requireRole('admin');

/**
 * Fastify preHandler for what only the CLI on the server does: whoever reaches
 * its socket has the server. No session or token may, an owner's neither.
 *
 * @returns {PreHandler} The preHandler
 */
export const requireServer = () => async request => {
  const auth = authOf(request);

  if (auth.via !== 'socket') {
    throw forbidden(
      'only the CLI on the server can do this: from here, the person links their chat account with a link code'
    );
  }
};

/**
 * Fastify preHandler allowing admins, and anybody signed in to the dashboard
 * for what is their own. A person's token is refused, though it acts as them:
 * whoever stole one should not learn of the others, nor end them.
 *
 * @returns {PreHandler} The preHandler
 */
export const requireInPerson = () => {
  const admin = requireAdmin();

  return async request => {
    const { auth } = request;

    if (auth) {
      assertInGroup(auth);
    }

    if (auth?.via === 'web' && auth.personId) {
      return;
    }

    if (auth && isPersonToken(auth) && auth.role !== 'admin') {
      throw forbidden(
        'no token can do this: do it in person, on the dashboard under Profile'
      );
    }

    return admin(request);
  };
};

/**
 * The job a job-scoped agent token belongs to (`job:<id>`).
 *
 * @param {Auth} auth - The caller
 * @returns {string | null} The job id, or null for an unscoped caller
 */
export const scopedJob = auth =>
  auth.scope?.startsWith('job:') ? auth.scope.slice(4) : null;

/**
 * Resolves the job an agent acts for. A job-scoped token may only name its
 * own job.
 *
 * @param {Auth} auth - The caller
 * @param {string | null | undefined} requested - The job the caller named
 * @returns {string | null} The job id, or null when there is none
 * @throws {VespiaryError} `E_FORBIDDEN` when a
 * scoped token names another job
 */
export const jobFor = (auth, requested) => {
  const scoped = scopedJob(auth);

  if (scoped && requested && requested !== scoped) {
    throw forbidden(`this token belongs to job ${scoped}`);
  }

  return requested ?? scoped;
};

/**
 * Who posted a request, as stored in its `accountRef`: the token, so the
 * requests of one token stay together. An OAuth client's token is replaced
 * on every refresh, so its requests stay together under the client.
 *
 * @param {Auth} auth - The caller
 * @returns {string} The token reference, or the actor label without a token
 */
export const callerRef = auth => {
  if (auth.role === 'runner') {
    return `runner:${auth.scope ?? 'unscoped'}#${auth.tokenId ?? auth.actor}`;
  }

  if (auth.scope?.startsWith(OAUTH_SCOPE_PREFIX)) {
    return auth.scope;
  }

  return auth.tokenId ? `token:${auth.tokenId}` : auth.actor;
};

/**
 * Whether a caller sees only what it made itself: a job's agent, or a remote
 * runner session. Both are the callers most exposed to prompt injection.
 *
 * @param {Auth} auth - The caller
 * @returns {boolean} True for `agent` and `runner` tokens
 */
export const isScopedRole = auth =>
  auth.role === 'agent' || auth.role === 'runner';

/**
 * Throws unless the caller may read job `id`: read roles may read any job, an
 * agent token only its own.
 *
 * @param {Auth} auth - The caller
 * @param {string} id - The job id
 * @returns {void}
 */
export const assertCanReadJob = (auth, id) => {
  if (auth.role === 'agent' && scopedJob(auth) !== id) {
    throw forbidden('an agent token reads only its own job');
  }
};

/**
 * Read roles, plus an agent token on the routes of its own job (`:id`).
 *
 * @returns {PreHandler} The preHandler
 */
export const requireReadOrOwnJob = () => {
  const read = requireRead();

  return async request => {
    const { auth } = request;

    if (auth?.role !== 'agent') {
      return read(request);
    }

    const { id = '' } = /** @type {{ id?: string }} */ (request.params);

    assertCanReadJob(auth, id);
  };
};

/**
 * A request as a caller reads it. Which chat, session and account it came from
 * is for owners, whoever answers it and whoever sent it.
 *
 * @template {{ personId?: string | null, sessionId?: string | null, accountRef?: string | null }} T
 * @param {Auth} auth - The caller
 * @param {T} request - The request
 * @returns {T} The request for this caller
 */
export const requestView = (auth, request) => {
  const reader = dmKnownBy(auth);

  if (
    reader === undefined ||
    (reader !== null && request.personId === reader) ||
    request.accountRef === callerRef(auth)
  ) {
    return request;
  }

  return withoutChatIdentities({
    ...request,
    sessionId: null,
    accountRef: null,
  });
};

/**
 * What a caller reads: all of it for an owner, else without the chat accounts
 * of people.
 *
 * @template T
 * @param {Pick<Auth, 'role'>} auth - The caller
 * @param {T} value - JSON data
 * @returns {T} The data as the caller may read it
 */
export const readableBy = (auth, value) =>
  auth.role === 'admin' ? value : withoutChatIdentities(value);

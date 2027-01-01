import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';

import { ERROR_STATUS } from '#core/constants.mjs';
import { forbidden } from '#core/errors.mjs';
import { asCaller } from '#services/people-basics.mjs';
import { CommitUnknown } from '#store/errors.mjs';
import { cachePage, readForPage } from '#store/page-reads.mjs';

import { assertSameOrigin, resolveAuth } from './auth/guard.mjs';
import { accessUnchanged } from './auth/scope/stream-access.mjs';
import { readScope } from './auth/scope/visibility.mjs';
import { dashboardSessionTtlMs } from './auth/session-lifetime.mjs';
import { callerOnRoute } from './auth/token-boxes.mjs';
import {
  CACHED_GETS,
  CONTENT_SECURITY_POLICY,
  IN_LINE_GETS,
  RATE_LIMIT,
  RETRY_AFTER_SEC,
  SAFE_METHODS,
} from './constants.mjs';
import { toErrorResponse } from './errors.mjs';
import { registerInProgress } from './in-progress.mjs';
import { registerTokenVisits } from './token-visits.mjs';

/**
 * @import {
 *   FastifyInstance,
 *   FastifyReply,
 *   FastifyRequest,
 *   preParsingAsyncHookHandler,
 * } from 'fastify'
 */
/** @import { Socket } from 'node:net' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Unix socket requests skip the rate limit: they are the local CLI.
 *
 * @param {FastifyRequest} request - The request
 * @returns {boolean} True for a unix socket request
 */
const fromSocket = request => request.isSocket;

/**
 * The rate limit bucket of a request. Socket requests have no IP (and are
 * allow-listed anyway); the default generator would crash on them.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The client IP, or a fixed key for the socket
 */
const rateLimitKey = request => (request.isSocket ? 'unix-socket' : request.ip);

/**
 * Registers the security plugins: helmet with a strict CSP, cookies, and the
 * per-client rate limit that unix socket requests skip.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {(socket: Socket) => boolean} isSocket - Whether a connection came
 * in over the unix socket
 * @returns {Promise<void>}
 */
export const registerSecurity = async (app, isSocket) => {
  await app.register(fastifyHelmet, {
    global: true,
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    crossOriginEmbedderPolicy: false,
    hsts: false,
  });
  await app.register(fastifyCookie);

  // Must run before the rate limiter's own onRequest hook, whose allowList
  // reads it.
  app.addHook('onRequest', async request => {
    request.isSocket = isSocket(request.raw.socket);
  });

  await app.register(fastifyRateLimit, {
    global: true,
    ...RATE_LIMIT,
    allowList: fromSocket,
    keyGenerator: rateLimitKey,
  });
};

/**
 * Runs each route's `preHandler`, the check of who may call it, before the
 * request's body is read, so nobody a route refuses makes the daemon hold a
 * body. The check stays after the rate limit, which counts refused calls too.
 *
 * @param {FastifyInstance} app - The Fastify instance, without routes yet
 * @returns {void}
 */
export const registerGuards = app => {
  app.addHook('onRoute', route => {
    const { preHandler = [], preParsing = [] } = route;

    route.preParsing = /** @type {preParsingAsyncHookHandler[]} */ (
      [preHandler, preParsing].flat()
    );
    route.preHandler = [];
  });
};

/**
 * Refuses a change whose caller's access ended while its body arrived, and
 * hands the check to whatever the request writes after that.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext['services']} services - The service layer
 * @returns {void}
 */
const registerCallerCheck = (app, services) => {
  /** @type {WeakMap<FastifyRequest, () => Promise<void>>} */
  const checks = new WeakMap();

  // The body may take minutes to arrive. The route guards already moved to
  // `preParsing` (`registerGuards`), so this is what runs after it.
  app.addHook('preHandler', async (request, reply) => {
    const { auth, method } = request;

    // A node is no person, and its routes check its token where they write.
    if (!auth || auth.role === 'node' || SAFE_METHODS.has(method)) {
      return;
    }

    const scope = await readScope(services, auth);

    /** Throws once the caller's access is not what let the request in. */
    const check = async () => {
      // Work that goes on after the answer is no longer the caller's.
      if (reply.raw.writableEnded) {
        return;
      }

      const unchanged = await accessUnchanged(services, auth, scope);

      if (!unchanged) {
        throw forbidden('your access changed during this request, try again');
      }
    };

    await check();
    checks.set(request, check);
  });

  // Takes a callback: what `done` goes on to run is what reads the check.
  app.addHook('preHandler', (request, _reply, done) => {
    const check = checks.get(request);

    if (check) {
      asCaller(check, done);
    } else {
      done();
    }
  });
};

/**
 * Counts a token's visits, then gives a narrowed one the permissions of the
 * switches its route is tagged with, and refuses it a route none of them opens,
 * before the route's guard. In this order, so that a refusal is a visit.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext['services']} services - The service layer
 * @returns {void}
 */
const registerTokenBoxes = (app, services) => {
  registerTokenVisits(app, services);
  app.addHook('onRequest', async request => {
    if (request.auth?.boxes) {
      request.auth = callerOnRoute(
        request.auth,
        request.method,
        request.routeOptions.url
      );
    }
  });
};

/**
 * Registers the hooks every request goes through: who is calling, the
 * same-origin check for dashboard sessions, a narrowed token's switches, the
 * cap on what a caller has under way, the check that a change's caller
 * still has that access once the body is read, and the access log.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext['services']} services - The service layer
 * @returns {void}
 */
export const registerRequestHooks = (app, services) => {
  /**
   * Read the session lifetime under the current dashboard policy.
   * @returns {Promise<number>} Lifetime in milliseconds.
   */
  const sessionTtlMs = () => dashboardSessionTtlMs(services.settings);

  // Takes a callback, as below. First, so who is calling is read there too.
  app.addHook('onRequest', (request, reply, done) => {
    const { url = '' } = request.routeOptions;

    if (request.method !== 'GET' || IN_LINE_GETS.has(url)) {
      done();
      return;
    }

    readForPage(end => {
      reply.raw.once('close', end);
      done();
    });
  });

  app.addHook('onRequest', async (request, reply) => {
    const auth = await resolveAuth(request, {
      services,
      isSocket: request.isSocket,
      sessionTtlMs,
    });

    request.auth = auth;
    // It has done its work, and the route's own query does not know it.
    if (request.routeOptions.config.sessionProof === 'view') {
      delete (/** @type {{ view?: string }} */ (request.query).view);
    }
    if (auth) {
      reply.header('cache-control', 'no-store');
      // Hijacked replies, such as MCP's, skip the headers above.
      reply.raw.setHeader('cache-control', 'no-store');
    }

    if (auth?.via === 'web') {
      const dashboard = await services.settings.get('dashboard');

      assertSameOrigin(request, dashboard.origins);

      // A browser only shows what it gets. A program may act on it. A followed
      // file is a stream, which would ask once whether others wrote.
      if (
        request.method === 'GET' &&
        !(/** @type {{ follow?: string }} */ (request.query).follow) &&
        CACHED_GETS.has(request.routeOptions.url ?? '')
      ) {
        cachePage();
      }
    }
  });

  // Before the caller check, which reads the database.
  registerInProgress(app);
  registerTokenBoxes(app, services);
  registerCallerCheck(app, services);

  app.addHook('onResponse', async (request, reply) => {
    const entry = {
      method: request.method,
      url: request.routeOptions.url ?? '(unmatched)',
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
      via: request.auth?.via ?? 'anonymous',
    };

    if (
      reply.statusCode >= 500 &&
      reply.statusCode !== ERROR_STATUS.E_UNAVAILABLE
    ) {
      request.log.warn(entry, 'request failed');
    } else {
      request.log.debug(entry, 'request');
    }
  });
};

/**
 * Sends errors in the API's `{ error }` shape, logging the unexpected ones.
 * What is only unavailable for now is no fault: the caller may ask again.
 *
 * @param {unknown} error - The thrown value
 * @param {FastifyRequest} request - The failed request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The sent reply
 */
const handleError = async (error, request, reply) => {
  const { status, body } = toErrorResponse(error);

  if (status === ERROR_STATUS.E_UNAVAILABLE) {
    request.log.info({ err: error }, 'not available now');

    // Programs repeat what has the header, but this change may be saved.
    if (!(error instanceof CommitUnknown)) {
      reply.header('retry-after', RETRY_AFTER_SEC);
    }
  } else if (status >= 500) {
    request.log.error({ err: error }, 'unhandled error');
  }

  return reply.status(status).send(body);
};

/**
 * Answers unknown routes with E_NOT_FOUND.
 *
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The sent reply
 */
const handleNotFound = async (request, reply) =>
  reply.status(404).send({
    error: {
      code: 'E_NOT_FOUND',
      message: `no route for ${request.method} ${request.url.split('?')[0]}`,
    },
  });

/**
 * Registers the error and not-found handlers, and the unauthenticated health
 * and readiness probes.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @returns {void}
 */
export const registerProbes = (app, ctx) => {
  app.setErrorHandler(handleError);
  // Answered in onRequest, so no body is read. The rate limit adds itself to
  // routes only, so it is named here. Fastify's types leave this hook out.
  const onRequest = [app.rateLimit(), handleNotFound];

  app.setNotFoundHandler(/** @type {object} */ ({ onRequest }), handleNotFound);

  app.get('/healthz', async () => ({ ok: true }));

  // Unauthenticated: the store's error (hosts, database and role names) goes
  // to the log, never to the caller.
  app.get('/readyz', async (request, reply) => {
    try {
      await ctx.services.health.ping();

      return { ok: true, leader: ctx.isLeader() };
    } catch (error) {
      request.log.warn({ err: error }, 'readiness check failed');
      reply.status(ERROR_STATUS.E_UNAVAILABLE);

      return { ok: false, error: 'E_UNAVAILABLE' };
    }
  });
};

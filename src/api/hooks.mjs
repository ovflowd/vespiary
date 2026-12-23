import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';

import { ERROR_STATUS, HOUR_MS } from '#core/constants.mjs';

import { assertSameOrigin, resolveAuth } from './auth/guard.mjs';
import {
  CONTENT_SECURITY_POLICY,
  RATE_LIMIT,
  RETRY_AFTER_SEC,
} from './constants.mjs';
import { toErrorResponse } from './errors.mjs';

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
 * Registers the hooks every request goes through: who is calling, the
 * same-origin check for dashboard sessions, and the access log.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext['services']} services - The service layer
 * @returns {void}
 */
export const registerRequestHooks = (app, services) => {
  /**
   * How long a dashboard session lives.
   *
   * @returns {Promise<number>} The session lifetime in ms
   */
  const sessionTtlMs = async () => {
    const dashboard = await services.settings.get('dashboard');

    return dashboard.sessionTtlHours * HOUR_MS;
  };

  app.addHook('onRequest', async (request, reply) => {
    const auth = await resolveAuth(request, {
      services,
      isSocket: request.isSocket,
      sessionTtlMs,
    });

    request.auth = auth;
    if (auth) {
      reply.header('cache-control', 'no-store');
      // Hijacked replies, such as MCP's, skip the headers above.
      reply.raw.setHeader('cache-control', 'no-store');
    }

    if (auth?.via === 'web') {
      const dashboard = await services.settings.get('dashboard');

      assertSameOrigin(request, dashboard.origins);
    }
  });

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
    reply.header('retry-after', RETRY_AFTER_SEC);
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
  app.setNotFoundHandler(handleNotFound);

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

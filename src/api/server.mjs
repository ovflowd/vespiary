import { createServer } from 'node:http';

import Fastify, { LogController } from 'fastify';

import { VespiaryError } from '#core/errors.mjs';
import { formatHost } from '#core/net.mjs';

import { BODY_LIMIT } from './constants.mjs';
import {
  registerProbes,
  registerRequestHooks,
  registerSecurity,
} from './hooks.mjs';
import { registerCoreRoutes } from './routes/index.mjs';
import { createSocketServer } from './socket.mjs';

/** @import { FastifyBaseLogger, FastifyInstance } from 'fastify' */
/** @import { RequestListener, Server } from 'node:http' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { ApiServer, SseStream } from './types.d.ts' */

/**
 * Mounts the core routes and every module's routes.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {{ ctx: ModuleContext, modules: Module[], streams: Set<SseStream> }}
 * options - The module context, the modules and the open SSE streams
 * @returns {Promise<void>}
 */
const registerRoutes = async (app, { ctx, modules, streams }) => {
  await app.register(
    async api => {
      await registerCoreRoutes(api, { ...ctx, streams });

      for (const module of modules) {
        await module.routes?.(api, ctx);
      }
    },
    { prefix: '/api/v1' }
  );

  for (const module of modules) {
    await module.rootRoutes?.(app, ctx);
  }
};

/**
 * Listens on TCP, translating a taken port into a clear conflict.
 *
 * @param {FastifyInstance} app - The ready Fastify instance
 * @param {{ host: string, port: number }} listen - Where to listen
 * @returns {Promise<string>} The URL it listens on
 */
const listenTcp = async (app, { host, port }) => {
  try {
    await app.listen({ host, port });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EADDRINUSE') {
      throw error;
    }

    throw new VespiaryError(
      'E_CONFLICT',
      `${formatHost(host)}:${port} is already in use: stop what listens there or set listen.port`,
      { cause: error }
    );
  }

  const address = app.server.address();
  const bound = typeof address === 'object' && address ? address.port : port;

  return `http://${formatHost(host)}:${bound}`;
};

/**
 * Builds the Fastify app shared by the TCP listener and the unix socket.
 * Requests arriving over the socket are flagged `isSocket` and get the admin
 * role (that is how the local CLI authenticates).
 *
 * @param {{ ctx: ModuleContext, modules?: Module[] }} options - The module
 * context and the modules whose routes to mount
 * @returns {Promise<ApiServer>} The server, ready to listen
 */
export const createApiServer = async ({ ctx, modules = [] }) => {
  const { config, log } = ctx;

  /** @type {Set<SseStream>} */
  const streams = new Set();

  /** @type {RequestListener | undefined} */
  let handler;

  /**
   * Keeps Fastify's request handler, so the unix socket can share it.
   *
   * @param {RequestListener} requestHandler - Fastify's request handler
   * @returns {Server} The TCP server
   */
  const serverFactory = requestHandler => {
    handler = requestHandler;

    return createServer(requestHandler);
  };

  /**
   * Fastify's request handler, once the app was built.
   *
   * @returns {RequestListener} The handler
   */
  const sharedHandler = () => /** @type {RequestListener} */ (handler);

  const socket = createSocketServer({
    path: config.socket,
    handler: sharedHandler,
  });

  const app = Fastify({
    loggerInstance: /** @type {FastifyBaseLogger} */ (
      log.child({ component: 'http' })
    ),
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: BODY_LIMIT,
    trustProxy: config.listen.trustProxy,
    forceCloseConnections: true,
    return503OnClosing: true,
    serverFactory,
  });

  app.decorateRequest('auth', null);
  app.decorateRequest('isSocket', false);

  await registerSecurity(app, socket.isSocket);
  registerRequestHooks(app, ctx.services);
  registerProbes(app, ctx);
  await registerRoutes(app, { ctx, modules, streams });
  await app.ready();

  return {
    app,
    streams,

    /**
     * Listens on TCP, then on the unix socket.
     *
     * @returns {Promise<{ url: string, socket: string }>} Where it listens
     */
    async listen() {
      const url = await listenTcp(app, config.listen);

      await socket.listen();

      return { url, socket: config.socket };
    },

    /**
     * Ends the SSE streams, the unix socket and the TCP server.
     *
     * @returns {Promise<void>}
     */
    async close() {
      for (const stream of streams) {
        stream.close();
      }

      await socket.close();
      await app.close();
    },
  };
};

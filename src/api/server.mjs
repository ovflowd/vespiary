import { createServer } from 'node:http';
import { isIP } from 'node:net';

import Fastify, { LogController } from 'fastify';

import { VespiaryError } from '#core/errors.mjs';
import { formatHost } from '#core/net.mjs';

import { registerCompression } from './compression.mjs';
import { BODY_LIMIT, LIVE_PATH } from './constants.mjs';
import {
  registerGuards,
  registerProbes,
  registerRequestHooks,
  registerSecurity,
} from './hooks.mjs';
import { createLiveHub } from './live.mjs';
import { registerCoreRoutes } from './routes/index.mjs';
import { createSocketServer } from './socket.mjs';
import { refuseUpgrade } from './upgrade.mjs';

/**
 * @import {
 *   FastifyBaseLogger,
 *   FastifyInstance,
 *   FastifyListenOptions,
 *   RouteOptions,
 * } from 'fastify'
 */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { IncomingMessage, RequestListener, Server } from 'node:http' */
/** @import { Socket } from 'node:net' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ApiServer,
 *   LiveHub,
 *   RouteEntry,
 *   SseStream,
 *   UpgradeHandler,
 * } from './types.d.ts'
 */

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
      const messaging = modules.find(module => module.name === 'messaging');
      await registerCoreRoutes(api, {
        ...ctx,
        streams,
        messagingHub: messaging?.hub,
      });

      for (const module of modules) {
        await module.routes?.(api, { ...ctx, streams });
      }
    },
    { prefix: '/api/v1' }
  );

  for (const module of modules) {
    await module.rootRoutes?.(app, ctx);
  }
};

/**
 * The exact path a request names, without its query.
 *
 * @param {IncomingMessage} req - The request
 * @returns {string} The path
 */
const pathOf = req => req.url?.split('?', 1)[0] ?? '';

/**
 * Whether a request with an `Upgrade` header is one here. A satellite takes
 * only the ones it knows and answers the rest as plain requests.
 *
 * @param {ModuleContext['config']} config - The bootstrap configuration
 * @param {Map<string, UpgradeHandler>} upgrades - The handlers by exact path
 * @returns {(req: IncomingMessage) => boolean} The check, false to answer the
 * request normally
 */
const takesUpgrade = (config, upgrades) => req =>
  config.cluster.mode !== 'satellite' || upgrades.has(pathOf(req));

/**
 * Hands each upgrade to who registered its path, and refuses any other.
 *
 * @param {Map<string, UpgradeHandler>} upgrades - The handlers by exact path
 * @returns {UpgradeHandler} The server's `upgrade` listener
 */
const routeUpgrades = upgrades => (req, socket, head) => {
  // Node takes its own listener off with the upgrade, and an error nobody
  // listens for ends the daemon.
  socket.on('error', () => socket.destroy());

  const handle = upgrades.get(pathOf(req));

  if (handle) {
    handle(req, socket, head);
  } else {
    refuseUpgrade(socket, 404);
  }
};

/**
 * How a module lets one other machine in, over a unix socket of its own.
 *
 * @param {() => RequestListener} handler - Fastify's request handler
 * @param {Map<string, UpgradeHandler>} upgrades - The handlers by exact path
 * @returns {FastifyInstance['openEntrance']} Opens such a socket
 */
const entranceOpener = (handler, upgrades) => async (path, name) => {
  const machine = { name, onUpgrade: routeUpgrades(upgrades) };
  const entrance = createSocketServer({ path, handler, machine });

  await entrance.listen();

  return entrance;
};

/**
 * Accepts upgrades on the TCP listener: the dashboard's socket here, and what
 * a module adds to `app.upgrades`. The entrances of other machines take the
 * same.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {{ upgrades: Map<string, UpgradeHandler>, handler: () => RequestListener }}
 * server - The handlers by exact path, and Fastify's request handler
 * @returns {LiveHub} The dashboard's sockets
 */
const mountUpgrades = (app, ctx, { upgrades, handler }) => {
  const live = createLiveHub(app, ctx);

  app.decorate('upgrades', upgrades);
  app.decorate('openEntrance', entranceOpener(handler, upgrades));
  app.server.on('upgrade', routeUpgrades(upgrades));
  upgrades.set(LIVE_PATH, live.handleUpgrade);

  return live;
};

/**
 * Listens on TCP, translating a taken port into a clear conflict.
 *
 * @param {FastifyInstance} app - The ready Fastify instance
 * @param {Pick<BootstrapConfig['listen'], 'host' | 'port'>} listen - Where to listen
 * @returns {Promise<{ url: string, host: string, port: number }>} Where it
 * listens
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

  return { url: `http://${formatHost(host)}:${bound}`, host, port: bound };
};

/**
 * Listens on a socket systemd passed (vespiary.socket), which stays bound
 * while the daemon restarts. It can be on another address than the config
 * says when the unit was not regenerated after `listen` changed: the daemon
 * then serves where the socket is, and says so.
 *
 * @param {FastifyInstance} app - The ready Fastify instance
 * @param {Pick<BootstrapConfig['listen'], 'host' | 'port'>} listen - Where the config says to
 * listen
 * @param {number} fd - The inherited descriptor
 * @returns {Promise<{ url: string, host: string, port: number }>} Where it
 * listens
 */
const listenInherited = async (app, listen, fd) => {
  // Fastify hands these to net.Server#listen, which takes `fd` though its
  // types do not. Any host but `localhost`, which makes Fastify bind ::1 too.
  const options = /** @type {FastifyListenOptions} */ (
    /** @type {unknown} */ ({ fd, host: '' })
  );

  await app.listen(options);

  const address = app.server.address();

  if (typeof address !== 'object' || !address) {
    throw new VespiaryError(
      'E_INVALID',
      'the socket systemd passed is not a TCP socket: vespiary.socket needs a ListenStream= address and port'
    );
  }

  const moved =
    (listen.port !== 0 && address.port !== listen.port) ||
    (isIP(listen.host) !== 0 && address.address !== listen.host);

  if (moved) {
    app.log.warn(
      {
        socket: `${formatHost(address.address)}:${address.port}`,
        listen: `${formatHost(listen.host)}:${listen.port}`,
      },
      'vespiary.socket listens elsewhere than listen.host and listen.port: run vespiary install service again'
    );
  }

  return {
    url: `http://${formatHost(address.address)}:${address.port}`,
    host: address.address,
    port: address.port,
  };
};

/**
 * What is kept of a route: its methods, its path and the lines of the list
 * of sensitive actions it names.
 *
 * @param {RouteOptions} route - The route, as Fastify registers it
 * @returns {RouteEntry} The entry
 */
const routeEntry = ({ method, url, config }) => {
  const { sensitive } = /** @type {Pick<RouteEntry, 'sensitive'>} */ (
    config ?? {}
  );

  return { method: [method].flat(), url, ...(sensitive && { sensitive }) };
};

/**
 * Fastify keeps no list of its routes. Tests read this one to call every
 * route, and the API reference's tests check its operations against it.
 *
 * @param {FastifyInstance} app - The app, before its routes are mounted
 * @returns {RouteEntry[]} The list, filled as routes are registered
 */
const listRoutes = app => {
  /** @type {RouteEntry[]} */
  const routes = [];
  app.addHook('onRoute', route => {
    routes.push(routeEntry(route));
  });

  return routes;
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

  /** @type {Map<string, UpgradeHandler>} */
  const upgrades = new Map();

  const shouldUpgradeCallback = takesUpgrade(config, upgrades);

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

    return createServer({ shouldUpgradeCallback }, requestHandler);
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

  const live = mountUpgrades(app, ctx, { upgrades, handler: sharedHandler });

  const routes = listRoutes(app);

  registerGuards(app);
  await registerSecurity(app, socket.isSocket);
  registerRequestHooks(app, ctx.services);
  registerCompression(app);
  registerProbes(app, ctx);
  await registerRoutes(app, { ctx, modules, streams });
  await app.ready();

  return {
    app,
    streams,
    routes,

    /**
     * Listens on TCP (on the inherited socket when systemd passed one), then
     * on the unix socket.
     *
     * @param {{ fd?: number }} [options] - A listening socket systemd passed
     * @returns {Promise<{ url: string, host: string, port: number, socket: string }>}
     * Where it listens
     */
    async listen(options = {}) {
      const tcp = await (options.fd === undefined
        ? listenTcp(app, config.listen)
        : listenInherited(app, config.listen, options.fd));

      await socket.listen();

      return { ...tcp, socket: config.socket };
    },

    /**
     * Ends the streams, the dashboard's sockets, the unix socket and the TCP
     * server.
     *
     * @returns {Promise<void>}
     */
    async close() {
      for (const stream of streams) {
        stream.close();
      }

      live.close();
      await socket.close();
      await app.close();
    },
  };
};

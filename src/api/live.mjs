import { WebSocketServer } from 'ws';
import { z } from 'zod';

import { parseFrame } from '#cluster/tunnel/protocol.mjs';
import { forbidden, notFound } from '#core/errors.mjs';
import { every } from '#core/schedule.mjs';

import { authOf } from './auth/caller.mjs';
import { assertAllowedOrigin, assertInGroup } from './auth/guard.mjs';
import { revocationKeys } from './auth/rights.mjs';
import {
  LIVE_FRAME_MAX,
  LIVE_KEY_PROTOCOL,
  LIVE_MAX_SOCKETS,
  LIVE_MAX_STREAMS,
  LIVE_MISSED_PONGS,
  LIVE_PATH,
  LIVE_PROTOCOL,
  LIVE_WINDOW_BYTES,
  PAGE_KEY_HEADER,
  SSE_KEEPALIVE_MS,
} from './constants.mjs';
import { toErrorResponse } from './errors.mjs';
import { answered, drop, finish, outputOf, ping } from './live-queue.mjs';
import { mountRoutes } from './mount-routes.mjs';
import { liveCall } from './sse.mjs';
import { forwardedHeaders, refuseUpgrade } from './upgrade.mjs';

/**
 * @import {
 *   FastifyInstance,
 *   FastifyReply,
 *   FastifyRequest,
 *   LightMyRequestResponse,
 * } from 'fastify'
 */
/** @import { IncomingMessage } from 'node:http' */
/** @import { Socket } from 'node:net' */
/** @import { Logger } from 'pino' */
/** @import { RawData, WebSocket } from 'ws' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   Auth,
 *   LiveCall,
 *   LiveChannel,
 *   LiveConnection,
 *   LiveHub,
 *   RouteContext,
 * } from './types.d.ts'
 */

/** @typedef {{ url: string, headers: Record<string, string>, remoteAddress: string }} PageRequest */

/**
 * @typedef {object} HubState
 * @property {ModuleContext} ctx - The module context
 * @property {Logger} log - The hub's log
 * @property {(call: LiveCall, request: PageRequest) => Promise<LightMyRequestResponse>} run
 * - Runs a route as the page would
 * @property {WebSocketServer} wss - Speaks the protocol
 * @property {Set<LiveConnection>} connections - The open sockets
 * @property {Set<Socket>} sockets - Their connections, and those still being
 * let in
 * @property {boolean} stopped - Whether the daemon shuts down
 */

/**
 * Close codes. `accessChanged` says that the page's session ended or its
 * person was changed, even if only renamed: the page may still be signed in,
 * and opens the socket again when it is.
 */
const CLOSE = Object.freeze({
  shutdown: 1001,
  failed: 1011,
  accessChanged: 4001,
  badFrame: 4002,
});

/**
 * The upgrade's headers a route needs to see the same caller, host and
 * protocol as over HTTP. A bearer token is passed on to be refused.
 */
const FORWARDED = [
  'authorization',
  'cookie',
  'host',
  'origin',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  PAGE_KEY_HEADER,
];

/**
 * @param {Set<string>} offered - The subprotocols a page offers
 * @returns {string | false} The one answered: never the one with its key
 */
const answeredProtocol = offered => offered.has(LIVE_PROTOCOL) && LIVE_PROTOCOL;

/**
 * The upgrade's headers its streams' requests carry. A browser sets no header
 * on a WebSocket, so a page offers its key as a subprotocol.
 *
 * @param {IncomingMessage} req - The upgrade request
 * @returns {Record<string, string>} The headers
 */
const pageHeaders = req => {
  const headers = forwardedHeaders(req, FORWARDED);
  const offered = req.headers['sec-websocket-protocol']
    ?.split(',')
    .map(protocol => protocol.trim())
    .find(protocol => protocol.startsWith(LIVE_KEY_PROTOCOL));

  if (offered) {
    headers[PAGE_KEY_HEADER] = offered.slice(LIVE_KEY_PROTOCOL.length);
  }

  return headers;
};

/**
 * The routes a page may open, and no other. Ids are plain words, so no path
 * here can turn into another one on its way to the router.
 */
const STREAM_PATH =
  /^\/(?:events|audit\/stream|orchestrators\/[\w-]+\/pane\/stream|jobs\/[\w-]+\/(?:log|output|setup))$/;

const streamId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** What a page may send: open a stream, or stop one. */
const pageFrame = z.union([
  z.strictObject({
    id: streamId,
    get: z.string(),
    last: z
      .string()
      .regex(/^\w{1,100}$/)
      .optional(),
  }),
  z.strictObject({ id: streamId, close: z.literal(true) }),
]);

/**
 * Whether a path below `/api/v1` is a live stream. A job's files are one only
 * when followed.
 *
 * @param {string} get - The path, with its query
 * @returns {boolean} True when a page may open it
 */
const isStream = get => {
  // At the first one only, as the router does: a second belongs to a value.
  const [path = ''] = get.split('?', 1);

  return (
    STREAM_PATH.test(path) &&
    // The router reads nothing after it.
    !get.includes('#') &&
    (!path.startsWith('/jobs/') ||
      new URLSearchParams(get.slice(path.length)).get('follow') === '1')
  );
};

/**
 * Opens a stream: its route runs as the page's own request would, with the
 * same sign-in, role and project checks, validation and rate limit.
 *
 * @param {HubState} state - The hub
 * @param {LiveConnection} conn - The connection
 * @param {{ id: number, get: string, last?: string }} frame - The route, and
 * the last event id the page has
 * @returns {Promise<void>}
 */
const openStream = async (state, conn, { id, get, last }) => {
  /** @type {LiveChannel} */
  const channel = { id, queue: [], waiting: 0, opened: false, done: false };
  /** @type {LiveCall} */
  const call = { output: outputOf(conn, channel) };

  conn.channels.set(id, channel);
  conn.opening += 1;

  try {
    if (!isStream(get)) {
      throw notFound('this is no live stream');
    }

    const response = await state.run(call, {
      url: `/api/v1${get}`,
      headers: {
        ...conn.headers,
        ...(last === undefined ? {} : { 'last-event-id': last }),
      },
      remoteAddress: conn.ip,
    });

    if (!channel.opened && !channel.done) {
      const { error } = response.json();

      finish(conn, channel, { status: response.statusCode, error });
    }
  } catch (error) {
    const { status, body } = toErrorResponse(error);

    if (status >= 500) {
      state.log.warn({ err: error }, 'opening a live stream failed');
    }

    if (!channel.done) {
      finish(conn, channel, { status, error: body.error });
    }
  } finally {
    // Timers the route started keep this context: none may open a stream.
    call.output = undefined;
    conn.opening -= 1;
  }
};

/**
 * Ends a socket and its streams at once. There is no closing handshake: a
 * page that does not answer would hold the connection, and one signed out
 * would still get what was on its way. What the page sent is still read: the
 * system resets a connection closed before that, and the page may then not see
 * the code.
 *
 * @param {HubState} state - The hub
 * @param {LiveConnection} conn - The connection
 * @param {number} [code] - The close code
 * @returns {void}
 */
const endConnection = (state, conn, code) => {
  if (!conn.open) {
    return;
  }

  conn.open = false;
  state.connections.delete(conn);
  conn.release();

  for (const channel of conn.channels.values()) {
    channel.done = true;
    channel.close?.();
  }

  conn.channels.clear();
  conn.ws.close(code);
  setImmediate(() => conn.ws.terminate());
};

/**
 * Handles a frame of the page. Anything but the two it may send ends the
 * socket, as do too many streams, counting those closed while their route
 * still runs. Ids only grow, so what is still on its way for a closed stream
 * never looks like another's.
 *
 * @param {HubState} state - The hub
 * @param {LiveConnection} conn - The connection
 * @param {{ data: RawData, isBinary: boolean }} message - The message
 * @returns {void}
 */
const onMessage = (state, conn, { data, isBinary }) => {
  if (!conn.open) {
    return;
  }

  const frame = parseFrame(pageFrame, data, isBinary);

  if (frame && 'close' in frame) {
    const channel = conn.channels.get(frame.id);

    if (channel) {
      drop(conn, channel);
    }

    return;
  }

  if (
    !frame ||
    frame.id <= conn.lastId ||
    Math.max(conn.channels.size, conn.opening) >= LIVE_MAX_STREAMS
  ) {
    endConnection(state, conn, CLOSE.badFrame);

    return;
  }

  conn.lastId = frame.id;
  void openStream(state, conn, frame);
};

/**
 * Wires a freshly upgraded socket. It ends at once when its session is
 * revoked, and every `SSE_KEEPALIVE_MS` the session is read again: it can
 * expire, or be revoked on another member of the cluster.
 *
 * @param {HubState} state - The hub
 * @param {WebSocket} ws - The socket
 * @param {{ auth: Auth, headers: Record<string, string>, ip: string }} page
 * - Who opened it, and what its streams' requests carry
 * @returns {void}
 */
const attach = (state, ws, { auth, headers, ip }) => {
  const { events, services } = state.ctx;
  const sessionHash = auth.sessionHash ?? '';
  const keys = revocationKeys(auth);
  const unsubscribe = events.onRevocation(key => {
    if (keys.has(key)) {
      endConnection(state, conn, CLOSE.accessChanged);
    }
  });
  const heartbeat = every(
    SSE_KEEPALIVE_MS,
    async () => {
      const session = await services.webSessions.lookup(sessionHash);

      if (!session) {
        endConnection(state, conn, CLOSE.accessChanged);
      } else if (conn.missed >= LIVE_MISSED_PONGS) {
        endConnection(state, conn);
      } else {
        conn.missed += 1;
        ping(conn);
        // Pages never see a ping, and need to know that they are connected.
        ws.send('{}');
      }
    },
    error => {
      state.log.warn({ err: error }, 'live socket check failed');
      endConnection(state, conn, CLOSE.failed);
    }
  );

  /** @type {LiveConnection} */
  const conn = {
    ws,
    headers,
    ip,
    sessionHash,
    channels: new Map(),
    lastId: 0,
    opening: 0,
    waiting: 0,
    sent: 0,
    read: 0,
    window: LIVE_WINDOW_BYTES.min,
    pings: [],
    missed: 0,
    open: true,
    /** Stops watching the session. */
    release() {
      unsubscribe();
      clearInterval(heartbeat);
    },
  };

  state.connections.add(conn);
  ws.on('message', (data, isBinary) =>
    onMessage(state, conn, { data, isBinary })
  );
  ws.on('pong', data => answered(conn, String(data)));
  ws.on('error', error => {
    state.log.debug({ err: error }, 'live socket error');
    endConnection(state, conn);
  });
  ws.on('close', () => endConnection(state, conn));
};

/**
 * Opens a page's socket once `GET /live` lets it in.
 *
 * @param {HubState} state - The hub
 * @param {{ req: IncomingMessage, socket: Socket, head: Buffer }} link - The
 * upgrade request, its connection and the bytes read past its headers
 * @returns {Promise<void>}
 */
const upgrade = async (state, { req, socket, head }) => {
  const ip = req.socket.remoteAddress;

  // Without an address inject would take the caller for a local one.
  if (state.stopped || !ip) {
    socket.destroy();

    return;
  }

  state.sockets.add(socket);
  socket.once('close', () => state.sockets.delete(socket));

  const headers = pageHeaders(req);
  /** @type {LiveCall} */
  const call = {};

  try {
    const response = await state.run(call, {
      url: LIVE_PATH,
      headers,
      remoteAddress: ip,
    });
    const { auth } = call;

    if (!auth) {
      refuseUpgrade(socket, response.statusCode);

      return;
    }

    const open = [...state.connections].filter(
      conn => conn.sessionHash === auth.sessionHash
    );

    if (open.length >= LIVE_MAX_SOCKETS) {
      refuseUpgrade(socket, 429);

      return;
    }

    state.wss.handleUpgrade(req, socket, head, ws =>
      attach(state, ws, { auth, headers, ip })
    );
  } catch (error) {
    state.log.debug({ err: error }, 'live socket refused');
    refuseUpgrade(socket, 503);
  }
};

/**
 * The live streams of the dashboard over one WebSocket per tab: browsers open
 * only six connections per host over plain HTTP, and each stream held one.
 * There is no second API: a page names a stream route, and the daemon runs it
 * as that page.
 *
 * @param {FastifyInstance} app - The API
 * @param {ModuleContext} ctx - The module context
 * @returns {LiveHub} The hub
 */
export const createLiveHub = (app, ctx) => {
  /** @type {HubState} */
  const state = {
    ctx,
    log: ctx.log.child({ component: 'live' }),
    wss: new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: LIVE_FRAME_MAX,
      perMessageDeflate: false,
      handleProtocols: answeredProtocol,
    }),
    connections: new Set(),
    sockets: new Set(),
    stopped: false,

    /**
     * Runs a route, which finds in `liveCall` what it runs for.
     *
     * @param {LiveCall} call - What it runs for
     * @param {PageRequest} request - The request
     * @returns {Promise<LightMyRequestResponse>} Its answer
     */
    run: (call, request) =>
      liveCall.run(call, async () => {
        // inject starts once awaited, which has to happen in here.
        const response = await app.inject(request);

        return response;
      }),
  };

  return {
    /**
     * Takes an upgrade of `LIVE_PATH`.
     *
     * @param {IncomingMessage} req - The upgrade request
     * @param {Socket} socket - The raw connection
     * @param {Buffer} head - Bytes read past the headers
     * @returns {void}
     */
    handleUpgrade: (req, socket, head) =>
      void upgrade(state, { req, socket, head }),

    /**
     * Ends every socket, also those still being let in: the server waits for
     * each connection before it closes.
     *
     * @returns {void}
     */
    close() {
      state.stopped = true;

      for (const conn of state.connections) {
        endConnection(state, conn, CLOSE.shutdown);
      }

      for (const socket of state.sockets) {
        socket.destroy();
      }
    },
  };
};

/**
 * Lets a dashboard page open the socket: only with a signed-in session, and
 * only from the dashboard's own origin. Browsers let any site open a
 * WebSocket, with the cookies of the one it opens.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The upgrade, or a plain request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} An empty answer
 */
const admitPage = async (ctx, request, reply) => {
  const auth = authOf(request);

  if (auth.via !== 'web') {
    throw forbidden('only a signed-in dashboard page opens the live socket');
  }

  assertInGroup(auth);

  const dashboard = await ctx.services.settings.get('dashboard');

  assertAllowedOrigin(request, dashboard.origins);

  const call = liveCall.getStore();

  if (call) {
    call.auth = auth;
  }

  return reply.status(204).send();
};

/**
 * The check a page passes before its socket opens.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerLiveRoute = async (app, ctx) => {
  mountRoutes(app, ctx, [{ method: 'GET', url: '/live', handler: admitPage }]);
};

import { WebSocketServer } from 'ws';

import { createFailureThrottle } from '#api/auth/throttle.mjs';
import { conflict, isVespiaryError, unavailable } from '#core/errors.mjs';

import {
  STALE_AFTER_MS,
  TUNNEL_HELLO_MS,
  TUNNEL_MAX_IN_FLIGHT,
  TUNNEL_NODE_FRAME_MAX,
  TUNNEL_PATH,
  TUNNEL_PING_MS,
  TUNNEL_PRIMARY_FRAME_MAX,
} from './constants.mjs';
import {
  authenticateTunnel,
  refuseUpgrade,
  tunnelStillValid,
} from './tunnel-auth.mjs';
import { createCallBook } from './tunnel-calls.mjs';
import {
  BASE_TUNNEL_OPS,
  errorResponse,
  nodeFrame,
  parseFrame,
} from './tunnel-protocol.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */
/** @import { Logger } from 'pino' */
/** @import { WebSocket } from 'ws' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   CallBook,
 *   NodeTunnel,
 *   TunnelHub,
 *   TunnelHubOptions,
 *   TunnelInfo,
 *   TunnelOp,
 *   TunnelPeer,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} HubState
 * @property {ModuleContext} ctx - The module context
 * @property {Logger} log - The hub's log
 * @property {TunnelHubOptions['inject']} inject - Runs an API request
 * @property {Map<string, NodeTunnel>} tunnels - The open tunnel of each node
 * @property {Map<string, ClosedTunnel>} closed - The last session of each
 * node whose tunnel dropped, with what it announced
 * @property {CallBook} calls - The primary's calls waiting on nodes
 * @property {number} pingMs - The ping interval, told to nodes
 * @property {number} helloMs - How long a tunnel may take to say hello
 */

/**
 * @typedef {object} ClosedTunnel
 * @property {string} session - The node's session
 * @property {number} closedAt - When its tunnel dropped
 * @property {string} version - Its Vespiary version
 * @property {TunnelOp[] | null} ops - The ops it announced
 */

/** Close codes in the private range, so a node can tell them apart. */
const CLOSE = Object.freeze({
  replaced: 4000,
  revoked: 4001,
  badFrame: 4002,
  noHello: 4003,
});

/** @type {WeakMap<ModuleContext['config'], TunnelHub>} */
const hubs = new WeakMap();

/**
 * The tunnel hub of this daemon, so API routes outside the cluster module
 * can reach a node.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The bootstrap configuration
 * @returns {TunnelHub | null} The hub, or null on a satellite and before the
 * cluster module mounted it
 */
export const getTunnelHub = ctx => hubs.get(ctx.config) ?? null;

/**
 * Sends a frame when the socket is still open.
 *
 * @param {WebSocket} ws - The tunnel's socket
 * @param {unknown} frame - The frame
 * @returns {boolean} Whether it was sent
 */
const send = (ws, frame) => {
  if (ws.readyState !== ws.OPEN) {
    return false;
  }

  ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));

  return true;
};

/**
 * Parses an API answer's body.
 *
 * @param {string} text - The body
 * @returns {any} The value, or null for an empty or non-JSON body
 */
const parseBody = text => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

/**
 * The frame answering a node's API call with what the API said.
 *
 * @param {number} id - The request id
 * @param {{ statusCode: number, body: string }} response - The API answer
 * @returns {Record<string, unknown>} The response frame
 */
const apiAnswer = (id, response) => {
  const payload = parseBody(response.body);

  if (response.statusCode < 400) {
    return { type: 'response', id, ok: true, result: payload };
  }

  const fallback = {
    code: response.statusCode >= 500 ? 'E_UNAVAILABLE' : 'E_INVALID',
    message: `primary answered HTTP ${response.statusCode}`,
  };

  return { type: 'response', id, ok: false, error: payload?.error ?? fallback };
};

/**
 * Runs a node's satellite API call through the API itself, as that node:
 * the same routes, auth, validation and rate limit as over HTTPS, with the
 * token checked again on every call.
 *
 * @param {HubState} state - The hub
 * @param {NodeTunnel} tunnel - The node's tunnel
 * @param {{ id: number, method: 'GET' | 'POST', path: string, body?: unknown }}
 * frame - The request
 * @returns {Promise<void>}
 */
const dispatch = async (state, tunnel, frame) => {
  const { peer } = tunnel;
  const hasBody = frame.body !== undefined;

  tunnel.requests += 1;

  try {
    const response = await state.inject({
      method: frame.method,
      url: `/api/v1${frame.path}`,
      headers: {
        ...peer.headers,
        authorization: `Bearer ${peer.bearer}`,
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
      },
      payload: hasBody ? JSON.stringify(frame.body) : undefined,
      remoteAddress: peer.ip,
    });
    const text = JSON.stringify(apiAnswer(frame.id, response));

    if (Buffer.byteLength(text) <= TUNNEL_PRIMARY_FRAME_MAX) {
      send(tunnel.ws, text);
    } else {
      const tooLarge = unavailable('the answer is too large for the tunnel');

      send(tunnel.ws, {
        ...errorResponse(frame.id, tooLarge),
        retryHttps: true,
      });
    }
  } catch (error) {
    state.log.warn({ err: error, nodeId: tunnel.nodeId }, 'tunnel call failed');
    send(tunnel.ws, errorResponse(frame.id, error));
  } finally {
    tunnel.requests -= 1;
  }
};

/**
 * Handles one frame on an established tunnel: the node's API calls and its
 * answers to the primary's calls, nothing else.
 *
 * @param {HubState} state - The hub
 * @param {NodeTunnel} tunnel - The node's tunnel
 * @param {any} frame - The parsed frame
 * @returns {void}
 */
const onFrame = (state, tunnel, frame) => {
  if (frame.type === 'response') {
    state.calls.settle(tunnel.nodeId, frame);
  } else if (frame.type !== 'request') {
    tunnel.ws.close(CLOSE.badFrame, 'unexpected frame');
  } else if (tunnel.requests >= TUNNEL_MAX_IN_FLIGHT) {
    send(tunnel.ws, errorResponse(frame.id, unavailable('too many calls')));
  } else {
    void dispatch(state, tunnel, frame);
  }
};

/**
 * Whether a node answers an op: every node knows the base ops, newer ones
 * only when it announced them.
 *
 * @param {{ ops: TunnelOp[] | null }} tunnel - The node's tunnel, or its last
 * @param {TunnelOp} op - The op
 * @returns {boolean} True when the op may be sent
 */
const answers = (tunnel, op) =>
  /** @type {readonly string[]} */ (BASE_TUNNEL_OPS).includes(op) ||
  (tunnel.ops?.includes(op) ?? false);

/**
 * Makes a socket the node's tunnel once it said hello, replacing an older
 * one of the same node, and sends it the calls waiting for it.
 *
 * @param {HubState} state - The hub
 * @param {{ ws: WebSocket, peer: TunnelPeer }} conn - The socket and its node
 * @param {{ session: string, version: string, ops?: TunnelOp[] }} hello - The
 * node's session, version and the known ops it announced
 * @returns {NodeTunnel} The tunnel
 */
const register = (state, { ws, peer }, hello) => {
  const { nodeId } = peer;
  const previous = state.tunnels.get(nodeId);
  const lastSession = previous?.session ?? state.closed.get(nodeId)?.session;
  const resumed = lastSession === hello.session;

  previous?.ws.close(CLOSE.replaced, 'replaced by a newer tunnel');

  /** @type {NodeTunnel} */
  const tunnel = {
    nodeId,
    ws,
    peer,
    session: hello.session,
    version: hello.version,
    // The hello's schema kept only the ops this primary knows. A node that
    // announced none predates announcing, and answers only `BASE_TUNNEL_OPS`.
    ops: hello.ops ?? null,
    since: state.ctx.clock.now(),
    alive: true,
    requests: 0,
  };

  state.tunnels.set(nodeId, tunnel);
  state.closed.delete(nodeId);
  send(ws, { type: 'welcome', nodeId, resumed, pingMs: state.pingMs });
  state.calls.resend(nodeId);
  state.log[resumed ? 'debug' : 'info'](
    { nodeId, version: hello.version, resumed },
    'node tunnel up'
  );

  return tunnel;
};

/**
 * Forgets a node's tunnel once its socket closed, keeping its session so a
 * reconnect within the grace period resumes.
 *
 * @param {HubState} state - The hub
 * @param {NodeTunnel | null} tunnel - The tunnel, null before its hello
 * @returns {void}
 */
const unregister = (state, tunnel) => {
  if (!tunnel || state.tunnels.get(tunnel.nodeId) !== tunnel) {
    return;
  }

  state.tunnels.delete(tunnel.nodeId);
  state.closed.set(tunnel.nodeId, {
    session: tunnel.session,
    closedAt: state.ctx.clock.now(),
    version: tunnel.version,
    ops: tunnel.ops,
  });
  state.log.info({ nodeId: tunnel.nodeId }, 'node tunnel down');
};

/**
 * Wires a freshly upgraded socket: hello first, then frames until it
 * closes. A frame that fails its schema closes the tunnel.
 *
 * @param {HubState} state - The hub
 * @param {WebSocket} ws - The socket
 * @param {TunnelPeer} peer - Who it is
 * @returns {void}
 */
const attach = (state, ws, peer) => {
  /** @type {NodeTunnel | null} */
  let tunnel = null;
  const helloTimer = setTimeout(
    () => ws.close(CLOSE.noHello, 'no hello'),
    state.helloMs
  );

  ws.on('message', (data, isBinary) => {
    const frame = parseFrame(nodeFrame, data, isBinary);

    if (!frame || (tunnel === null) !== (frame.type === 'hello')) {
      ws.close(CLOSE.badFrame, 'bad frame');
    } else if (frame.type === 'hello') {
      clearTimeout(helloTimer);
      tunnel = register(state, { ws, peer }, frame);
    } else {
      onFrame(state, /** @type {NodeTunnel} */ (tunnel), frame);
    }
  });

  ws.on('pong', () => {
    if (tunnel) {
      tunnel.alive = true;
    }
  });

  ws.on('error', error => {
    state.log.debug({ err: error, nodeId: peer.nodeId }, 'node tunnel error');
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    unregister(state, tunnel);
  });
};

/**
 * Pings every tunnel, drops the ones that missed the last pong, and closes
 * the ones whose token was revoked or whose node was removed.
 *
 * @param {HubState} state - The hub
 * @returns {Promise<void>}
 */
const tick = async state => {
  for (const tunnel of state.tunnels.values()) {
    if (!tunnel.alive) {
      tunnel.ws.terminate();
      continue;
    }

    tunnel.alive = false;
    tunnel.ws.ping();

    try {
      const valid = await tunnelStillValid(state.ctx, tunnel);

      if (!valid) {
        tunnel.ws.close(CLOSE.revoked, 'token revoked or node removed');
      }
    } catch (error) {
      state.log.warn(
        { err: error, nodeId: tunnel.nodeId },
        'tunnel check failed'
      );
    }
  }
};

/**
 * Upgrades a connection once its node token checks out. Failed logins are
 * throttled per address; a node refused that way falls back to HTTPS.
 *
 * @param {HubState} state - The hub
 * @param {{ wss: WebSocketServer, throttle: ReturnType<typeof createFailureThrottle> }}
 * server - The WebSocket server and the login throttle
 * @param {{ req: IncomingMessage, socket: Duplex, head: Buffer }} upgrade
 * - The upgrade request, its connection and the bytes read past its headers
 * @returns {Promise<void>}
 */
const upgrade = async (state, { wss, throttle }, { req, socket, head }) => {
  const ip = req.socket.remoteAddress ?? '';

  socket.on('error', () => socket.destroy());

  try {
    throttle.check(ip);

    const peer = await authenticateTunnel(state.ctx, req);

    wss.handleUpgrade(req, socket, head, ws => attach(state, ws, peer));
  } catch (error) {
    if (isVespiaryError(error) && error.code !== 'E_RATE_LIMITED') {
      throttle.fail(ip);
    }

    state.log.debug({ err: error, ip }, 'tunnel refused');
    refuseUpgrade(socket, error);
  }
};

/**
 * A node's tunnel, for status views.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @returns {TunnelInfo} Whether it is up, since when, its version and what
 * it answers beyond the base ops (null for an older node)
 */
const tunnelInfo = (state, nodeId) => {
  const tunnel = state.tunnels.get(nodeId);

  if (tunnel) {
    const { since, version, ops } = tunnel;

    return { connected: true, since, version, ops };
  }

  return {
    connected: false,
    since: null,
    version: null,
    ops: state.closed.get(nodeId)?.ops ?? null,
  };
};

/**
 * Asks a node something over its tunnel, or over the next one when it
 * dropped within the grace period. An op the node never announced is not
 * sent: an older node would close its tunnel on it.
 *
 * @param {HubState} state - The hub
 * @param {{ nodeId: string, op: TunnelOp, params: Record<string, unknown>, graceMs: number, timeoutMs?: number }}
 * call - The node, the op, its parameters, the grace period and the timeout
 * @returns {Promise<any>} The node's answer, checked against the op
 */
const callNode = (state, { nodeId, op, params, graceMs, timeoutMs }) => {
  const recent = state.closed.get(nodeId);
  const resumable =
    recent !== undefined && state.ctx.clock.now() - recent.closedAt < graceMs;
  const tunnel = state.tunnels.get(nodeId) ?? (resumable ? recent : undefined);

  if (!tunnel) {
    return Promise.reject(
      unavailable(`node ${nodeId} has no tunnel to this node`)
    );
  }

  if (!answers(tunnel, op)) {
    return Promise.reject(
      conflict(
        `node ${nodeId} runs Vespiary ${tunnel.version}, which does not answer ${op}: update it`
      )
    );
  }

  return state.calls.call(nodeId, op, params, timeoutMs);
};

/**
 * The shared state of a new hub.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {TunnelHubOptions} options - The API's inject and the timings
 * @returns {HubState} The state
 */
const hubState = (ctx, options) => {
  /** @type {Map<string, NodeTunnel>} */
  const tunnels = new Map();

  return {
    ctx,
    log: ctx.log.child({ component: 'tunnel-hub' }),
    inject: options.inject,
    tunnels,
    closed: new Map(),
    calls: createCallBook(
      /**
       * Sends a frame on a node's current tunnel.
       *
       * @param {string} nodeId - The node
       * @param {unknown} frame - The frame
       * @returns {boolean} False when the node has no tunnel here
       */
      (nodeId, frame) => {
        const tunnel = tunnels.get(nodeId);

        return tunnel ? send(tunnel.ws, frame) : false;
      }
    ),
    pingMs: options.pingMs ?? TUNNEL_PING_MS,
    helloMs: options.helloMs ?? TUNNEL_HELLO_MS,
  };
};

/**
 * The primary's side of the node tunnels: authenticates upgrades on
 * `TUNNEL_PATH`, answers each node's satellite API calls, and carries the
 * calls the primary makes to its nodes (`call`), which wait out a
 * reconnect within the grace period.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {TunnelHubOptions} options - The API's inject and the timings
 * @returns {TunnelHub} The hub
 */
export const createTunnelHub = (ctx, options) => {
  const graceMs = options.graceMs ?? STALE_AFTER_MS;
  const state = hubState(ctx, options);
  const { tunnels } = state;
  const server = {
    wss: new WebSocketServer({
      noServer: true,
      maxPayload: TUNNEL_NODE_FRAME_MAX,
      perMessageDeflate: false,
    }),
    throttle: createFailureThrottle({
      clock: ctx.clock,
      limit: 30,
      what: 'tunnel logins',
    }),
  };
  const ticker = setInterval(() => void tick(state), state.pingMs);

  ticker.unref();

  /** @type {TunnelHub} */
  const hub = {
    path: TUNNEL_PATH,

    /**
     * Opens a joined node's tunnel.
     *
     * @param {IncomingMessage} req - The upgrade request
     * @param {Duplex} socket - The raw connection
     * @param {Buffer} head - Bytes read past the headers
     * @returns {Promise<void>}
     */
    handleUpgrade: (req, socket, head) =>
      upgrade(state, server, { req, socket, head }),

    /**
     * Whether a node's tunnel is open here.
     *
     * @param {string} nodeId - The node
     * @returns {boolean} True while it is
     */
    connected: nodeId => tunnels.has(nodeId),

    /**
     * A node's tunnel, for status views.
     *
     * @param {string} nodeId - The node
     * @returns {TunnelInfo} Whether it is up, since when, its version and
     * what it answers beyond the base ops (null for an older node)
     */
    info: nodeId => tunnelInfo(state, nodeId),

    /**
     * Asks a node something over its tunnel.
     *
     * @param {string} nodeId - The node
     * @param {TunnelOp} op - What to ask
     * @param {Record<string, unknown>} [params] - The op's parameters
     * @param {{ timeoutMs?: number }} [callOptions] - The timeout
     * @returns {Promise<any>} The node's answer, checked against the op
     */
    call: (nodeId, op, params = {}, callOptions = {}) =>
      callNode(state, { nodeId, op, params, graceMs, ...callOptions }),

    /**
     * Closes every tunnel and fails the calls still waiting.
     *
     * @returns {Promise<void>}
     */
    async close() {
      clearInterval(ticker);

      // No closing handshake: a node that does not answer would hold the
      // listener open for ws's 30 s close timeout. Nodes just reconnect.
      for (const tunnel of tunnels.values()) {
        tunnel.ws.terminate();
      }

      state.calls.rejectAll(unavailable('the primary is shutting down'));
      tunnels.clear();
      server.wss.close();
    },
  };

  hubs.set(ctx.config, hub);

  return hub;
};

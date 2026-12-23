import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { WebSocketServer } from 'ws';

import { createFailureThrottle } from '#api/auth/throttle.mjs';
import { conflict, isVespiaryError, unavailable } from '#core/errors.mjs';

import {
  TUNNEL_MAX_IN_FLIGHT,
  TUNNEL_NODE_FRAME_MAX,
  TUNNEL_PATH,
  TUNNEL_PRIMARY_FRAME_MAX,
} from './constants.mjs';
import {
  authenticateTunnel,
  refuseUpgrade,
  tunnelStillValid,
} from './tunnel-auth.mjs';
import { opened, ended, history, snapshot } from './tunnel-history.mjs';
import {
  hubState,
  rememberClosed,
  nextPingIn,
  refreshTimings,
  send,
  statsOf,
  tunnelInfo,
  tunnelView,
} from './tunnel-hub-state.mjs';
import {
  apiAnswer,
  BASE_TUNNEL_OPS,
  errorResponse,
  nodeFrame,
  parseFrame,
} from './tunnel-protocol.mjs';
import { closeReason, messageSize } from './tunnel-stats.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */
/** @import { WebSocket } from 'ws' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   HubTunnelView,
 *   NodeTunnel,
 *   TunnelHub,
 *   TunnelHubOptions,
 *   TunnelInfo,
 *   TunnelOp,
 *   TunnelPeer,
 * } from './types.d.ts'
 */

/** @import { HubState } from './tunnel-hub-state.mjs' */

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
 * Runs a node's satellite API call through the API itself, as that node:
 * the same routes, auth, validation and rate limit as over HTTPS, with the
 * token checked again on every call.
 *
 * @param {HubState} state - The hub
 * @param {NodeTunnel} tunnel - The node's tunnel
 * @param {{ id: number, method: 'GET' | 'POST', path: string, body?: unknown }}
 * frame - The request
 * @param {number} bytesIn - Request size
 * @returns {Promise<void>}
 */
const dispatch = async (state, tunnel, frame, bytesIn) => {
  const { peer } = tunnel;
  const hasBody = frame.body !== undefined;
  const key = `${frame.method} ${frame.path}`;

  const started = performance.now();
  let bytesOut = 0;
  let failed = true;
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
    const fits = Buffer.byteLength(text) <= TUNNEL_PRIMARY_FRAME_MAX;

    // Too large for a frame is no failure: the node repeats it over HTTPS.
    failed = fits && response.statusCode >= 400;
    if (fits) {
      bytesOut = send(tunnel, text);
    } else {
      const tooLarge = unavailable('the answer is too large for the tunnel');

      bytesOut = send(tunnel, {
        ...errorResponse(frame.id, tooLarge),
        retryHttps: true,
      });
    }
  } catch (error) {
    state.log.warn({ err: error, nodeId: tunnel.nodeId }, 'tunnel call failed');
    failed = true;
    bytesOut = send(tunnel, errorResponse(frame.id, error));
  } finally {
    tunnel.stats.count('requests', key, failed ? 'failed' : 'ok', {
      ms: Math.round(performance.now() - started),
      bytesIn,
      bytesOut,
    });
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
 * @param {number} bytesIn - Frame size
 * @returns {void}
 */
const onFrame = (state, tunnel, frame, bytesIn) => {
  if (frame.type === 'response') {
    state.calls.settle(tunnel.nodeId, frame, bytesIn);
  } else if (frame.type !== 'request') {
    tunnel.closing = 'bad-frame';
    tunnel.ws.close(CLOSE.badFrame, 'unexpected frame');
  } else if (tunnel.requests >= TUNNEL_MAX_IN_FLIGHT) {
    const bytesOut = send(
      tunnel,
      errorResponse(frame.id, unavailable('too many calls'))
    );
    tunnel.stats.count('requests', `${frame.method} ${frame.path}`, 'failed', {
      ms: 0,
      bytesIn,
      bytesOut,
    });
  } else {
    void dispatch(state, tunnel, frame, bytesIn);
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

  if (previous) {
    previous.closing = 'replaced';
    unregister(state, previous, CLOSE.replaced, resumed);
    previous.ws.close(CLOSE.replaced, 'replaced by a newer tunnel');
  }

  /** @type {NodeTunnel} */
  const tunnel = {
    nodeId,
    ws,
    peer,
    historyId: randomUUID(),
    minMs: null,
    maxMs: null,
    session: hello.session,
    version: hello.version,
    // The hello's schema kept only the ops this primary knows. A node that
    // announced none predates announcing, and answers only `BASE_TUNNEL_OPS`.
    ops: hello.ops ?? null,
    since: state.ctx.clock.now(),
    pingMs: state.timings.pingMs,
    alive: true,
    requests: 0,
    pingAt: null,
    lastPongAt: null,
    closing: null,
    stats: statsOf(state, nodeId),
  };

  opened(state, tunnel, resumed);
  tunnel.stats.connected();
  state.tunnels.set(nodeId, tunnel);
  state.closed.delete(nodeId);
  send(tunnel, {
    type: 'welcome',
    nodeId,
    resumed,
    pingMs: tunnel.pingMs,
  });
  state.calls.resend(nodeId);
  state.log[resumed ? 'debug' : 'info'](
    { nodeId, version: hello.version, resumed },
    'node tunnel up'
  );

  return tunnel;
};

/**
 * Forgets a node's tunnel once its socket closed, keeping its session so a
 * reconnect within the grace period resumes, and notes why it closed.
 *
 * @param {HubState} state - The hub
 * @param {NodeTunnel | null} tunnel - The tunnel, null before its hello
 * @param {number} code - The close code
 * @param {boolean} [resumed] - Whether the same satellite process replaced it
 * @returns {void}
 */
const unregister = (state, tunnel, code, resumed) => {
  if (!tunnel || state.tunnels.get(tunnel.nodeId) !== tunnel) {
    return;
  }
  ended(state, tunnel, code, resumed);
  const reason = tunnel.closing ?? closeReason(code);
  tunnel.stats.disconnected({
    reason,
    code,
    since: tunnel.since,
  });

  if (tunnel.closing === 'replaced') {
    return;
  }

  state.tunnels.delete(tunnel.nodeId);
  rememberClosed(state, tunnel);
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
      if (tunnel) {
        tunnel.closing = 'bad-frame';
      }

      ws.close(CLOSE.badFrame, 'bad frame');

      return;
    }

    if (state.stopped) {
      ws.terminate();
      return;
    }
    if (frame.type === 'hello') {
      clearTimeout(helloTimer);
      tunnel = register(state, { ws, peer }, frame);
    }

    const size = messageSize(data);
    tunnel?.stats.frame('in', size);

    if (frame.type !== 'hello') {
      onFrame(state, /** @type {NodeTunnel} */ (tunnel), frame, size);
    }
  });

  ws.on('pong', () => {
    if (!tunnel) {
      return;
    }
    tunnel.alive = true;
    tunnel.lastPongAt = state.ctx.clock.now();

    const ping = tunnel.pingAt;
    tunnel.pingAt = null;

    // A ready pong can sit unread while the primary is busy, including
    // during the heartbeat's own token and node checks.
    const elapsed = ping && performance.eventLoopUtilization(ping);
    if (elapsed && elapsed.active <= 10) {
      const latency = elapsed.active + elapsed.idle;
      tunnel.stats.roundTrip(latency);
      tunnel.minMs = Math.min(tunnel.minMs ?? Infinity, Math.round(latency));
      tunnel.maxMs = Math.max(tunnel.maxMs ?? 0, Math.round(latency));
    }
  });

  ws.on('error', error => {
    state.log.debug({ err: error, nodeId: peer.nodeId }, 'node tunnel error');
  });

  ws.on('close', code => {
    clearTimeout(helloTimer);
    unregister(state, tunnel, code);
  });
};

/**
 * Pings every tunnel and drops the ones that missed the last pong, then
 * closes the ones whose token was revoked or whose node was removed. Every
 * ping goes out before the checks, so slow checks never delay one.
 *
 * @param {HubState} state - The hub
 * @returns {Promise<void>}
 */
const tick = async state => {
  const pinged = [];

  for (const tunnel of state.tunnels.values()) {
    if (!tunnel.alive) {
      tunnel.closing = 'missed-pong';
      tunnel.ws.terminate();
      continue;
    }

    tunnel.alive = false;
    tunnel.pingAt = performance.eventLoopUtilization();
    tunnel.ws.ping();
    pinged.push(tunnel);
  }

  for (const tunnel of pinged) {
    try {
      const valid = await tunnelStillValid(state.ctx, tunnel);

      if (!valid) {
        tunnel.closing ??= 'revoked';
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
 * Runs a ping round every `pingMs`, reading the interval again before each
 * wait: a shorter `cluster.tunnel.pingSec` applies at the next round, a
 * longer one once every open tunnel was welcomed with it (`nextPingIn`).
 *
 * @param {HubState} state - The hub
 * @returns {Promise<void>}
 */
const scheduleTick = async state => {
  await refreshTimings(state);

  if (state.stopped) {
    return;
  }

  state.ticker = setTimeout(async () => {
    await tick(state);
    void scheduleTick(state);
  }, nextPingIn(state));
  state.ticker.unref();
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
 * Asks a node something over its tunnel, or over the next one when it
 * dropped within the grace period. An op the node never announced is not
 * sent: an older node would close its tunnel on it.
 *
 * @param {HubState} state - The hub
 * @param {{ nodeId: string, op: TunnelOp, params: Record<string, unknown>, timeoutMs?: number }}
 * call - The node, the op, its parameters and the timeout
 * @returns {Promise<any>} The node's answer, checked against the op
 */
const callNode = async (state, { nodeId, op, params, timeoutMs }) => {
  const timings = await refreshTimings(state);
  const recent = state.closed.get(nodeId);
  const resumable =
    recent !== undefined &&
    state.ctx.clock.now() - recent.closedAt < timings.graceMs;
  const tunnel = state.tunnels.get(nodeId) ?? (resumable ? recent : undefined);

  if (!tunnel) {
    throw unavailable(`node ${nodeId} has no tunnel to this node`);
  }

  if (!answers(tunnel, op)) {
    throw conflict(
      `node ${nodeId} runs Vespiary ${tunnel.version}, which does not answer ${op}: update it`
    );
  }

  return state.calls.call(
    nodeId,
    op,
    params,
    timeoutMs ?? timings.callTimeoutMs
  );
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

  void scheduleTick(state);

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
     * Everything the hub saw of a node's tunnel since this daemon started.
     *
     * @param {string} nodeId - The node
     * @returns {Promise<HubTunnelView>} The view
     */
    stats: nodeId => tunnelView(state, nodeId),
    /** Read persisted sessions.
     * @param query - Filters
     * @returns Session page
     */
    history: query => history(state, query),
    /** Local listener and aggregate activity.
     * @returns The hub snapshot
     */
    summary: () => snapshot(state),
    /** When a known satellite returned.
     * @param {string} nodeId - The satellite
     * @returns {number|null} Reconnect time, if any
     */
    lastReconnect: nodeId => state.reconnects.get(nodeId) ?? null,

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
      callNode(state, { nodeId, op, params, ...callOptions }),

    /**
     * Closes every tunnel and fails the calls still waiting.
     *
     * @returns {Promise<void>}
     */
    async close() {
      state.stopped = true;
      clearTimeout(state.ticker ?? undefined);

      // No closing handshake: a node that does not answer would hold the
      // listener open for ws's 30 s close timeout. Nodes just reconnect.
      for (const tunnel of tunnels.values()) {
        tunnel.closing = 'shutdown';
        unregister(state, tunnel, 1006);
        tunnel.ws.terminate();
      }

      state.calls.rejectAll(unavailable('the primary is shutting down'));
      tunnels.clear();
      server.wss.close();
      await state.writes;
    },
  };

  hubs.set(ctx.config, hub);

  return hub;
};

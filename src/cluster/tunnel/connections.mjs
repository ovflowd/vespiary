import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { toErrorResponse } from '#api/errors.mjs';
import { refuseUpgrade } from '#api/upgrade.mjs';
import { loginTunnel } from '#cluster/tunnel/auth.mjs';
import { CLOSE, onFrame } from '#cluster/tunnel/dispatch.mjs';
import { opened, ended } from '#cluster/tunnel/history.mjs';
import { rememberClosed, send, statsOf } from '#cluster/tunnel/hub-state.mjs';
import { nodeFrame, parseFrame } from '#cluster/tunnel/protocol.mjs';
import { closeReason, messageSize } from '#cluster/tunnel/stats.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */
/** @import { WebSocket, WebSocketServer } from 'ws' */
/** @import { createFailureThrottle } from '#api/auth/throttle.mjs' */
/** @import { HubState } from '#cluster/tunnel/hub-state.mjs' */
/** @import { NodeTunnel, TunnelOp, TunnelPeer } from '#cluster/types.d.ts' */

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
export const register = (state, { ws, peer }, hello) => {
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
export const unregister = (state, tunnel, code, resumed) => {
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
export const attach = (state, ws, peer) => {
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
 * Upgrades a connection once its node token checks out.
 *
 * @param {HubState} state - The hub
 * @param {{ wss: WebSocketServer, throttle: ReturnType<typeof createFailureThrottle> }}
 * server - The WebSocket server and the login throttle
 * @param {{ req: IncomingMessage, socket: Duplex, head: Buffer }} upgrade
 * - The upgrade request, its connection and the bytes read past its headers
 * @returns {Promise<void>}
 */
const upgrade = async (state, { wss, throttle }, { req, socket, head }) => {
  try {
    const peer = await loginTunnel(state.ctx, throttle, req);

    wss.handleUpgrade(req, socket, head, ws => attach(state, ws, peer));
  } catch (error) {
    state.log.debug(
      { err: error, ip: req.socket.remoteAddress },
      'tunnel refused'
    );
    const { status, body } = toErrorResponse(error);
    refuseUpgrade(socket, status, body);
  }
};

export { upgrade };

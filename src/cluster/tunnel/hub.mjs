import { WebSocketServer } from 'ws';

import { createFailureThrottle } from '#api/auth/throttle.mjs';
import { TUNNEL_NODE_FRAME_MAX, TUNNEL_PATH } from '#cluster/constants.mjs';
import { unregister, upgrade } from '#cluster/tunnel/connections.mjs';
import { callNode } from '#cluster/tunnel/dispatch.mjs';
import { scheduleTick } from '#cluster/tunnel/heartbeat.mjs';
import { history, snapshot } from '#cluster/tunnel/history.mjs';
import {
  hubState,
  tunnelInfo,
  tunnelView,
} from '#cluster/tunnel/hub-state.mjs';
import { unavailable } from '#core/errors.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   HubTunnelView,
 *   TunnelHub,
 *   TunnelHubOptions,
 *   TunnelInfo,
 *   TunnelOp,
 * } from '#cluster/types.d.ts'
 */

export {
  attach,
  register,
  unregister,
  upgrade,
} from '#cluster/tunnel/connections.mjs';
export {
  answers,
  callNode,
  CLOSE,
  dispatch,
  onFrame,
} from '#cluster/tunnel/dispatch.mjs';
export { scheduleTick, tick } from '#cluster/tunnel/heartbeat.mjs';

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

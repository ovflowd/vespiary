import {
  PRIMARY_TIMEOUT_MS,
  TUNNEL_MAX_IN_FLIGHT,
  TUNNEL_NODE_FRAME_MAX,
} from '#cluster/constants.mjs';
import {
  sendRequest,
  TUNNEL_FALLBACK,
} from '#cluster/tunnel/client-frames.mjs';
import { clientState, clientView } from '#cluster/tunnel/client-state.mjs';
import { tunnelUrl } from '#cluster/tunnel/connect.mjs';
import { loop } from '#cluster/tunnel/reconnect.mjs';

/**
 * @import {
 *   ClientTunnelView,
 *   TunnelClient,
 *   TunnelClientOptions,
 *   TunnelStart,
 * } from '#cluster/types.d.ts'
 */

export {
  answer,
  failPending,
  helloFrame,
  onFrame,
  sendRequest,
  sendText,
  settle,
  TUNNEL_FALLBACK,
} from '#cluster/tunnel/client-frames.mjs';
export {
  closed,
  connectOnce,
  HANDSHAKE_MS,
  OPEN_MS,
  TunnelAgent,
  tunnelUrl,
} from '#cluster/tunnel/connect.mjs';
export {
  logFailure,
  loop,
  whetherToAnnounce,
} from '#cluster/tunnel/reconnect.mjs';

/**
 * A node's end of the tunnel: one outbound WebSocket to the primary,
 * authenticated with the node token, reconnecting with a backoff (2 to 60 s
 * unless `cluster.tunnel` says otherwise). It carries the node's satellite
 * API calls (`request`) and answers the primary's calls with the handlers
 * `start` gets. Nothing listens on the node.
 *
 * @param {TunnelClientOptions} options - The primary and the token
 * @returns {TunnelClient} The client
 */
export const createTunnelClient = options => {
  const state = clientState(tunnelUrl(options.primaryUrl), options.token);
  let nextId = 1;

  /** @type {{ controller: AbortController, done: Promise<void> } | null} */
  let running = null;

  return {
    /**
     * Opens the tunnel and keeps it open until `stop`; a no-op while it runs.
     *
     * @param {TunnelStart} node - This node, its handlers, log and timings
     * @returns {void}
     */
    start(node) {
      if (running) {
        return;
      }

      const controller = new AbortController();

      state.phase = 'connecting';
      running = { controller, done: loop(state, node, controller.signal) };
    },

    /**
     * Closes the tunnel and stops reconnecting.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const current = running;

      running = null;
      current?.controller.abort();
      state.closing = 'stopped';
      state.socket?.close(1000, 'node stopping');
      await current?.done;
      state.phase = 'stopped';
      state.retry = { ...state.retry, delayMs: null, nextAt: null };
    },

    /**
     * Whether the primary welcomed the current connection.
     *
     * @returns {boolean} True while the tunnel is up
     */
    connected: () => state.welcomed,

    /**
     * Calls the satellite API over the tunnel.
     *
     * @param {'GET' | 'POST'} method - The HTTP method
     * @param {string} path - The path below `/api/v1`
     * @param {unknown} [body] - The JSON body
     * @param {{ timeoutMs?: number }} [requestOptions] - The timeout
     * @returns {Promise<any>} The answer, or `TUNNEL_FALLBACK` to use HTTPS
     */
    request(method, path, body, requestOptions = {}) {
      const ws = state.socket;
      const id = nextId;
      const frame = JSON.stringify({ type: 'request', id, method, path, body });
      const full =
        state.pending.size >= TUNNEL_MAX_IN_FLIGHT ||
        Buffer.byteLength(frame) > TUNNEL_NODE_FRAME_MAX;

      if (!state.welcomed || !ws || full) {
        return Promise.resolve(TUNNEL_FALLBACK);
      }

      nextId += 1;

      return sendRequest(state, ws, {
        frame,
        id,
        key: `${method} ${path}`,
        timeoutMs: requestOptions.timeoutMs ?? PRIMARY_TIMEOUT_MS,
      });
    },

    /**
     * What this node saw of its tunnel since it started.
     *
     * @returns {ClientTunnelView} The view
     */
    stats: () => clientView(state),
  };
};

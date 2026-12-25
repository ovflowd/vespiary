import { Agent, globalAgent } from 'node:https';

import { WebSocket } from 'ws';

import { TUNNEL_PATH, TUNNEL_PRIMARY_FRAME_MAX } from '#cluster/constants.mjs';
import { assertOwnForward } from '#cluster/forward-port.mjs';
import {
  failPending,
  helloFrame,
  onFrame,
  sendText,
} from '#cluster/tunnel/client-frames.mjs';
import { silenceOf } from '#cluster/tunnel/client-state.mjs';
import { parseFrame, primaryFrame } from '#cluster/tunnel/protocol.mjs';
import { closeReason, messageSize } from '#cluster/tunnel/stats.mjs';
import { unavailable } from '#core/errors.mjs';

/** @import { Socket } from 'node:net' */
/** @import { ClientState } from '#cluster/tunnel/client-state.mjs' */
/** @import { TunnelStart } from '#cluster/types.d.ts' */

/** How long the WebSocket handshake may take. */
export const HANDSHAKE_MS = 15_000;

/**
 * How long a connection may take until it is open. The limit of ws does not
 * cover TLS behind a proxy.
 */
export const OPEN_MS = 2 * HANDSHAKE_MS;

/**
 * The tunnel's WebSocket URL for a primary URL: wss for https, under the
 * primary's own path prefix.
 *
 * @param {string} primaryUrl - The primary's base URL
 * @returns {string} The tunnel URL
 */
export const tunnelUrl = primaryUrl => {
  const url = new URL(primaryUrl);

  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${TUNNEL_PATH}`;
  url.search = '';
  url.hash = '';

  return url.href;
};

/**
 * Cleans up after a connection closed: fails the calls in flight and, for a
 * connection the primary had welcomed, notes why it ended.
 *
 * @param {ClientState} state - The client
 * @param {TunnelStart} node - This node
 * @param {{ welcomed: boolean, code: number, reason: Buffer }} close - Whether
 * it was welcomed, its close code and the primary's close text
 * @returns {void}
 */
export const closed = (state, node, { welcomed, code }) => {
  state.welcomed = false;
  state.socket = null;
  failPending(state);

  if (welcomed) {
    state.stats.disconnected({
      reason: state.closing ?? closeReason(code),
      code,
      since: state.since,
    });
    node.log.info(
      { code, reason: closeReason(code) },
      'tunnel to the primary closed'
    );
  }

  state.since = null;
};

/**
 * An agent for one connection. Without one ws connects by itself, past the proxy
 * that the calls over HTTPS take. While TLS starts behind a proxy, ending the
 * request leaves the connection to the proxy open, so `end` closes it.
 */
export class TunnelAgent extends Agent {
  /** @type {Socket | undefined} */
  #socket;

  /**
   * Connects as Node's own agent does.
   *
   * @param {unknown[]} args - What the request passes
   * @returns {Socket | undefined} The connection to the primary or the proxy
   */
  createConnection(...args) {
    const { createConnection } = /** @type {any} */ (globalAgent);

    this.#socket = createConnection.apply(globalAgent, args);

    return this.#socket;
  }

  /**
   * Closes the connection.
   *
   * @returns {void}
   */
  end() {
    this.#socket?.destroy();
  }
}

/**
 * Opens one connection and resolves when it closes. The primary pings every
 * `pingMs`; a connection silent for longer than `silenceOf` is dropped, so a
 * half-open one behind NAT does not linger.
 *
 * @param {ClientState} state - The client
 * @param {TunnelStart} node - This node
 * @param {boolean} announce - Whether to name its ops in the hello
 * @returns {Promise<{ welcomed: boolean, error: unknown }>} Whether the
 * primary welcomed it, and why it failed
 */
export const connectOnce = (state, node, announce) =>
  new Promise(resolve => {
    const agent = state.url.startsWith('wss:') ? new TunnelAgent() : undefined;
    const ws = new WebSocket(state.url, {
      headers: {
        authorization: `Bearer ${state.token}`,
        'x-vespiary-node': node.nodeId,
      },
      maxPayload: TUNNEL_PRIMARY_FRAME_MAX,
      handshakeTimeout: HANDSHAKE_MS,
      followRedirects: false,
      perMessageDeflate: false,
      agent,
    });
    const outcome = { welcomed: false, error: /** @type {unknown} */ (null) };

    /** @type {NodeJS.Timeout | undefined} */
    let silence;

    /**
     * Restarts the wait for the primary's next ping.
     *
     * @returns {void}
     */
    const armSilence = () => {
      clearTimeout(silence);
      silence = setTimeout(() => {
        state.closing = 'silence';
        ws.terminate();
      }, silenceOf(state));
    };

    state.socket = ws;
    state.closing = null;
    silence = setTimeout(() => {
      outcome.error = unavailable('the connection took too long to open');
      ws.terminate();
    }, node.openMs ?? OPEN_MS);
    ws.on('open', () => {
      armSilence();
      sendText(state, ws, helloFrame(state, node, announce));
    });
    ws.on('ping', () => {
      state.lastPingAt = Date.now();
      armSilence();
    });
    ws.on('message', (data, isBinary) => {
      const frame = parseFrame(primaryFrame, data, isBinary);

      state.stats.frame('in', messageSize(data));

      if (!frame) {
        state.closing = 'bad-frame';
        ws.close(4002, 'bad frame');

        return;
      }

      outcome.welcomed ||= frame.type === 'welcome';
      onFrame(state, ws, node, frame);
    });
    ws.on('error', error => {
      outcome.error ??= error;
    });
    ws.on('close', (code, reason) => {
      clearTimeout(silence);
      agent?.end();
      closed(state, node, { welcomed: outcome.welcomed, code, reason });
      resolve(outcome);
    });
  });

/**
 * Opens one connection, unless its address is somebody else's by now.
 *
 * @param {ClientState} state - The client
 * @param {TunnelStart} node - This node
 * @param {boolean} announce - Whether to name its ops in the hello
 * @returns {ReturnType<typeof connectOnce>} As for `connectOnce`
 */
export const connectSafely = async (state, node, announce) => {
  try {
    await assertOwnForward(state.url);
  } catch (error) {
    return { welcomed: false, error };
  }

  return connectOnce(state, node, announce);
};

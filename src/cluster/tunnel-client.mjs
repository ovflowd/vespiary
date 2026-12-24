import { Agent, globalAgent } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

import { WebSocket } from 'ws';

import { invalid, notFound, unavailable } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import {
  MAX_BACKOFF_STEPS,
  PRIMARY_TIMEOUT_MS,
  TUNNEL_MAX_IN_FLIGHT,
  TUNNEL_NODE_FRAME_MAX,
  TUNNEL_PATH,
  TUNNEL_PRIMARY_FRAME_MAX,
  WARN_EVERY_FAILURES,
} from './constants.mjs';
import { assertOwnForward, longestWait } from './forward-port.mjs';
import {
  clientState,
  clientView,
  failureOf,
  handshakeStatus,
  silenceOf,
  timingsOf,
} from './tunnel-client-state.mjs';
import {
  errorResponse,
  OP_PARAMS,
  parseFrame,
  primaryFrame,
  responseError,
} from './tunnel-protocol.mjs';
import { closeReason, messageSize } from './tunnel-stats.mjs';

/** @import { Socket } from 'node:net' */
/** @import { ClientState } from './tunnel-client-state.mjs' */
/**
 * @import {
 *   ClientTunnelView,
 *   TunnelClient,
 *   TunnelClientOptions,
 *   TunnelStart,
 * } from './types.d.ts'
 */

/**
 * What `request` resolves to when a call should go over HTTPS instead: the
 * tunnel is down or full, or the primary said the answer would not fit.
 */
export const TUNNEL_FALLBACK = Symbol('tunnel fallback');

/** How long the WebSocket handshake may take. */
const HANDSHAKE_MS = 15_000;

/**
 * How long a connection may take until it is open. The limit of ws does not
 * cover TLS behind a proxy.
 */
const OPEN_MS = 2 * HANDSHAKE_MS;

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
 * Fails every call in flight: the primary may or may not have run them, as
 * with a dropped HTTPS connection, and their callers retry.
 *
 * @param {ClientState} state - The client
 * @returns {void}
 */
const failPending = state => {
  for (const call of state.pending.values()) {
    clearTimeout(call.timer);
    state.stats.count('requests', call.key, 'failed');
    call.reject(unavailable('the tunnel to the primary closed'));
  }

  state.pending.clear();
};

/**
 * Sends a frame when the connection is still open, counting it.
 *
 * @param {ClientState} state - The client
 * @param {WebSocket} ws - The tunnel
 * @param {string} text - The encoded frame
 * @returns {void}
 */
const sendText = (state, ws, text) => {
  if (ws.readyState === ws.OPEN) {
    ws.send(text);
    state.stats.frame('out', Buffer.byteLength(text));
  }
};

/**
 * Answers one call from the primary with this node's handler, after checking
 * its parameters. Only the ops in `OP_PARAMS` exist.
 *
 * @param {ClientState} state - The client
 * @param {WebSocket} ws - The tunnel
 * @param {TunnelStart} node - This node and its handlers
 * @param {{ id: number, op: keyof typeof OP_PARAMS, params: unknown }} frame
 * - The call
 * @returns {Promise<void>}
 */
const answer = async (state, ws, node, frame) => {
  state.answering += 1;

  let reply;
  let ok = false;

  try {
    const parsed = OP_PARAMS[frame.op].safeParse(frame.params);

    if (!parsed.success) {
      throw invalid(`bad ${frame.op} parameters`);
    }

    const handler = node.handlers[frame.op];

    if (!handler) {
      throw notFound(`this node does not answer ${frame.op}`);
    }

    const result = await handler(parsed.data);

    reply = JSON.stringify({
      type: 'response',
      id: frame.id,
      ok: true,
      result,
    });

    if (Buffer.byteLength(reply) > TUNNEL_NODE_FRAME_MAX) {
      throw invalid(`the ${frame.op} answer is too large`);
    }

    ok = true;
  } catch (error) {
    reply = JSON.stringify(errorResponse(frame.id, error));
  } finally {
    state.answering -= 1;
  }

  state.stats.count('calls', frame.op, ok ? 'ok' : 'failed');
  sendText(state, ws, reply);
};

/**
 * Settles one of this node's calls with the primary's answer.
 *
 * @param {ClientState} state - The client
 * @param {any} frame - The response frame
 * @returns {void}
 */
const settle = (state, frame) => {
  const call = state.pending.get(frame.id);

  if (!call) {
    return;
  }

  state.pending.delete(frame.id);
  clearTimeout(call.timer);
  state.stats.count(
    'requests',
    call.key,
    frame.ok || frame.retryHttps ? 'ok' : 'failed'
  );

  if (frame.ok) {
    call.resolve(frame.result);
  } else if (frame.retryHttps) {
    call.resolve(TUNNEL_FALLBACK);
  } else {
    call.reject(responseError(frame.error));
  }
};

/**
 * Handles one frame from the primary.
 *
 * @param {ClientState} state - The client
 * @param {WebSocket} ws - The tunnel
 * @param {TunnelStart} node - This node
 * @param {any} frame - The parsed frame
 * @returns {void}
 */
const onFrame = (state, ws, node, frame) => {
  if (frame.type === 'welcome') {
    state.welcomed = true;
    state.phase = 'connected';
    state.since = Date.now();
    state.pingMs = frame.pingMs;
    state.stats.connected();
    node.log.info({ resumed: frame.resumed }, 'tunnel to the primary up');
  } else if (frame.type === 'response') {
    settle(state, frame);
  } else if (state.answering >= TUNNEL_MAX_IN_FLIGHT) {
    const busy = unavailable('too many calls in flight');

    state.stats.count('calls', frame.op, 'failed');
    sendText(state, ws, JSON.stringify(errorResponse(frame.id, busy)));
  } else {
    void answer(state, ws, node, frame);
  }
};

/**
 * The hello that opens a connection.
 *
 * @param {ClientState} state - The client
 * @param {TunnelStart} node - This node
 * @param {boolean} announce - Whether to name its ops
 * @returns {string} The encoded frame
 */
const helloFrame = (state, node, announce) =>
  JSON.stringify({
    type: 'hello',
    session: state.session,
    version: VERSION,
    ...(announce ? { ops: Object.keys(node.handlers) } : {}),
  });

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
const closed = (state, node, { welcomed, code }) => {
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
class TunnelAgent extends Agent {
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
const connectOnce = (state, node, announce) =>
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
const connectSafely = async (state, node, announce) => {
  try {
    await assertOwnForward(state.url);
  } catch (error) {
    return { welcomed: false, error };
  }

  return connectOnce(state, node, announce);
};

/**
 * Logs a failed connection: loudly the first time and every
 * `WARN_EVERY_FAILURES` after, quietly in between.
 *
 * @param {TunnelStart} node - This node
 * @param {{ error: unknown, failures: number }} failure - Why, and how many in
 * a row
 * @returns {void}
 */
const logFailure = (node, { error, failures }) => {
  const status = handshakeStatus(error);
  const loud = failures === 1 || failures % WARN_EVERY_FAILURES === 0;
  const message =
    status === 404
      ? 'the primary has no tunnel (an older version): calls use HTTPS'
      : 'could not open the tunnel to the primary, calls use HTTPS meanwhile';

  node.log[loud ? 'warn' : 'debug'](
    { error: failureOf(error)?.message, status, failures },
    message
  );
};

/**
 * Whether the next hello names this node's ops. A failed answer names none,
 * which every primary takes.
 *
 * @param {TunnelStart} node - This node
 * @returns {Promise<boolean>} True to name them
 */
const whetherToAnnounce = async node => {
  try {
    const takes = await node.announce?.();

    return takes === true;
  } catch {
    return false;
  }
};

/**
 * Connects until stopped, backing off from `retryMinMs` to `retryMaxMs`
 * after failures. The timings are read again before every connection.
 *
 * @param {ClientState} state - The client
 * @param {TunnelStart} node - This node, its log and the timings
 * @param {AbortSignal} signal - Aborted by `stop`
 * @returns {Promise<void>}
 */
const loop = async (state, node, signal) => {
  let failures = 0;
  let first = true;

  while (!signal.aborted) {
    const timings = await timingsOf(node);

    state.timings = {
      ...timings,
      retryMaxMs: longestWait(state.url, timings.retryMaxMs),
    };
    state.phase = first ? 'connecting' : 'reconnecting';
    first = false;
    state.retry = { failures, delayMs: null, nextAt: null };

    // Asked before every hello: the primary may have been upgraded or
    // downgraded while the tunnel was down.
    const announce = await whetherToAnnounce(node);
    const outcome = await connectSafely(state, node, announce);

    failures = outcome.welcomed ? 0 : failures + 1;

    if (failures > 0 && !signal.aborted) {
      state.lastError = failureOf(outcome.error) ?? state.lastError;
      logFailure(node, { error: outcome.error, failures });
    }

    const { retryMinMs, retryMaxMs } = state.timings;
    const steps = Math.min(Math.max(failures - 1, 0), MAX_BACKOFF_STEPS);
    const delayMs = Math.min(retryMaxMs, retryMinMs * 2 ** steps);

    state.phase = 'reconnecting';
    state.retry = { failures, delayMs, nextAt: Date.now() + delayMs };

    try {
      await sleep(delayMs, undefined, { signal, ref: false });
    } catch {
      return;
    }
  }
};

/**
 * Sends one of this node's calls over the open tunnel.
 *
 * @param {ClientState} state - The client
 * @param {WebSocket} ws - The tunnel
 * @param {{ frame: string, id: number, key: string, timeoutMs: number }}
 * call - The encoded request, its id, its `METHOD /path` and its timeout
 * @returns {Promise<any>} The primary's answer, or `TUNNEL_FALLBACK`
 */
const sendRequest = (state, ws, { frame, id, key, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      state.stats.count('requests', key, 'timeout');
      reject(unavailable('the primary did not answer over the tunnel'));
    }, timeoutMs);

    state.pending.set(id, { resolve, reject, timer, key });
    sendText(state, ws, frame);
  });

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

import { randomUUID } from 'node:crypto';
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
  TUNNEL_RETRY_MAX_MS,
  TUNNEL_RETRY_MIN_MS,
  TUNNEL_SILENCE_MS,
  WARN_EVERY_FAILURES,
} from './constants.mjs';
import {
  errorResponse,
  OP_PARAMS,
  parseFrame,
  primaryFrame,
  responseError,
} from './tunnel-protocol.mjs';

/**
 * @import {
 *   TunnelClient,
 *   TunnelClientOptions,
 *   TunnelStart,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} ClientState
 * @property {string} url - The tunnel URL
 * @property {string} token - The node token
 * @property {string} session - This process's session id
 * @property {WebSocket | null} socket - The current connection
 * @property {boolean} welcomed - Whether the primary welcomed it
 * @property {number} answering - The primary's calls being answered
 * @property {Map<number, { resolve: (value: any) => void, reject: (error: unknown) => void, timer: NodeJS.Timeout }>}
 * pending - This node's calls waiting for an answer
 */

/**
 * What `request` resolves to when a call should go over HTTPS instead: the
 * tunnel is down or full, or the primary said the answer would not fit.
 */
export const TUNNEL_FALLBACK = Symbol('tunnel fallback');

/** How long the WebSocket handshake may take. */
const HANDSHAKE_MS = 15_000;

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
 * The HTTP status a failed handshake got, from ws's error message.
 *
 * @param {unknown} error - The handshake error
 * @returns {number | null} The status, or null for a transport failure
 */
const handshakeStatus = error => {
  const match = /Unexpected server response: (\d{3})/.exec(
    String(/** @type {Error} */ (error)?.message)
  );

  return match ? Number(match[1]) : null;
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
    call.reject(unavailable('the tunnel to the primary closed'));
  }

  state.pending.clear();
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
  } catch (error) {
    reply = JSON.stringify(errorResponse(frame.id, error));
  } finally {
    state.answering -= 1;
  }

  if (ws.readyState === ws.OPEN) {
    ws.send(reply);
  }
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
    node.log.info({ resumed: frame.resumed }, 'tunnel to the primary up');
  } else if (frame.type === 'response') {
    settle(state, frame);
  } else if (state.answering >= TUNNEL_MAX_IN_FLIGHT) {
    const busy = unavailable('too many calls in flight');

    ws.send(JSON.stringify(errorResponse(frame.id, busy)));
  } else {
    void answer(state, ws, node, frame);
  }
};

/**
 * Opens one connection and resolves when it closes. The primary pings every
 * 15 s; a connection silent for longer than `silenceMs` is dropped, so a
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
    const ws = new WebSocket(state.url, {
      headers: {
        authorization: `Bearer ${state.token}`,
        'x-vespiary-node': node.nodeId,
      },
      maxPayload: TUNNEL_PRIMARY_FRAME_MAX,
      handshakeTimeout: HANDSHAKE_MS,
      followRedirects: false,
      perMessageDeflate: false,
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
      silence = setTimeout(
        () => ws.terminate(),
        node.silenceMs ?? TUNNEL_SILENCE_MS
      );
    };

    state.socket = ws;
    ws.on('open', () => {
      armSilence();
      ws.send(
        JSON.stringify({
          type: 'hello',
          session: state.session,
          version: VERSION,
          ...(announce ? { ops: Object.keys(node.handlers) } : {}),
        })
      );
    });
    ws.on('ping', armSilence);
    ws.on('message', (data, isBinary) => {
      const frame = parseFrame(primaryFrame, data, isBinary);

      if (!frame) {
        ws.close(4002, 'bad frame');

        return;
      }

      outcome.welcomed ||= frame.type === 'welcome';
      onFrame(state, ws, node, frame);
    });
    ws.on('error', error => {
      outcome.error = error;
    });
    ws.on('close', (code, reason) => {
      clearTimeout(silence);
      state.welcomed = false;
      state.socket = null;
      failPending(state);

      if (outcome.welcomed) {
        node.log.info(
          { code, reason: reason.toString() },
          'tunnel to the primary closed'
        );
      }

      resolve(outcome);
    });
  });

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

  node.log[loud ? 'warn' : 'debug']({ err: error, status, failures }, message);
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
 * after failures.
 *
 * @param {ClientState} state - The client
 * @param {TunnelStart} node - This node, its log and the timings
 * @param {AbortSignal} signal - Aborted by `stop`
 * @returns {Promise<void>}
 */
const loop = async (state, node, signal) => {
  const retryMinMs = node.retryMinMs ?? TUNNEL_RETRY_MIN_MS;
  const retryMaxMs = node.retryMaxMs ?? TUNNEL_RETRY_MAX_MS;
  let failures = 0;

  while (!signal.aborted) {
    // Asked before every hello: the primary may have been upgraded or
    // downgraded while the tunnel was down.
    const announce = await whetherToAnnounce(node);
    const outcome = await connectOnce(state, node, announce);

    failures = outcome.welcomed ? 0 : failures + 1;

    if (failures > 0 && !signal.aborted) {
      logFailure(node, { error: outcome.error, failures });
    }

    const steps = Math.min(Math.max(failures - 1, 0), MAX_BACKOFF_STEPS);

    try {
      await sleep(Math.min(retryMaxMs, retryMinMs * 2 ** steps), undefined, {
        signal,
        ref: false,
      });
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
 * @param {{ frame: string, id: number, timeoutMs: number }} call - The
 * encoded request, its id and its timeout
 * @returns {Promise<any>} The primary's answer, or `TUNNEL_FALLBACK`
 */
const sendRequest = (state, ws, { frame, id, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(unavailable('the primary did not answer over the tunnel'));
    }, timeoutMs);

    state.pending.set(id, { resolve, reject, timer });
    ws.send(frame);
  });

/**
 * A node's end of the tunnel: one outbound WebSocket to the primary,
 * authenticated with the node token, reconnecting with a backoff from 2 to
 * 60 s. It carries the node's satellite API calls (`request`) and answers the
 * primary's calls with the handlers `start` gets. Nothing listens
 * on the node.
 *
 * @param {TunnelClientOptions} options - The primary and the token
 * @returns {TunnelClient} The client
 */
export const createTunnelClient = options => {
  /** @type {ClientState} */
  const state = {
    url: tunnelUrl(options.primaryUrl),
    token: options.token,
    // One session per process: the primary tells a reconnect from a restart.
    session: randomUUID(),
    socket: null,
    welcomed: false,
    answering: 0,
    pending: new Map(),
  };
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
      state.socket?.close(1000, 'node stopping');
      await current?.done;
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
        timeoutMs: requestOptions.timeoutMs ?? PRIMARY_TIMEOUT_MS,
      });
    },
  };
};

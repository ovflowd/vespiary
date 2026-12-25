import {
  TUNNEL_MAX_IN_FLIGHT,
  TUNNEL_NODE_FRAME_MAX,
} from '#cluster/constants.mjs';
import {
  errorResponse,
  OP_PARAMS,
  responseError,
} from '#cluster/tunnel/protocol.mjs';
import { invalid, notFound, unavailable } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

/** @import { WebSocket } from 'ws' */
/** @import { ClientState } from '#cluster/tunnel/client-state.mjs' */
/** @import { TunnelStart } from '#cluster/types.d.ts' */

/**
 * What `request` resolves to when a call should go over HTTPS instead: the
 * tunnel is down or full, or the primary said the answer would not fit.
 */
export const TUNNEL_FALLBACK = Symbol('tunnel fallback');

/**
 * Fails every call in flight: the primary may or may not have run them, as
 * with a dropped HTTPS connection, and their callers retry.
 *
 * @param {ClientState} state - The client
 * @returns {void}
 */
export const failPending = state => {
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
export const sendText = (state, ws, text) => {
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
export const answer = async (state, ws, node, frame) => {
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
export const settle = (state, frame) => {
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
export const onFrame = (state, ws, node, frame) => {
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
export const helloFrame = (state, node, announce) =>
  JSON.stringify({
    type: 'hello',
    session: state.session,
    version: VERSION,
    ...(announce ? { ops: Object.keys(node.handlers) } : {}),
  });

/**
 * Sends one of this node's calls over the open tunnel.
 *
 * @param {ClientState} state - The client
 * @param {WebSocket} ws - The tunnel
 * @param {{ frame: string, id: number, key: string, timeoutMs: number }}
 * call - The encoded request, its id, its `METHOD /path` and its timeout
 * @returns {Promise<any>} The primary's answer, or `TUNNEL_FALLBACK`
 */
export const sendRequest = (state, ws, { frame, id, key, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      state.stats.count('requests', key, 'timeout');
      reject(unavailable('the primary did not answer over the tunnel'));
    }, timeoutMs);

    state.pending.set(id, { resolve, reject, timer, key });
    sendText(state, ws, frame);
  });

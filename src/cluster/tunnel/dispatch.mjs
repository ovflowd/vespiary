import { performance } from 'node:perf_hooks';

import {
  TUNNEL_MAX_IN_FLIGHT,
  TUNNEL_PRIMARY_FRAME_MAX,
} from '#cluster/constants.mjs';
import { refreshTimings, send } from '#cluster/tunnel/hub-state.mjs';
import {
  apiAnswer,
  BASE_TUNNEL_OPS,
  errorResponse,
} from '#cluster/tunnel/protocol.mjs';
import { conflict, unavailable } from '#core/errors.mjs';

/** @import { HubState } from '#cluster/tunnel/hub-state.mjs' */
/** @import { NodeTunnel, TunnelOp } from '#cluster/types.d.ts' */

/** Close codes in the private range, so a node can tell them apart. */
export const CLOSE = Object.freeze({
  replaced: 4000,
  revoked: 4001,
  badFrame: 4002,
  noHello: 4003,
});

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
export const dispatch = async (state, tunnel, frame, bytesIn) => {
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
export const onFrame = (state, tunnel, frame, bytesIn) => {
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
export const answers = (tunnel, op) =>
  /** @type {readonly string[]} */ (BASE_TUNNEL_OPS).includes(op) ||
  (tunnel.ops?.includes(op) ?? false);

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
export const callNode = async (state, { nodeId, op, params, timeoutMs }) => {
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

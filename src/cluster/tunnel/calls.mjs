import { unavailable } from '#core/errors.mjs';

import { TUNNEL_CALL_TIMEOUT_MS, TUNNEL_MAX_IN_FLIGHT } from '../constants.mjs';
import { OP_RESULTS, responseError } from './protocol.mjs';

/** @import { PendingCall } from './tunnel-types.d.ts' */
/** @import { CallBook, CallOutcome, TunnelOp } from './types.d.ts' */

/** @typedef {(nodeId: string, frame: unknown) => number} SendToNode */
/** @typedef {(nodeId: string, op: TunnelOp, outcome: CallOutcome, metrics: {ms:number,bytesIn:number,bytesOut:number}) => void} ObserveCall */

/** Counts nothing, for a book nobody keeps stats of. */
const IGNORE = () => {};

/**
 * Settles a call with a node's answer. What a node answers is untrusted:
 * only the op's own shape gets through.
 *
 * @param {string} nodeId - The node
 * @param {PendingCall} call - The call
 * @param {{frame:any,bytesIn:number}} answer - Response and frame size
 * @param {ObserveCall} observe - Counts how it ended
 * @returns {void}
 */
const settleCall = (nodeId, call, { frame, bytesIn }, observe) => {
  clearTimeout(call.timer);
  const metrics = {
    ms: Math.round(performance.now() - call.started),
    bytesIn,
    bytesOut: call.bytesOut,
  };

  if (!frame.ok) {
    observe(nodeId, call.op, 'failed', metrics);
    call.reject(responseError(frame.error));

    return;
  }

  const parsed = OP_RESULTS[call.op].safeParse(frame.result);

  if (parsed.success) {
    observe(nodeId, call.op, 'ok', metrics);
    call.resolve(parsed.data);
  } else {
    observe(nodeId, call.op, 'failed', metrics);
    call.reject(unavailable(`node ${nodeId} gave a malformed answer`));
  }
};

/**
 * Registers a call and sends it when the node's tunnel is open; otherwise it
 * waits for the next one.
 *
 * @param {{ pending: Map<number, PendingCall>, send: SendToNode, observe: ObserveCall }}
 * book - The node's calls, the sender and what counts how calls end
 * @param {{ nodeId: string, id: number, op: TunnelOp, params: Record<string, unknown>, timeoutMs: number }}
 * call - The call
 * @returns {Promise<any>} The node's answer
 */
const startCall = ({ pending, send, observe }, call) =>
  new Promise((resolve, reject) => {
    const { nodeId, id, op, params } = call;
    const timer = setTimeout(() => {
      pending.delete(id);
      observe(nodeId, op, 'timeout', {
        ms: Math.round(performance.now() - entry.started),
        bytesIn: 0,
        bytesOut: entry.bytesOut,
      });
      reject(unavailable(`node ${nodeId} did not answer in time`));
    }, call.timeoutMs);

    const entry = {
      op,
      params,
      resolve,
      reject,
      timer,
      started: performance.now(),
      bytesOut: 0,
    };
    pending.set(id, entry);
    entry.bytesOut = send(nodeId, { type: 'call', id, op, params });
  });

/**
 * The calls the primary waits on, per node. They live outside any one
 * connection: every op is safe to send twice (`TUNNEL_OPS`), so a call in
 * flight when a tunnel drops is sent again on the node's next tunnel, until
 * its own timeout.
 *
 * @param {SendToNode} send - Sends a frame on a node's current tunnel
 * @param {ObserveCall} [observe] - Counts how each call ended
 * @returns {CallBook} The book
 */
export const createCallBook = (send, observe = IGNORE) => {
  /** @type {Map<string, Map<number, PendingCall>>} */
  const calls = new Map();
  let nextId = 1;

  return {
    /**
     * Asks a node something.
     *
     * @param {string} nodeId - The node
     * @param {TunnelOp} op - What to ask
     * @param {Record<string, unknown>} params - The op's parameters
     * @param {number} [timeoutMs] - How long to wait, reconnects included
     * @returns {Promise<any>} The node's answer
     */
    call(nodeId, op, params, timeoutMs = TUNNEL_CALL_TIMEOUT_MS) {
      const pending = calls.get(nodeId) ?? new Map();

      if (pending.size >= TUNNEL_MAX_IN_FLIGHT) {
        return Promise.reject(
          unavailable(`too many calls waiting for node ${nodeId}`)
        );
      }

      const id = nextId;

      nextId += 1;
      calls.set(nodeId, pending);

      return startCall(
        { pending, send, observe },
        { nodeId, id, op, params, timeoutMs }
      );
    },

    /**
     * Settles a call with the node's answer; unknown ids are ignored.
     *
     * @param {string} nodeId - The node that answered
     * @param {any} frame - The response frame
     * @param {number} [bytesIn] - Answer size
     * @returns {void}
     */
    settle(nodeId, frame, bytesIn = 0) {
      const pending = calls.get(nodeId);
      const call = pending?.get(frame.id);

      if (pending && call) {
        pending.delete(frame.id);
        settleCall(nodeId, call, { frame, bytesIn }, observe);
      }
    },

    /**
     * Sends a node's waiting calls again, on its new tunnel.
     *
     * @param {string} nodeId - The node
     * @returns {void}
     */
    resend(nodeId) {
      for (const [id, call] of calls.get(nodeId) ?? []) {
        call.bytesOut += send(nodeId, {
          type: 'call',
          id,
          op: call.op,
          params: call.params,
        });
      }
    },

    /**
     * Fails every waiting call.
     *
     * @param {unknown} error - Why
     * @returns {void}
     */
    rejectAll(error) {
      for (const [nodeId, pending] of calls) {
        for (const call of pending.values()) {
          clearTimeout(call.timer);
          const metrics = {
            ms: Math.round(performance.now() - call.started),
            bytesIn: 0,
            bytesOut: call.bytesOut,
          };
          observe(nodeId, call.op, 'failed', metrics);
          call.reject(error);
        }
      }

      calls.clear();
    },

    /**
     * The node's calls waiting for an answer.
     *
     * @param {string} nodeId - The node
     * @returns {number} How many
     */
    inFlight: nodeId => calls.get(nodeId)?.size ?? 0,
  };
};

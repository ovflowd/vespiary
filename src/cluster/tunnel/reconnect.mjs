import { setTimeout as sleep } from 'node:timers/promises';

import { MAX_BACKOFF_STEPS, WARN_EVERY_FAILURES } from '#cluster/constants.mjs';
import { longestWait } from '#cluster/forward-port.mjs';
import {
  failureOf,
  handshakeStatus,
  timingsOf,
} from '#cluster/tunnel/client-state.mjs';
import { connectSafely } from '#cluster/tunnel/connect.mjs';

/** @import { ClientState } from '#cluster/tunnel/client-state.mjs' */
/** @import { TunnelStart } from '#cluster/types.d.ts' */

/**
 * Logs a failed connection: loudly the first time and every
 * `WARN_EVERY_FAILURES` after, quietly in between.
 *
 * @param {TunnelStart} node - This node
 * @param {{ error: unknown, failures: number }} failure - Why, and how many in
 * a row
 * @returns {void}
 */
export const logFailure = (node, { error, failures }) => {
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
export const whetherToAnnounce = async node => {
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
export const loop = async (state, node, signal) => {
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

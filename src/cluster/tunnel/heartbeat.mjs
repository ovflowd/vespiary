import { performance } from 'node:perf_hooks';

import { tunnelStillValid } from '#cluster/tunnel/auth.mjs';
import { CLOSE } from '#cluster/tunnel/dispatch.mjs';
import { nextPingIn, refreshTimings } from '#cluster/tunnel/hub-state.mjs';

/** @import { HubState } from '#cluster/tunnel/hub-state.mjs' */

/**
 * Pings every tunnel and drops the ones that missed the last pong, then
 * closes the ones whose token was revoked or whose node was removed. Every
 * ping goes out before the checks, so slow checks never delay one.
 *
 * @param {HubState} state - The hub
 * @returns {Promise<void>}
 */
export const tick = async state => {
  const pinged = [];

  for (const tunnel of state.tunnels.values()) {
    if (!tunnel.alive) {
      tunnel.closing = 'missed-pong';
      tunnel.ws.terminate();
      continue;
    }

    tunnel.alive = false;
    tunnel.pingAt = performance.eventLoopUtilization();
    tunnel.ws.ping();
    pinged.push(tunnel);
  }

  for (const tunnel of pinged) {
    try {
      const valid = await tunnelStillValid(state.ctx, tunnel);

      if (!valid) {
        tunnel.closing ??= 'revoked';
        tunnel.ws.close(CLOSE.revoked, 'token revoked or node removed');
      }
    } catch (error) {
      state.log.warn(
        { err: error, nodeId: tunnel.nodeId },
        'tunnel check failed'
      );
    }
  }
};

/**
 * Runs a ping round every `pingMs`, reading the interval again before each
 * wait: a shorter `cluster.tunnel.pingSec` applies at the next round, a
 * longer one once every open tunnel was welcomed with it (`nextPingIn`).
 *
 * @param {HubState} state - The hub
 * @returns {Promise<void>}
 */
export const scheduleTick = async state => {
  await refreshTimings(state);

  if (state.stopped) {
    return;
  }

  state.ticker = setTimeout(async () => {
    await tick(state);
    void scheduleTick(state);
  }, nextPingIn(state));
  state.ticker.unref();
};

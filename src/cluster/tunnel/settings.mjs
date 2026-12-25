import {
  STALE_AFTER_MS,
  TUNNEL_CALL_TIMEOUT_MS,
  TUNNEL_PING_MS,
  TUNNEL_RETRY_MAX_MS,
  TUNNEL_RETRY_MIN_MS,
  TUNNEL_SILENCE_MS,
} from '../constants.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ClientTimings, HubTimings } from '../types.d.ts' */

/** The timings with no `cluster.tunnel` settings to read. */
const DEFAULTS = Object.freeze({
  pingMs: TUNNEL_PING_MS,
  graceMs: STALE_AFTER_MS,
  callTimeoutMs: TUNNEL_CALL_TIMEOUT_MS,
  silenceMs: TUNNEL_SILENCE_MS,
  retryMinMs: TUNNEL_RETRY_MIN_MS,
  retryMaxMs: TUNNEL_RETRY_MAX_MS,
});

/**
 * This node's `cluster.tunnel` settings in ms, read through the settings
 * cache so a change applies at the next ping, call or connection. A store
 * that cannot answer leaves the defaults.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The services
 * @returns {Promise<HubTimings & ClientTimings>} The timings
 */
export const tunnelTimings = async ctx => {
  try {
    const { tunnel } = await ctx.services.settings.get('cluster');

    return {
      pingMs: tunnel.pingSec * 1000,
      graceMs: tunnel.graceSec * 1000,
      callTimeoutMs: tunnel.callTimeoutSec * 1000,
      silenceMs: tunnel.silenceSec * 1000,
      retryMinMs: tunnel.retryMinSec * 1000,
      retryMaxMs: tunnel.retryMaxSec * 1000,
    };
  } catch {
    return { ...DEFAULTS };
  }
};

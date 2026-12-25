/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Records a satellite's tunnel coming up or going down in the log, without
 * holding up the tunnel: a store that fails only costs the entry.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Logger} log - The hub's log
 * @param {string} nodeId - The satellite
 * @param {{ state: 'up' | 'down', resumed?: boolean }} change - What happened
 * @returns {Promise<void>}
 */
export const recordTunnel = async (ctx, log, nodeId, change) => {
  try {
    await ctx.services.logs.record('node.tunnel', {
      subject: { kind: 'node', id: nodeId },
      data: { nodeId, ...change },
    });
  } catch (error) {
    log.warn({ err: error, nodeId }, 'could not record the tunnel change');
  }
};

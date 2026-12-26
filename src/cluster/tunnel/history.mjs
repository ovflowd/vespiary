import { isLoopbackAddress } from '#core/net.mjs';

import { rememberChange } from './hub-state.mjs';
import { recordTunnel } from './log.mjs';
import { closeReason } from './stats.mjs';

/** @import { HubState } from './hub-state.mjs' */
/** @import { NodeTunnel,TunnelHub } from '../types.d.ts' */

/** Translate only local signals and protocol codes, never peer text.
 * @param {string|null} closing - Local cause
 * @param {number} code - Socket close code
 * @param {boolean} [resumed] - Replaced by the same satellite process
 * @returns {"drained and removed" | "heartbeat timeout" | "invalid frame" | "network lost" | "node restarted" | "primary restarted" | "token revoked"} Plain session category
 */
export const sessionReason = (closing, code, resumed = false) => {
  switch (closing ?? closeReason(code)) {
    case 'shutdown':
      return 'primary restarted';
    case 'removed':
      return 'drained and removed';
    case 'revoked':
      return 'token revoked';
    case 'missed-pong':
      return 'heartbeat timeout';
    case 'replaced':
      return resumed ? 'network lost' : 'node restarted';
    case 'going-away':
      return 'node restarted';
    case 'bad-frame':
      return 'invalid frame';
    default:
      return code === 1000 ? 'node restarted' : 'network lost';
  }
};

/** Serialize changes without delaying the welcome or a replacement.
 * @param {HubState} state - Listener
 * @param {()=>Promise<void>} write - One transition
 */
const enqueue = (state, write) => {
  const previous = state.writes;
  state.writes = (async () => {
    try {
      await previous;
      await write();
    } catch (err) {
      state.log.warn({ err }, 'could not record tunnel session');
    }
  })();
};

/** Record a hello before announcing the connection.
 * @param {HubState} state - Listener
 * @param {NodeTunnel} tunnel - New connection
 * @param {boolean} resumed - Same satellite process
 */
export const opened = (state, tunnel, resumed) => {
  const { nodeId, peer, version } = tunnel;
  const family = peer.ip.replace(/^::ffff:/u, '').includes(':')
    ? 'IPv6'
    : 'IPv4';
  const kind = peer.ip.startsWith('ssh://') ? 'SSH' : family;
  const reconnect = resumed ? 'resumed' : 'reconnected';
  enqueue(state, async () => {
    const first = await state.ctx.services.tunnelSessions.open({
      id: tunnel.historyId,
      nodeId,
      since: tunnel.since,
      remote: isLoopbackAddress(peer.ip) ? 'loopback' : kind,
      version,
    });
    if (!first) {
      state.reconnects.set(nodeId, tunnel.since);
    }
    rememberChange(
      state,
      nodeId,
      'connected',
      first ? 'first connection' : reconnect
    );
    await recordTunnel(state.ctx, state.log, nodeId, { state: 'up', resumed });
  });
};

/** Record the close before notifying subscribers.
 * @param {HubState} state - Listener
 * @param {NodeTunnel} tunnel - Ending connection
 * @param {number} code - Close code
 * @param {boolean} [resumed] - Replaced by the same satellite process
 */
export const ended = (state, tunnel, code, resumed) => {
  const reason = tunnel.closing ?? closeReason(code);
  const end = {
    id: tunnel.historyId,
    at: state.ctx.clock.now(),
    code,
    reason: sessionReason(tunnel.closing, code, resumed),
    min: tunnel.minMs,
    max: tunnel.maxMs,
  };
  enqueue(state, async () => {
    await state.ctx.services.tunnelSessions.close(end);
    rememberChange(state, tunnel.nodeId, 'disconnected', reason);
    if (tunnel.closing !== 'replaced' && !state.stopped) {
      await recordTunnel(state.ctx, state.log, tunnel.nodeId, {
        state: 'down',
      });
    }
  });
};

/** Include ping samples still held by live sockets.
 * @param {HubState} state - Listener
 * @param {Parameters<TunnelHub['history']>[0]} query - Filters
 * @returns {ReturnType<TunnelHub['history']>} Session page
 */
export const history = async (state, query) => {
  const { ctx, tunnels } = state;
  await state.writes;
  const page = await ctx.services.tunnelSessions.page(query);
  for (const row of page.sessions) {
    const live = tunnels.get(row.nodeId);
    if (live && live.historyId === row.id) {
      row.minMs = live.minMs;
      row.maxMs = live.maxMs;
    }
  }
  return page;
};

/** Read the tracking start after pending transitions have reached the store.
 * @param {HubState} state - Listener
 * @returns {ReturnType<TunnelHub['summary']>} Listener snapshot
 */
export const snapshot = async state => {
  await state.writes;
  const trackedSince = await state.ctx.services.tunnelSessions.oldest();
  return {
    listening: !state.stopped,
    trackedSince,
    traffic: state.traffic.view(),
    events: state.events.slice(),
  };
};

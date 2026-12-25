import {
  STALE_AFTER_MS,
  TUNNEL_CALL_TIMEOUT_MS,
  TUNNEL_HELLO_MS,
  TUNNEL_PING_MS,
  TUNNEL_STATS_NODES,
} from './constants.mjs';
import { createCallBook } from './tunnel-calls.mjs';
import { tunnelTimings } from './tunnel-settings.mjs';
import { createLinkStats } from './tunnel-stats.mjs';
import { createTraffic } from './tunnel-traffic.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   CallBook,
 *   HubTimings,
 *   HubTunnelView,
 *   LinkStats,
 *   NodeTunnel,
 *   TunnelHubOptions,
 *   TunnelInfo,
 *   TunnelOp,
 *   TunnelState,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} HubState
 * @property {ModuleContext} ctx - The module context
 * @property {Logger} log - The hub's log
 * @property {TunnelHubOptions['inject']} inject - Runs an API request
 * @property {Map<string, NodeTunnel>} tunnels - The open tunnel of each node
 * @property {Map<string, ClosedTunnel>} closed - The last session of each
 * node whose tunnel dropped, with what it announced
 * @property {CallBook} calls - The primary's calls waiting on nodes
 * @property {Map<string, LinkStats>} stats - What each node's tunnels saw
 * since this daemon started
 * @property {ReturnType<typeof createTraffic>} traffic - Rolling totals
 * @property {{nodeId:string,at:number,event:string,reason:string}[]} events - Recent changes
 * @property {Map<string,number>} reconnects - Last reconnect by node
 * @property {Promise<void>} writes - Ordered session changes
 * @property {number} startedAt - When the hub started
 * @property {HubTimings} timings - The ping interval (told to nodes), the
 * grace period and the calls' timeout, from the settings
 * @property {Partial<HubTimings>} fixed - The timings the hub was given,
 * which win over the settings
 * @property {number} helloMs - How long a tunnel may take to say hello
 * @property {NodeJS.Timeout | null} ticker - The next ping round
 * @property {boolean} stopped - Whether the hub closed
 */

/**
 * @typedef {object} ClosedTunnel
 * @property {string} session - The node's session
 * @property {number} closedAt - When its tunnel dropped
 * @property {string} version - Its Vespiary version
 * @property {TunnelOp[] | null} ops - The ops it announced
 * @property {string} ip - Where it connected from
 */

/** Keep a short history across satellites independent of per-link stats.
 * @param {HubState} state - The hub
 * @param {string} nodeId - Satellite id
 * @param {'connected'|'disconnected'} event - Change of state
 * @param {string} reason - Local label, never peer text
 */
export const rememberChange = (state, nodeId, event, reason) => {
  state.events.unshift({ nodeId, event, reason, at: state.ctx.clock.now() });
  state.events.splice(20);
};

/**
 * Retain only the most recently closed sessions.
 *
 * @param {HubState} state - The hub
 * @param {NodeTunnel} tunnel - The disconnected tunnel
 */
export const rememberClosed = (state, tunnel) => {
  state.closed.set(tunnel.nodeId, {
    session: tunnel.session,
    closedAt: state.ctx.clock.now(),
    version: tunnel.version,
    ops: tunnel.ops,
    ip: tunnel.peer.ip,
  });
  // The number of simultaneous connections can exceed the stats limit.
  if (state.closed.size > TUNNEL_STATS_NODES) {
    const oldest = state.closed.keys().next().value;
    if (oldest !== undefined) {
      state.closed.delete(oldest);
    }
  }
};

/**
 * A node's stats, made on first sight. Past `limit` the one whose tunnel is
 * down and was the longest quiet is forgotten.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @param {number} [limit] - The most nodes kept
 * @returns {LinkStats} Its stats
 */
export const statsOf = (state, nodeId, limit = TUNNEL_STATS_NODES) => {
  const known = state.stats.get(nodeId);

  if (known) {
    return known;
  }

  if (state.stats.size >= limit) {
    const [oldest] = [...state.stats]
      .filter(([id]) => !state.tunnels.has(id))
      .toSorted(([, a], [, b]) => a.lastActive() - b.lastActive());

    if (oldest) {
      state.stats.delete(oldest[0]);
      state.closed.delete(oldest[0]);
      state.reconnects.delete(oldest[0]);
    }
  }

  const stats = createLinkStats(state.ctx.clock, state.traffic);

  state.stats.set(nodeId, stats);

  return stats;
};

/**
 * The hub's timings now: the ones it was given, else the settings.
 *
 * @param {HubState} state - The hub
 * @returns {Promise<HubTimings>} The timings, also kept on the state
 */
export const refreshTimings = async state => {
  const read = await tunnelTimings(state.ctx);

  state.timings = {
    pingMs: state.fixed.pingMs ?? read.pingMs,
    graceMs: state.fixed.graceMs ?? read.graceMs,
    callTimeoutMs: state.fixed.callTimeoutMs ?? read.callTimeoutMs,
  };

  return state.timings;
};

/**
 * Whether a node's tunnel is up, dropped within the grace period (calls
 * wait for it), or down.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @returns {TunnelState} The state
 */
export const stateOf = (state, nodeId) => {
  if (state.tunnels.has(nodeId)) {
    return 'connected';
  }

  const recent = state.closed.get(nodeId);
  const within =
    recent !== undefined &&
    state.ctx.clock.now() - recent.closedAt < state.timings.graceMs;

  return within ? 'reconnecting' : 'down';
};

/**
 * A node's tunnel, for status views.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @returns {TunnelInfo} Whether it is up, since when, the version of its
 * current or last tunnel (null for a node not seen since this daemon
 * started), what it answers beyond the base ops (null for an older node) and
 * its last round trip
 */
export const tunnelInfo = (state, nodeId) => {
  const tunnel = state.tunnels.get(nodeId);
  const latencyMs = state.stats.get(nodeId)?.lastRoundTrip() ?? null;

  if (tunnel) {
    const { since, version, ops } = tunnel;

    return {
      connected: true,
      state: 'connected',
      since,
      version,
      ops,
      latencyMs,
    };
  }

  const recent = state.closed.get(nodeId);

  return {
    connected: false,
    state: stateOf(state, nodeId),
    since: null,
    version: recent?.version ?? null,
    ops: recent?.ops ?? null,
    latencyMs: null,
  };
};

/**
 * Who a node's tunnel is, from the open one or else the last: since when it
 * is up or down, the address it came from, its version and its ops.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @returns {Pick<HubTunnelView, 'since' | 'downSince' | 'remoteAddress' | 'version' | 'ops'>}
 * The facts, nulls for a node never seen here
 */
const connection = (state, nodeId) => {
  const tunnel = state.tunnels.get(nodeId);

  if (tunnel) {
    const { since, version, ops } = tunnel;

    return {
      since,
      downSince: null,
      remoteAddress: tunnel.peer.ip,
      version,
      ops,
    };
  }

  const recent = state.closed.get(nodeId);

  return {
    since: null,
    downSince: recent?.closedAt ?? null,
    remoteAddress: recent?.ip ?? null,
    version: recent?.version ?? null,
    ops: recent?.ops ?? null,
  };
};

/**
 * The open tunnel's last pong and how long ago it was.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @param {number} pingMs - How often the hub pings
 * @returns {HubTunnelView['heartbeat']} The heartbeat
 */
const heartbeatOf = (state, nodeId, pingMs) => {
  const lastPongAt = state.tunnels.get(nodeId)?.lastPongAt ?? null;
  const ageMs = lastPongAt === null ? null : state.ctx.clock.now() - lastPongAt;

  return { pingMs, lastPongAt, ageMs };
};

/**
 * A clock stopped at the hub's start, for the empty stats of a node it never
 * saw.
 *
 * @param {HubState} state - The hub
 * @returns {{ now: () => number }} The clock
 */
const sinceStart = state => ({
  /**
   * When the hub started.
   *
   * @returns {number} The time
   */
  now: () => state.startedAt,
});

/**
 * Everything the hub saw of a node's tunnel since this daemon started, for
 * its owners: never a payload or a token. A node it never saw has empty
 * stats, counted from the hub's start.
 *
 * @param {HubState} state - The hub
 * @param {string} nodeId - The node
 * @returns {Promise<HubTunnelView>} The view
 */
export const tunnelView = async (state, nodeId) => {
  const timings = await refreshTimings(state);
  const stats = state.stats.get(nodeId) ?? createLinkStats(sinceStart(state));

  return {
    nodeId,
    state: stateOf(state, nodeId),
    ...connection(state, nodeId),
    heartbeat: heartbeatOf(state, nodeId, timings.pingMs),
    inFlight: {
      calls: state.calls.inFlight(nodeId),
      requests: state.tunnels.get(nodeId)?.requests ?? 0,
    },
    timings,
    ...stats.view(),
  };
};

/**
 * How long until the next ping round: the hub's interval, but never longer
 * than the one an open tunnel was welcomed with, whose silence limit it
 * sets. A longer interval reaches each tunnel when it reconnects.
 *
 * @param {HubState} state - The hub
 * @returns {number} The wait in ms
 */
export const nextPingIn = state =>
  Math.min(
    state.timings.pingMs,
    ...[...state.tunnels.values()].map(tunnel => tunnel.pingMs)
  );

/**
 * Sends a frame when the socket is still open.
 *
 * @param {Pick<NodeTunnel, 'ws' | 'stats'>} tunnel - The tunnel
 * @param {unknown} frame - The frame
 * @returns {number} Bytes sent, zero if closed
 */
export const send = ({ ws, stats }, frame) => {
  if (ws.readyState !== ws.OPEN) {
    return 0;
  }

  const text = typeof frame === 'string' ? frame : JSON.stringify(frame);

  ws.send(text);
  const size = Buffer.byteLength(text);
  stats.frame('out', size);
  return size;
};

/**
 * The shared state of a new hub.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {TunnelHubOptions} options - The API's inject and the timings
 * @returns {HubState} The state
 */
export const hubState = (ctx, options) => {
  /** @type {Map<string, NodeTunnel>} */
  const tunnels = new Map();
  /** @type {Map<string, LinkStats>} */
  const stats = new Map();
  const traffic = createTraffic(ctx.clock);
  const fixed = {
    pingMs: options.pingMs,
    graceMs: options.graceMs,
    callTimeoutMs: options.callTimeoutMs,
  };

  return {
    ctx,
    log: ctx.log.child({ component: 'tunnel-hub' }),
    inject: options.inject,
    tunnels,
    closed: new Map(),
    stats,
    startedAt: ctx.clock.now(),
    traffic,
    events: [],
    writes: Promise.resolve(),
    reconnects: new Map(),
    calls: createCallBook(
      /**
       * Sends a frame on a node's current tunnel.
       *
       * @param {string} nodeId - The node
       * @param {unknown} frame - The frame
       * @returns {number} Bytes sent
       */
      (nodeId, frame) => {
        const tunnel = tunnels.get(nodeId);

        return tunnel ? send(tunnel, frame) : 0;
      },
      (nodeId, op, outcome, metrics) => {
        // The link may have been evicted while this call was pending.
        traffic.count('calls', op, outcome, metrics);
        stats.get(nodeId)?.count('calls', op, outcome);
      }
    ),
    timings: {
      pingMs: fixed.pingMs ?? TUNNEL_PING_MS,
      graceMs: fixed.graceMs ?? STALE_AFTER_MS,
      callTimeoutMs: fixed.callTimeoutMs ?? TUNNEL_CALL_TIMEOUT_MS,
    },
    fixed,
    helloMs: options.helloMs ?? TUNNEL_HELLO_MS,
    ticker: null,
    stopped: false,
  };
};

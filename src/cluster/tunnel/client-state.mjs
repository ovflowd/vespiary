import { randomUUID } from 'node:crypto';

import { scrubText } from '#services/logs/redaction.mjs';

import {
  TUNNEL_RETRY_MAX_MS,
  TUNNEL_RETRY_MIN_MS,
  TUNNEL_SILENCE_MS,
} from '../constants.mjs';
import { createLinkStats } from './stats.mjs';

/** @import { WebSocket } from 'ws' */
/**
 * @import {
 *   ClientTimings,
 *   ClientTunnelView,
 *   LinkStats,
 *   TunnelStart,
 * } from '../types.d.ts'
 */

/**
 * @typedef {object} ClientState
 * @property {string} url - The tunnel URL
 * @property {string} token - The node token
 * @property {string} session - This process's session id
 * @property {WebSocket | null} socket - The current connection
 * @property {boolean} welcomed - Whether the primary welcomed it
 * @property {number} answering - The primary's calls being answered
 * @property {Map<number, { resolve: (value: any) => void, reject: (error: unknown) => void, timer: NodeJS.Timeout, key: string }>}
 * pending - This node's calls waiting for an answer
 * @property {LinkStats} stats - What this node saw of its tunnel
 * @property {ClientTunnelView['state']} phase - Where the connection loop is
 * @property {number | null} since - When the primary welcomed the current
 * connection
 * @property {number | null} pingMs - The primary's ping interval, from its
 * welcome
 * @property {number | null} lastPingAt - When the primary last pinged
 * @property {string | null} closing - Why this node is closing the
 * connection, when it knows better than the close code
 * @property {ClientTimings} timings - The timings of the current connection
 * @property {{ failures: number, delayMs: number | null, nextAt: number | null }}
 * retry - Failed connections in a row and the wait before the next
 * @property {ClientTunnelView['lastError']} lastError - Why the last
 * connection failed
 */

/** The most of a failed connection's error message kept for its status. */
const ERROR_TEXT_MAX = 200;

/**
 * A client's state before it connects.
 *
 * @param {string} url - The tunnel URL
 * @param {string} token - The node token
 * @returns {ClientState} The state
 */
export const clientState = (url, token) => ({
  url,
  token,
  // One session per process: the primary tells a reconnect from a restart.
  session: randomUUID(),
  socket: null,
  welcomed: false,
  answering: 0,
  pending: new Map(),
  stats: createLinkStats({ now: Date.now }),
  // The satellite starts the tunnel once it joined the primary.
  phase: 'waiting',
  since: null,
  pingMs: null,
  lastPingAt: null,
  closing: null,
  timings: {
    silenceMs: TUNNEL_SILENCE_MS,
    retryMinMs: TUNNEL_RETRY_MIN_MS,
    retryMaxMs: TUNNEL_RETRY_MAX_MS,
  },
  retry: { failures: 0, delayMs: null, nextAt: null },
  lastError: null,
});

/**
 * A URL without any user name or password in it, to show.
 *
 * @param {string} url - The URL
 * @returns {string} The URL, bare
 */
export const bareUrl = url => {
  const parsed = new URL(url);

  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';

  return parsed.href;
};

/**
 * The HTTP status a failed handshake got, from ws's error message.
 *
 * @param {unknown} error - The handshake error
 * @returns {number | null} The status, or null for a transport failure
 */
export const handshakeStatus = error => {
  const match = /Unexpected server response: (\d{3})/.exec(
    String(/** @type {Error} */ (error)?.message)
  );

  return match ? Number(match[1]) : null;
};

/**
 * How long this node waits for a ping before it drops the connection: its
 * own `silenceMs`, but never under three of the primary's ping intervals, so
 * a primary set to ping less often does not look silent.
 *
 * @param {ClientState} state - The client
 * @returns {number} The wait in ms
 */
export const silenceOf = state =>
  Math.max(state.timings.silenceMs, (state.pingMs ?? 0) * 3);

/**
 * Why a connection failed, for the tunnel's status: the HTTP status of a
 * refused handshake, or the transport error's message, cut short.
 *
 * @param {unknown} error - The failure
 * @returns {ClientTunnelView['lastError']} The error, null without one
 */
export const failureOf = error => {
  if (!error) {
    return null;
  }

  const message = scrubText(
    String(/** @type {Error} */ (error)?.message ?? error),
    ERROR_TEXT_MAX
  );

  return { at: Date.now(), status: handshakeStatus(error), message };
};

/**
 * This node's timings for the next connection: the ones `start` was given,
 * else its `cluster.tunnel` settings.
 *
 * @param {TunnelStart} node - This node
 * @returns {Promise<ClientTimings>} The timings
 */
export const timingsOf = async node => {
  /** @type {Partial<ClientTimings> | undefined} */
  let read;

  try {
    read = await node.timings?.();
  } catch {
    read = undefined;
  }

  return {
    silenceMs: node.silenceMs ?? read?.silenceMs ?? TUNNEL_SILENCE_MS,
    retryMinMs: node.retryMinMs ?? read?.retryMinMs ?? TUNNEL_RETRY_MIN_MS,
    retryMaxMs: node.retryMaxMs ?? read?.retryMaxMs ?? TUNNEL_RETRY_MAX_MS,
  };
};

/**
 * What this node saw of its tunnel: never the token or a payload, and the
 * primary's URL without any credentials in it.
 *
 * @param {ClientState} state - The client
 * @returns {ClientTunnelView} The view
 */
export const clientView = state => {
  const now = Date.now();

  return {
    state: state.phase,
    primary: bareUrl(state.url),
    since: state.since,
    heartbeat: {
      pingMs: state.pingMs,
      lastPingAt: state.lastPingAt,
      ageMs: state.lastPingAt === null ? null : now - state.lastPingAt,
      silenceMs: silenceOf(state),
    },
    retry: {
      ...state.retry,
      minMs: state.timings.retryMinMs,
      maxMs: state.timings.retryMaxMs,
    },
    lastError: state.lastError,
    inFlight: { requests: state.pending.size, answering: state.answering },
    ...state.stats.view(),
  };
};

import { bindOperations } from '#services/utils.mjs';

import {
  MAX_SESSIONS,
  MAX_SESSIONS_PER_OWNER,
  SESSION_IDLE_MS,
} from './constants.mjs';

/** @import { McpSession, McpSessions } from './types.d.ts' */

/** @typedef {{ sessions: Map<string, McpSession>, max: number, perOwner: number, idleMs: number }} SessionTable */

/**
 * Forgets a session and closes its transport.
 *
 * @param {SessionTable} table - The sessions
 * @param {McpSession} session - The session
 * @returns {Promise<void>}
 */
const end = async (table, session) => {
  table.sessions.delete(session.id);
  await session.close();
};

/**
 * Ends sessions idle past the limit: their client left, or their token was
 * revoked.
 *
 * @param {SessionTable} table - The sessions
 * @param {number} now - The time now, in ms
 * @returns {Promise<void>}
 */
const endIdle = async (table, now) => {
  for (const session of table.sessions.values()) {
    if (now - session.lastSeen > table.idleMs) {
      await end(table, session);
    }
  }
};

/**
 * The sessions of each owner, least recently used first.
 *
 * @param {SessionTable} table - The sessions
 * @returns {Map<string, McpSession[]>} The sessions by owner
 */
const byOwner = table => {
  /** @type {Map<string, McpSession[]>} */
  const owners = new Map();
  const oldestFirst = [...table.sessions.values()].toSorted(
    (a, b) => a.lastSeen - b.lastSeen
  );

  for (const session of oldestFirst) {
    owners.set(session.owner, [...(owners.get(session.owner) ?? []), session]);
  }

  return owners;
};

/**
 * The session to end so another fits: the least recently used of the owner
 * holding the most, so one client opening sessions in a loop ends its own
 * before anyone else's.
 *
 * @param {SessionTable} table - The sessions
 * @returns {McpSession | undefined} The session
 */
const evictee = table => {
  const [most] = [...byOwner(table).values()].toSorted(
    (a, b) =>
      b.length - a.length || (a[0]?.lastSeen ?? 0) - (b[0]?.lastSeen ?? 0)
  );

  return most?.[0];
};

/**
 * Ends sessions idle past the limit, then makes room for one more session
 * of `owner`: its own least recently used ones while it holds its share,
 * then, while the node is full, the least recently used session of whoever
 * holds the most.
 *
 * @param {SessionTable} table - The sessions
 * @param {number} now - The time now, in ms
 * @param {string} owner - Who opens the next session
 * @returns {Promise<void>}
 */
const sweep = async (table, now, owner) => {
  await endIdle(table, now);

  const own = byOwner(table).get(owner) ?? [];
  const overShare = Math.max(0, own.length - table.perOwner + 1);

  for (const session of own.slice(0, overShare)) {
    await end(table, session);
  }

  while (table.sessions.size >= table.max) {
    const session = evictee(table);

    if (!session) {
      return;
    }

    await end(table, session);
  }
};

/**
 * Ends every session, when the daemon stops.
 *
 * @param {SessionTable} table - The sessions
 * @returns {Promise<void>}
 */
const closeAll = async table => {
  for (const session of table.sessions.values()) {
    await end(table, session);
  }
};

/**
 * A session by id.
 *
 * @param {SessionTable} table - The sessions
 * @param {string} id - The session id
 * @returns {McpSession | undefined} The session
 */
const get = (table, id) => table.sessions.get(id);

/**
 * Keeps a session that just began.
 *
 * @param {SessionTable} table - The sessions
 * @param {McpSession} session - The session
 * @returns {void}
 */
const add = (table, session) => {
  table.sessions.set(session.id, session);
};

/**
 * Forgets a session its client ended.
 *
 * @param {SessionTable} table - The sessions
 * @param {string} id - The session id
 * @returns {void}
 */
const remove = (table, id) => {
  table.sessions.delete(id);
};

/**
 * How many sessions this node holds.
 *
 * @param {SessionTable} table - The sessions
 * @returns {number} The count
 */
const size = table => table.sessions.size;

/**
 * The MCP sessions this node holds, in memory: only clients that can
 * confirm destructive steps (elicitation) get one, because a confirmation
 * travels on the stream of the call that asked. A session lives on the node
 * that started it; another node answers its id with 404, and the client
 * starts a new one, as the transport spec says.
 *
 * @param {{ max?: number, perOwner?: number, idleMs?: number }} [limits]
 * - How many sessions at most, in all and per owner, and how long one may
 * sit idle
 * @returns {McpSessions} The sessions
 */
export const createSessions = (limits = {}) =>
  bindOperations(
    {
      sessions: new Map(),
      max: limits.max ?? MAX_SESSIONS,
      perOwner: limits.perOwner ?? MAX_SESSIONS_PER_OWNER,
      idleMs: limits.idleMs ?? SESSION_IDLE_MS,
    },
    { get, add, remove, size, endIdle, sweep, closeAll }
  );

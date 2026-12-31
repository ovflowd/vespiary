/**
 * What a move or a restore reads and writes in the database itself. The daemon
 * is stopped then, so these take a store and no services.
 */
import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';
import { toJson } from '#store/columns.mjs';

import { ACTIVE_STATES_SQL, LIVE_NODE_MS } from './constants.mjs';

/** @import { Queryable } from '#store/types.d.ts' */
/** @import { StoreUse } from './restore-types.d.ts' */

/**
 * How many jobs run, or are about to.
 *
 * @param {Queryable} db - The database
 * @returns {Promise<number>} The count
 */
export const runningJobs = async db => {
  const row = await db.get(
    `SELECT COUNT(*) AS n FROM jobs WHERE state IN ${ACTIVE_STATES_SQL}`
  );

  return Number(row?.n);
};

/**
 * The other nodes that keep their data in this database.
 *
 * @param {Queryable} db - The database
 * @param {string} nodeId - This node
 * @returns {Promise<string[]>} Their names
 */
export const otherMembers = async (db, nodeId) => {
  const rows = await db.all(
    "SELECT name FROM nodes WHERE role = 'member' AND id <> ? ORDER BY name",
    [nodeId]
  );

  return rows.map(row => String(row.name));
};

/**
 * The other nodes that use a PostgreSQL database right now, by its clock. A
 * satellite does not: it goes through its primary.
 *
 * @param {Queryable} db - The database
 * @param {string} nodeId - This node, which was just stopped
 * @returns {Promise<string[]>} Their names
 */
export const liveNodes = async (db, nodeId) => {
  const rows = await db.all(
    `SELECT name FROM nodes WHERE role <> 'satellite' AND id <> ?
       AND last_seen_at > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint - ? ORDER BY name`,
    [nodeId, LIVE_NODE_MS]
  );

  return rows.map(row => String(row.name));
};

/**
 * What moves on when a daemon runs on a database, to tell whether one did.
 *
 * @param {Queryable} db - The database
 * @returns {Promise<StoreUse>} The newest heartbeat, event and audit entry
 */
export const readUse = async db => {
  const row = await db.get(
    `SELECT (SELECT COALESCE(MAX(last_seen_at), 0) FROM nodes) AS seen,
       (SELECT COALESCE(MAX(id), 0) FROM events) AS events,
       (SELECT published FROM audit_counter) AS audit`
  );

  return {
    seen: Number(row?.seen),
    events: Number(row?.events),
    audit: Number(row?.audit),
  };
};

/**
 * Notes in the audit log what was done to the database.
 *
 * @param {Queryable} db - The database
 * @param {string} action - Such as `store.move`
 * @param {Record<string, unknown>} data - What it was
 * @param {{ actor: string, via: string }} [by] - Who did it, the server's
 * command unless named
 * @returns {Promise<void>}
 */
export const recordStoreAudit = async (
  db,
  action,
  data,
  { actor, via } = { actor: 'cli', via: 'cli' }
) => {
  await db.run(
    'INSERT INTO audit (id, at, actor, via, action, data) VALUES (?, ?, ?, ?, ?, ?)',
    [newId(ID_PREFIX.audit), Date.now(), actor, via, action, toJson(data)]
  );
};

/**
 * Which PostgreSQL database a connection is to, however its URL spells it.
 *
 * @param {Queryable} db - The database
 * @returns {Promise<string>} The server's start, the database and the schema
 */
export const databaseIdentity = async db => {
  const row = await db.get(
    'SELECT pg_postmaster_start_time()::text AS started, current_database() AS name, current_schema() AS schema'
  );

  return `${row?.started} ${row?.name} ${row?.schema}`;
};

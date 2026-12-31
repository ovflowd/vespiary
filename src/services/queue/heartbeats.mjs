import { setImmediate } from 'node:timers/promises';

import { conflict } from '#core/errors.mjs';
import { sqlList } from '#store/sql.mjs';

import { ACTIVE_STATES_SQL } from '../constants.mjs';
import { heartbeat } from './active.mjs';

/** @import { QueueDeps } from '../types.d.ts' */

/** @typedef {{ id: string, token: string }} Lease A job and its lease token */
/** @typedef {ReturnType<typeof heartbeat>} Beat */

/**
 * @param {string} id - The job
 * @param {string} token - The lease token
 * @returns {string} The same text for the same lease
 */
const keyOf = (id, token) => `${id} ${token}`;

/**
 * The condition keeping the jobs that some leases still hold.
 *
 * @param {Lease[]} leases - The jobs and their tokens
 * @returns {{ held: string, params: string[] }} The condition and its values
 */
const heldBy = leases => {
  const ids = leases.map(({ id }) => id);

  return {
    held: `id IN ${sqlList(ids)}
       AND (id, lease_token) IN (VALUES ${leases.map(() => '(?, ?)').join(', ')})
       AND state IN ${ACTIVE_STATES_SQL}`,
    params: [...ids, ...leases.flatMap(({ id, token }) => [id, token])],
  };
};

/**
 * Extends several leases in one statement, so they share one write to the
 * disk. A job that another transaction changes right now is left out: waiting
 * for it would hold up all others.
 *
 * @param {QueueDeps} deps - The store, clock and lease TTL
 * @param {Lease[]} leases - The jobs and their tokens
 * @param {Promise<unknown>} reading - What tells which of them were lost
 * @returns {Promise<Map<string, Awaited<Beat>>>} The new expiry of each lease
 * extended, by `keyOf`
 */
const extendTogether = async (
  { store, clock, leaseTtlMs },
  leases,
  reading
) => {
  const leaseExpiresAt = clock.now() + leaseTtlMs;
  const { held, params } = heldBy(leases);
  // The lock of the update itself: a stronger one would also skip each job
  // that somebody comments on right now, and hold up the comment.
  const skipLocked =
    store.driver === 'postgres' ? ' FOR NO KEY UPDATE SKIP LOCKED' : '';

  try {
    await reading;
    // SQLite writes on this thread, so what stops a lost job goes first.
    await setImmediate();
    const rows = await store.all(
      `UPDATE jobs SET lease_expires_at = ?
       WHERE id IN (SELECT id FROM jobs WHERE ${held}${skipLocked})
       RETURNING id, lease_token`,
      [leaseExpiresAt, ...params]
    );

    return new Map(
      rows.map(row => [
        keyOf(row.id, row.lease_token),
        { leaseExpiresAt, leaseTtlMs },
      ])
    );
  } catch {
    // Each one then asks for itself, and hears why.
    return new Map();
  }
};

/**
 * Extends several leases as `heartbeat` does, each with an answer of its own.
 * Who lost one hears of it after a read, without waiting for the write.
 *
 * @param {QueueDeps} deps - The store, clock and lease TTL
 * @param {Lease[]} leases - The jobs, at least one, and their tokens
 * @returns {Beat[]} The answers, in the same order
 */
export const heartbeats = (deps, leases) => {
  const { held, params } = heldBy(leases);
  const reading = deps.store.all(
    `SELECT id, lease_token FROM jobs WHERE ${held}`,
    params
  );
  const extending = extendTogether(deps, leases, reading);

  return leases.map(async ({ id, token }) => {
    let rows;
    try {
      rows = await reading;
    } catch {
      return heartbeat(deps, id, token);
    }
    if (!rows.some(row => row.id === id && row.lease_token === token)) {
      throw conflict(`job ${id} lease lost`);
    }

    const extended = await extending;
    return extended.get(keyOf(id, token)) ?? heartbeat(deps, id, token);
  });
};

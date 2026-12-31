import { scrubRecord } from '#core/scrub.mjs';
import { ALIVE_UNIT_STATES } from '#runners/constants.mjs';
import { fromJson, num, toJson } from '#store/columns.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { RunnerSlot, SlotStatus } from '#runners/types.d.ts' */
/** @import { RunnersDeps, ServiceDeps } from './types.d.ts' */

/**
 * Stores one slot's status at once, outside a full reconcile: a GitHub slot
 * records the name it is about to register before asking GitHub, so a lost
 * answer still leaves the name to clean up by.
 *
 * @param {RunnersDeps} deps - The store and clock
 * @param {string} poolId - The pool
 * @param {number} n - The slot
 * @param {SlotStatus & Record<string, unknown>} status - The status
 * @returns {Promise<void>}
 */
export const recordSlotStatus = async ({ store, clock }, poolId, n, status) => {
  await store.run(
    'UPDATE runner_slots SET status = ?, observed_at = ? WHERE pool_id = ? AND n = ?',
    [toJson(scrubRecord(status)), clock.now(), poolId, n]
  );
};

/**
 * How many runner slots of a node have a unit that runs: Claude sessions
 * and GitHub runners, idle ones waiting for a job included. They share the
 * node's capacity with swarm jobs.
 *
 * @param {RunnersDeps} deps - The store
 * @param {string} nodeId - The node
 * @returns {Promise<number>} The count
 */
export const slotsInUse = async ({ store }, nodeId) => {
  const rows = await store.all(
    `SELECT s.status FROM runner_slots s JOIN runner_pools p ON p.id = s.pool_id WHERE p.node_id = ?`,
    [nodeId]
  );

  return rows.filter(row =>
    ALIVE_UNIT_STATES.has(String(fromJson(row.status, {}).activeState))
  ).length;
};

/**
 * Maps a `runner_slots` row.
 *
 * @param {Row} row - The row
 * @returns {RunnerSlot} The slot
 */
const toSlot = row => ({
  poolId: row.pool_id,
  n: Number(row.n),
  desired: row.desired,
  status: { state: 'unknown', ...scrubRecord(fromJson(row.status, {})) },
  tokenId: row.token_id ?? null,
  observedAt: num(row.observed_at),
});

/**
 * A pool's slots, by number.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} poolId - The pool id
 * @returns {Promise<RunnerSlot[]>} The slots
 */
export const listSlots = async ({ store }, poolId) => {
  const rows = await store.all(
    'SELECT * FROM runner_slots WHERE pool_id = ? ORDER BY n',
    [poolId]
  );

  return rows.map(toSlot);
};

/**
 * Remembers which MCP token a slot's config holds. The pool can be removed
 * since the reconciler read it: `changes` tells.
 *
 * @param {RunnersDeps} deps - The store
 * @param {string} poolId - The pool
 * @param {number} n - The slot
 * @param {string | null} tokenId - The token, or null
 * @returns {Promise<boolean>} False when the slot is gone
 */
export const setSlotToken = async ({ store }, poolId, n, tokenId) => {
  const { changes } = await store.run(
    'UPDATE runner_slots SET token_id = ? WHERE pool_id = ? AND n = ?',
    [tokenId, poolId, n]
  );

  return changes > 0;
};

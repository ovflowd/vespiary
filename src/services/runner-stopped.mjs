import { conflict } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { PoolStatus, RunnerPool } from '#runners/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

/** What a pool is seen as when nothing of it runs. */
const IDLE = new Set(['stopped', 'not-installed', 'drained', 'unknown']);

/**
 * Forgets that a pool was seen stopped, as somebody starts it: until its node
 * looked again, a unit of it may be starting, and `assertStopped` believes the
 * status. A pool that no node ever looked at stays removable: its node may be
 * gone for good.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row} row - The pool, locked by the caller
 * @returns {Promise<void>}
 */
export const doubtStopped = async ({ store }, { id, desired, status }) => {
  const seen = fromJson(status, {});

  if (IDLE.has(seen.state) && desired !== 'running') {
    await store.run('UPDATE runner_pools SET status = ? WHERE id = ?', [
      toJson({ ...seen, state: 'starting', doubted: true }),
      id,
    ]);
  }
};

/**
 * What a look at a pool tells. One that began before somebody started the pool
 * does not say that it is stopped.
 *
 * @param {Row} row - The pool now, locked by the caller
 * @param {string} desired - What the look found it should do
 * @param {PoolStatus} seen - What the look saw
 * @returns {PoolStatus} What to store
 */
export const believable = (row, desired, seen) => {
  if (row.desired !== 'running' || desired === 'running') {
    return seen;
  }

  const { state, doubted } = fromJson(row.status, {});

  return { ...seen, state, doubted };
};

/**
 * Refuses to delete a pool while the reconciler last saw it running or busy, or
 * has not seen it since somebody started it. That doubt ends with the node: no
 * one will look again once it was removed.
 *
 * @param {RunnerPool} pool - The pool, locked by the caller
 * @param {boolean} known - Whether its node is still there
 * @returns {void}
 */
export const assertStopped = ({ name, desired, status }, known) => {
  const busy = status.busy ?? 0;
  const { state, doubted = false } = status;
  const quiet = desired === 'stopped' && busy === 0;

  if (quiet && doubted && known) {
    throw conflict(
      `runner pool ${name} was started and its node has not looked at it since: wait for the node, fix what its log gives for "runner reconcile failed", or remove the node first if it is gone`
    );
  }

  if (!quiet || !(doubted || IDLE.has(state))) {
    throw conflict(
      `stop runner pool ${name} first (it is ${status.state}, ${busy} busy)`
    );
  }

  const left = status.registrations ?? 0;

  if (left > 0) {
    throw conflict(
      `runner pool ${name} still has ${left} registration(s) on GitHub; wait until the stopped pool has deleted them, or delete them on GitHub`
    );
  }
};

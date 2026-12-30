import { sqlList } from '#store/sql.mjs';

import {
  LEASE_CANDIDATES,
  LEASE_TURNS,
  MEMORY_PASS_MS,
} from '../constants.mjs';
import { getValue, setValue } from '../kv.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps } from '../types.d.ts' */

/** @typedef {{ memory: number } | { cores: number }} Shortage */

const MERGE = 0;
const CHECK = 1;
const WORK = 2;
const AFTER_WORK = 3;
const LAST = 4;

/**
 * Where a job stands before its priority. Only the merge queue itself queues
 * as `merge-queue`, so the metadata of anybody else's job counts for nothing.
 * A repair or fix that the queue starts takes turns with other work like a
 * check, so it does not wait behind every job of a higher priority. The proof
 * of a check rule can wait for all of them.
 *
 * @param {number} check - The place of a check
 * @returns {string} SQL for both databases
 */
const place = check => `CASE WHEN jobs.created_by <> 'merge-queue' THEN ${WORK}
  WHEN jobs.metadata ->> 'ruleProof' IS NOT NULL THEN ${LAST}
  WHEN COALESCE(jobs.metadata ->> 'deterministic', jobs.metadata ->> 'hunkOnly') IS NOT NULL THEN ${MERGE}
  WHEN COALESCE(jobs.metadata ->> 'checks', jobs.metadata ->> 'repairFrom', jobs.metadata ->> 'queueRepair') IS NOT NULL THEN ${check}
  ELSE ${WORK} END`;

/** The place of a job, to select with its row. */
export const PLACE = place(CHECK);

/**
 * @param {QueueDeps} deps - The store
 * @param {string[]} ids - Jobs
 * @returns {Promise<Map<unknown, unknown>>} Those that are still queued, with
 * their places
 */
const stillQueued = async ({ store }, ids) => {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await store.all(
    `SELECT id, ${PLACE} AS place FROM jobs WHERE state = 'queued' AND id IN ${sqlList(ids)}`,
    ids
  );
  return new Map(rows.map(({ id, place: at }) => [id, at]));
};

/**
 * What a node remembers between leases, for the order of the next one.
 *
 * Checks of the merge queue can run for long and there can be many, so while
 * other work waits they go first only every second time, also on a node with
 * one slot. Merges and conflict repairs always do: they are short, and an
 * entry of the queue has few of them.
 *
 * A job whose memory or CPU cores do not fit lets others pass for a while.
 * After that the node holds back for it, or small jobs would keep the node
 * full for ever. Once it runs, the others of its place let jobs pass again, or
 * the node would hold back for one after the other. Those of another place
 * keep their time, as large checks could otherwise restart it for ever.
 *
 * Nothing passes a merge or conflict repair: the merge queue gives up on a
 * repair that stays queued for a few minutes.
 *
 * @param {QueueDeps} deps - The store and clock
 * @param {string} nodeId - The node
 * @returns {Promise<{ order: string, learned: Map<string, number>, blocked: ()
 * => Shortage | undefined, pass: (row: Row, needs: Shortage) => boolean, save:
 * (claimed?: Row) => Promise<void> }>} The order for this lease and the hooks
 * to record its outcome.
 */
export const leaseTurns = async (deps, nodeId) => {
  const stored = await getValue(deps, LEASE_TURNS, nodeId);
  /** @type {{ checked: boolean, passed: Record<string, number> }} */
  const saved = stored ?? { checked: false, passed: {} };
  const passed = { ...saved.passed };
  /** @type {Shortage[]} */
  const shortages = [];

  return {
    order: saved.checked ? place(AFTER_WORK) : PLACE,
    /** @type {Map<string, number>} */
    learned: new Map(),

    /** @returns {Shortage | undefined} What the first job that did not fit needs */
    blocked: () => shortages[0],

    /**
     * Whether others may still pass a job that does not fit. A lease goes past
     * one page of them at most, as it holds the store for each.
     *
     * @param {Row} row - The job
     * @param {Shortage} needs - The memory or cores it needs
     * @returns {boolean} False when the node holds back for it
     */
    pass: (row, needs) => {
      shortages.push(needs);
      if (row.place === MERGE) {
        return false;
      }
      const now = deps.clock.now();
      // The clock can go back, and must not lengthen the wait.
      const since = Math.min(passed[String(row.id)] ?? now, now);
      passed[String(row.id)] = since;
      return (
        now - since < MEMORY_PASS_MS && shortages.length < LEASE_CANDIDATES
      );
    },

    /**
     * Remembers the turn, and of the passed jobs those that still wait.
     *
     * @param {Row} [claimed] - The job the node got
     * @returns {Promise<void>}
     */
    save: async claimed => {
      const queued = await stillQueued(deps, Object.keys(passed));
      const now = deps.clock.now();
      const since = passed[String(claimed?.id)] ?? now;
      const restarts = now - since >= MEMORY_PASS_MS;
      const value = {
        checked:
          !claimed || claimed.place === MERGE
            ? saved.checked
            : claimed.place === CHECK,
        passed: Object.fromEntries(
          Object.entries(passed)
            .filter(([id]) => queued.has(id))
            .map(([id, at]) => [
              id,
              restarts && queued.get(id) === claimed?.place ? now : at,
            ])
        ),
      };
      if (JSON.stringify(value) !== JSON.stringify(saved)) {
        await setValue(deps, { namespace: LEASE_TURNS, key: nodeId, value });
      }
    },
  };
};

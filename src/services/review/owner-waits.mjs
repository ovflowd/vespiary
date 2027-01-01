import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Deps } from './autopilot.mjs' */

/** How long a series whose question is still open is left alone, at most. */
const LOOK_AGAIN_MS = 60_000;

const asking = new Set(['needs owner', 'needs owner decision']);

/** Nothing is remembered about a series that is stepped every time. */
const skip = () => {};

/** @param {Row} row - Series
 * @returns {{ row: Row, stepped: () => void }} The row, stepped every pass */
const always = row => ({ row, stepped: skip });

/**
 * Keeps the polling off the series where only a person's answer moves things
 * on. One is still stepped at once when it is answered, its record changes or
 * a job of its work is new or changes, and once a minute for everything else,
 * such as a changed project.
 *
 * @returns {(deps: Deps, rows: Row[]) => Promise<{ row: Row, stepped: () => void }[]>}
 * The rows to step now, each with a way to say that the step worked
 */
export const createOwnerWaits = () => {
  /** @type {Map<string, { seen: string, at: number }>} */
  const last = new Map();

  /**
   * @param {unknown} id - Series
   * @param {{ seen: string, at: number }} state - What the step saw
   */
  const remember = (id, state) => {
    last.set(String(id), state);
  };

  /**
   * @param {Deps} deps - Store and clock
   * @param {Row[]} rows - Series the pass found
   * @returns {Promise<{ row: Row, stepped: () => void }[]>} Those to step
   */
  return async ({ store, clock }, rows) => {
    const waits = new Map();
    for (const row of rows) {
      if (asking.has(String(row.review_status))) {
        const { approvalId, workId } = fromJson(row.review_data, {});
        if (approvalId) {
          waits.set(String(row.id), { approvalId, workId: workId ?? row.id });
        }
      }
    }
    for (const id of last.keys()) {
      if (!waits.has(id)) {
        last.delete(id);
      }
    }
    if (!waits.size) {
      return rows.map(always);
    }
    const approvals = [...waits.values()].map(wait => wait.approvalId);
    const pending = await store.all(
      `SELECT id FROM approvals WHERE state='pending' AND id IN ${sqlList(approvals)}`,
      approvals
    );
    const open = new Set(pending.map(approval => approval.id));
    const works = [...waits.values()].map(wait => wait.workId);
    const counts = await store.all(
      `SELECT parent_id, COUNT(*) AS jobs, MAX(updated_at) AS changed FROM jobs WHERE parent_id IN ${sqlList(works)} GROUP BY parent_id`,
      works
    );
    const children = new Map(
      counts.map(count => [count.parent_id, [count.jobs, count.changed]])
    );
    const now = clock.now();

    return rows.flatMap(row => {
      const wait = waits.get(String(row.id));
      if (!wait || !open.has(wait.approvalId)) {
        last.delete(String(row.id));
        return [always(row)];
      }
      const seen = digest(
        JSON.stringify([
          row.review_status,
          row.review_data,
          children.get(wait.workId),
        ])
      );
      const before = last.get(String(row.id));
      // A clock set back gives a negative age, which counts as due.
      const age = before ? now - before.at : 0;
      if (before?.seen === seen && age >= 0 && age < LOOK_AGAIN_MS) {
        return [];
      }
      return [{ row, stepped: remember.bind(null, row.id, { seen, at: now }) }];
    });
  };
};

import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';

import { requestTextSchema } from './request-thread.mjs';
import { parseInput, whereClause } from './utils.mjs';

/** @import { Actor, ServiceDeps } from './types.d.ts' */

const deadline = 10 * MINUTE_MS;
const note = 'The orchestrator did not answer.';
const overdue = "waiting_on = 'agent' AND updated_at <= ?";

/** Count overdue requests until the assignee handles them.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} [personId] - Restricted poster
 */
export const countStale = async ({ store, clock }, personId) => {
  const { where, params } = whereClause([
    [
      `((${overdue}) OR (waiting_on = 'human' AND stale_at IS NOT NULL))`,
      clock.now() - deadline,
    ],
    personId && ['person_id = ?', personId],
  ]);
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM requests ${where}`,
    params
  );
  return Number(row?.n ?? 0);
};

/** Count queue entries that survived a wake or passed their wall-clock deadline.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} [personId] - Restricted poster
 */
export const countBehind = async ({ store, clock }, personId) => {
  const { where, params } = whereClause([
    [
      "waiting_on = 'agent' AND (wake_at IS NOT NULL OR updated_at <= ?)",
      clock.now() - deadline,
    ],
    personId && ['person_id = ?', personId],
  ]);
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM requests ${where}`,
    params
  );
  return Number(row?.n ?? 0);
};

/** Record only requests from the delivered wake and only their delivered revisions.
 * @param {ServiceDeps} deps - Store and clock
 * @param {{id:string, revision?:number}[]} requests - Delivered queue
 */
export const recordWake = async ({ store, clock }, requests) => {
  if (!requests.length) {
    return;
  }
  const pairs = requests
    .map(() => '(CAST(? AS TEXT), CAST(? AS INTEGER))')
    .join(', ');
  await store.run(
    `UPDATE requests SET wake_at = ? WHERE waiting_on = 'agent' AND wake_at IS NULL
      AND (id, revision) IN (VALUES ${pairs})`,
    [
      clock.now(),
      ...requests.flatMap(({ id, revision }) => [id, revision ?? 0]),
    ]
  );
};

/** Transfer responsibility without substituting a reply or creating an approval.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} id - Thread
 * @param {string} reason - Reason to show the human
 * @param {Actor} actor - Authenticated sender
 */
export const handOff = ({ store, tx, clock }, id, reason, actor) => {
  const text = parseInput(requestTextSchema, reason, 'escalation reason');
  return tx.run(async () => {
    const { changes } = await store.run(
      "UPDATE requests SET waiting_on = 'human', escalation_reason = ?, updated_at = ? WHERE id = ? AND waiting_on = 'agent'",
      [text, clock.now(), id]
    );
    if (!changes) {
      throw conflict('expected a request waiting for the orchestrator');
    }
    await tx.append(
      'request.escalated',
      { kind: 'request', id },
      { requestId: id, by: actor.by, waitingOn: 'human' }
    );
  });
};

/** Move overdue requests once, including when the orchestrator is stopped.
 * @param {ServiceDeps} deps - Store and clock
 */
export const checkStale = ({ store, tx, clock }) =>
  tx.run(async () => {
    const now = clock.now();
    const rows = await store.all(
      `UPDATE requests SET waiting_on = 'human', updated_at = ?, stale_at = ?, escalation_reason = ?
        WHERE ${overdue} RETURNING id`,
      [now, now, note, now - deadline]
    );
    for (const { id } of rows) {
      await tx.append(
        'request.escalated',
        { kind: 'request', id },
        { requestId: id, by: 'Vespiary', waitingOn: 'human', timedOut: true }
      );
    }
    return rows.length;
  });

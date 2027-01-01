import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { forUpdate, sqlList, whereClause } from '#store/sql.mjs';

import { LATE_NOTE, PRIVATE_DECISION, RESTORED } from './constants.mjs';
import { MISSED, missedFollowUp } from './request-follow-up.mjs';
import { countRequests, readableChats } from './request-query.mjs';
import { requestTextSchema } from './request-thread.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, ServiceDeps } from './types.d.ts' */

const deadline = 10 * MINUTE_MS;
const overdue = "waiting_on = 'agent' AND updated_at <= ?";
// What a person wrote to the orchestrator stays owed by it: handing it back
// to the people who asked would drop it from the orchestrator's queue.
const fromPerson = "person_id IS NOT NULL AND source IN ('chat', 'web')";

/** Count overdue requests until the assignee handles them.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} [personId] - Restricted poster
 * @param {string | null} [dmReader] - Whose private chats to count
 * @returns {Promise<number>} Requests late for the orchestrator or a human.
 */
export const countStale = async ({ store, clock }, personId, dmReader) => {
  const filter = whereClause([
    [
      `((${overdue}) OR (waiting_on = 'human' AND stale_at IS NOT NULL))`,
      clock.now() - deadline,
    ],
    personId && ['person_id = ?', personId],
    dmReader !== undefined && readableChats(dmReader),
  ]);

  return countRequests(store, filter);
};

/** Count queue entries that survived a wake or passed their wall-clock deadline.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} [personId] - Restricted poster
 * @param {string | null} [dmReader] - Whose private chats to count
 * @returns {Promise<number>} Requests the orchestrator is behind on.
 */
export const countBehind = async ({ store, clock }, personId, dmReader) => {
  const filter = whereClause([
    [
      "waiting_on = 'agent' AND (wake_at IS NOT NULL OR updated_at <= ?)",
      clock.now() - deadline,
    ],
    personId && ['person_id = ?', personId],
    dmReader !== undefined && readableChats(dmReader),
  ]);

  return countRequests(store, filter);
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
  const now = clock.now();
  await store.run(
    `UPDATE requests SET wake_at = ? WHERE waiting_on = 'agent' AND wake_at IS NULL
      AND (id, revision) IN (VALUES ${pairs})`,
    [now, ...requests.flatMap(({ id, revision }) => [id, revision ?? 0])]
  );
  const ids = requests.map(({ id }) => id);
  await store.run(
    `UPDATE web_chat_messages SET received_at = ?
      WHERE direction = 'in' AND received_at IS NULL AND request_id IN ${sqlList(ids)}`,
    [now, ...ids]
  );
};

/** Transfer responsibility without substituting a reply or creating an approval.
 * A question that was routed to a person at once can be handed off too, so that
 * the answer comes back to the orchestrator.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} id - Thread
 * @param {string} reason - Reason to show the human
 * @param {Actor} actor - Authenticated sender
 * @returns {Promise<void>} Settles once the request waits for a human.
 */
export const handOff = async (deps, id, reason, actor) => {
  const { store, tx, clock } = deps;
  const text = parseInput(requestTextSchema, reason, 'escalation reason');
  const heard = await tx.run(async () => {
    const row = await store.get(
      `SELECT * FROM requests WHERE id = ?${forUpdate(store)}`,
      [id]
    );
    const untold = await missedFollowUp(deps, row, { agentOnly: true });
    if (untold) {
      return false;
    }
    /** @param {string} where - Which requests may move
     * @returns {Promise<number | bigint>} Whether this one did */
    const take = async where => {
      const { changes } = await store.run(
        `UPDATE requests SET waiting_on = 'human', escalation_reason = ?, updated_at = ?
          WHERE id = ? AND ${where}`,
        [text, clock.now(), id]
      );
      return changes;
    };
    const moved = await take("waiting_on = 'agent'");
    if (!moved) {
      // It already waited for a person, who was told then.
      const taken = await take(
        "waiting_on = 'human' AND escalation_reason IS NULL AND kind <> 'approval'"
      );
      if (!taken) {
        throw conflict('expected a request waiting for the orchestrator');
      }
      return true;
    }
    await tx.append(
      'request.escalated',
      { kind: 'request', id },
      { requestId: id, by: actor.by, waitingOn: 'human' }
    );

    return true;
  });

  if (!heard) {
    throw conflict(MISSED);
  }
};

/** Give the orchestrator back what earlier versions took from it when it was
 * late, so a person's message is still delivered once it recovers. None of the
 * three takes what a restore holds (`RESTORED`).
 * @param {ServiceDeps} deps - Store
 * @returns {Promise<number>} How many requests were handed back.
 */
export const restoreOwed = async ({ store }) => {
  const { changes } = await store.run(
    `UPDATE requests SET waiting_on = 'agent', escalation_reason = NULL
      WHERE status = 'open' AND waiting_on = 'human' AND kind <> 'approval'
        AND stale_at IS NOT NULL AND escalation_reason = ? AND ${fromPerson}`,
    [LATE_NOTE]
  );
  // Earlier versions also held an admin's own request for a person to answer.
  const own = await store.run(
    `UPDATE requests SET waiting_on = 'agent'
      WHERE status = 'open' AND waiting_on = 'human' AND kind <> 'approval'
        AND escalation_reason IS NULL AND person_id IS NULL
        AND source IN ('cli', 'mcp') AND (requester_id = 'cli' OR requester_id IN
          (SELECT id FROM api_tokens WHERE role = 'admin'))`,
    []
  );
  // Earlier versions held a private chat for an owner, who reads it no more.
  const chats = await store.run(
    `UPDATE requests SET waiting_on = 'agent', escalation_reason = ?
      WHERE status = 'open' AND waiting_on = 'human' AND kind <> 'approval'
        AND chat_kind = 'dm' AND COALESCE(escalation_reason, '') <> ?`,
    [PRIVATE_DECISION, RESTORED]
  );
  return changes + own.changes + chats.changes;
};

/** Records the timeout for each request in update order.
 * @param {ServiceDeps['tx']} tx - Transaction event writer
 * @param {Row[]} rows - Updated requests
 * @param {'agent' | 'human'} waitingOn - Assignee after the update
 */
const recordTimeouts = async (tx, rows, waitingOn) => {
  for (const { id } of rows) {
    await tx.append(
      'request.escalated',
      { kind: 'request', id },
      { requestId: id, by: 'Vespiary', waitingOn, timedOut: true }
    );
  }
};

/** Move overdue requests once, including when the orchestrator is stopped.
 * A person's own message is only marked late and stays with the orchestrator,
 * and what a person already answered does not go back to them.
 * @param {ServiceDeps} deps - Store and clock
 * @returns {Promise<number>} How many requests were newly marked late.
 */
export const checkStale = ({ store, tx, clock }) =>
  tx.run(async () => {
    const now = clock.now();
    const late = await store.all(
      `UPDATE requests SET stale_at = ?
        WHERE ${overdue} AND stale_at IS NULL AND ${fromPerson} RETURNING id`,
      [now, now - deadline]
    );
    await recordTimeouts(tx, late, 'agent');
    const rows = await store.all(
      `UPDATE requests SET waiting_on = 'human', updated_at = ?, stale_at = ?, escalation_reason = ?
        WHERE ${overdue} AND NOT (${fromPerson})
          AND escalation_reason IS NULL RETURNING id`,
      [now, now, LATE_NOTE, now - deadline]
    );
    await recordTimeouts(tx, rows, 'human');
    return late.length + rows.length;
  });

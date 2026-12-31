/**
 * What would go on by itself from a restored database, outside of the jobs that
 * wait and the merge queues: review loops, the orchestrator's requests, unsent
 * replies and clean-ups of follow-ups.
 */
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { FOLLOWUP_CLEAN_UPS, RESTORED } from './constants.mjs';
import { waiting } from './review/state.mjs';

/** @import { Queryable } from '#store/types.d.ts' */

/** The review loops that would queue jobs or push by themselves. */
const MOVING = [...waiting, 'stuck', 'review cancelled'];

/**
 * Pauses every review loop that would go on, as a person pauses one.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many
 */
export const pauseReviews = async (db, now) => {
  const rows = await db.all(
    `SELECT id, review_status, review_data FROM jobs WHERE review_status IN ${sqlList(MOVING)}`,
    MOVING
  );

  for (const { id, review_status: status, review_data: stored } of rows) {
    const data = {
      ...fromJson(stored, { workId: id, history: [] }),
      pausedFrom: status,
    };
    await db.run(
      "UPDATE jobs SET review_status = 'paused', review_data = ?, updated_at = ? WHERE id = ?",
      [toJson(data), now, id]
    );
  }

  return rows.length;
};

/**
 * Gives a person every open request, whoever it waited for: the orchestrator
 * may have done its own since, and the next start hands it back what looks
 * taken from it. Sends no reply of then to a chat.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many requests
 */
export const holdRequests = async (db, now) => {
  const { changes } = await db.run(
    `UPDATE requests SET waiting_on = 'human', escalation_reason = ?, wake_at = NULL, updated_at = ?
      WHERE status = 'open' AND (kind <> 'approval' OR waiting_on = 'agent')`,
    [RESTORED, now]
  );
  await db.run(
    'UPDATE replies SET delivered_at = ? WHERE delivered_at IS NULL',
    [now]
  );

  return Number(changes);
};

/**
 * No clean-up of follow-ups queues itself until a person has started one: the
 * backup's may be fixed or changed.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<void>}
 */
export const holdCleanUps = async (db, now) => {
  const projects = await db.all(
    'SELECT DISTINCT project_id FROM review_followups WHERE dismissed_at IS NULL'
  );

  for (const { project_id: project } of projects) {
    await db.run(
      `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value`,
      [
        FOLLOWUP_CLEAN_UPS,
        project,
        toJson({ at: Number.MAX_SAFE_INTEGER }),
        now,
      ]
    );
  }
};

/**
 * The merge queues of a restore. What an owner left out of one, or switched to
 * manual, is known where it is in use: a queue of the backup may be from before.
 */
import { QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { declinedAfter } from '#git/queue/declined.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

/** @import { Queryable } from '#store/types.d.ts' */
/** @import { RunningState } from './restore-types.d.ts' */

/**
 * @param {any} lane - A queue as stored, if there is one
 * @returns {string[]} The commits an owner left out of what it lands
 */
const leftOut = lane =>
  (lane && declinedAfter({ entries: [], ...lane }, lane.grant)) ?? [];

/**
 * Gives the queues of the backup what an owner refused in the ones in use.
 *
 * @param {Queryable} db - The restored database
 * @param {RunningState | null} current - What is in use
 * @returns {Promise<void>}
 */
export const keepRefusals = async (db, current) => {
  const inUse = new Map(
    (current?.lanes ?? []).map(({ key, value }) => [key, fromJson(value, {})])
  );
  const restored = await db.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    [QUEUE_NAMESPACE]
  );

  for (const { key, value } of restored) {
    const theirs = fromJson(value, {});
    const mine = inUse.get(key);
    const declined = [...new Set([...leftOut(theirs), ...leftOut(mine)])];
    // Where none is in use, only "manual" counts: the rest is the project's.
    const automatic = mine ? mine.automatic : theirs.automatic && undefined;
    const lane = {
      ...theirs,
      declined: declined.length ? declined : undefined,
      automatic,
    };
    await db.run('UPDATE kv SET value = ? WHERE namespace = ? AND key = ?', [
      toJson(lane),
      QUEUE_NAMESPACE,
      key,
    ]);
  }
};

import { DAY_MS } from '#core/constants.mjs';

import { createAuditService } from './audit.mjs';
import { visibleRows } from './memory-access.mjs';
import { copyKey } from './memory-content.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Deps,Principal} from './memory-access.mjs' */

/** Reads no personal notes: only their owner manages those.
 * @type {Principal}
 */
const JANITOR = {
  actor: 'janitor',
  via: 'daemon',
  admin: true,
  projects: null,
};

/** Jobs that must have started before a note counts as unused. One job tells
 * little: the notes it needs differ from what the next one needs.
 */
const MIN_JOBS = 20;

/** Tell which notes went unused while their jobs ran. Quiet projects keep
 * theirs, and so does everyone when jobs receive no notes at all.
 * @param {Deps} deps - Settings and store
 * @param {number} days - How long a note may go unused
 * @returns {Promise<(row:Row)=>boolean>} Whether a note is unused
 */
const unusedSince = async ({ store, settings, clock }, days) => {
  const { memoryTokens } = await settings.get('swarm');
  if (!memoryTokens) {
    return () => false;
  }
  const cutoff = clock.now() - days * DAY_MS;
  const rows = await store.all(
    'SELECT project_id,count(*) AS n FROM jobs WHERE started_at>=? GROUP BY project_id',
    [cutoff]
  );
  const started = new Map(rows.map(row => [row.project_id, Number(row.n)]));
  const total = started.values().reduce((sum, n) => sum + n, 0);
  return row =>
    Math.max(Number(row.last_used), Number(row.updated_at)) < cutoff &&
    (row.scope === 'shared' ? total : (started.get(row.project_id) ?? 0)) >=
      MIN_JOBS;
};

/** Find active shared and project notes that no longer help. Pinned notes stay.
 * @param {Deps} deps - Services
 * @param {number} days - How long a note may go unused
 * @returns {Promise<{id:string,reason:string}[]>} What to archive
 */
export const outdated = async (deps, days) => {
  const now = deps.clock.now();
  const unused = await unusedSince(deps, days);
  const rows = await visibleRows(deps, JANITOR, {
    action: 'list',
    status: 'active',
  });
  const kept = new Set();
  // Newest first, so a copy that a person restores stays.
  const newest = rows.toSorted(
    (a, b) =>
      Number(b.updated_at) - Number(a.updated_at) ||
      Number(b.last_used) - Number(a.last_used)
  );
  return newest.flatMap(row => {
    const { text, tags } = copyKey(deps, row);
    const key = JSON.stringify([row.project_id, text, tags, row.expires_at]);
    let reason = '';
    if (!row.pinned) {
      if (row.expires_at !== null && Number(row.expires_at) <= now) {
        reason = 'expired';
      } else if (kept.has(key)) {
        reason = 'copy of another memory';
      } else if (unused(row)) {
        reason = `not used for ${days} days`;
      }
    }
    if (reason) {
      return [{ id: String(row.id), reason }];
    }
    kept.add(key);
    return [];
  });
};

/** Archive one note unless a person pinned or archived it meanwhile.
 * @param {Deps} deps - Services
 * @param {string} id - Memory found by `outdated`
 * @param {string} reason - Why, for the audit log
 */
export const retire = async (deps, id, reason) => {
  await deps.tx.run(async () => {
    const { changes } = await deps.store.run(
      "UPDATE memories SET status='archived',updated_at=? WHERE id=? AND status='active' AND pinned=0",
      [deps.clock.now(), id]
    );
    if (changes) {
      await createAuditService(deps).record({
        actor: JANITOR.actor,
        via: JANITOR.via,
        action: 'memory.archive',
        target: id,
        data: { reason },
      });
    }
  });
};

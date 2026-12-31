import { setImmediate } from 'node:timers/promises';

import {
  conflict,
  forbidden,
  invalid,
  isVespiaryError,
  VespiaryError,
} from '#core/errors.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { read, selection } from './memory-access.mjs';
import { withRepeats } from './memory-duplicates.mjs';
import { write } from './memory-writes.mjs';

/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import {Input} from './memory-content.mjs' */
/** @typedef {NonNullable<Input['targets']>[number]} Target */

/** Check every pair against the same snapshot before earlier writes change
 * similarity scores. Fold newer suggestions first so a chain keeps all text.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Target[]} targets - Reviewed suggestions
 * @returns {Promise<Target[]>} Sources before their destinations
 */
async function mergeOrder(deps, p, targets) {
  const wanted = new Set(targets.map(t => t.id));
  const q = /** @type {const} */ ({ action: 'list', status: 'pending' });
  const pending = await read(deps, p, q);
  const candidates = await selection(deps, p, q, true);
  const rows = await withRepeats(deps, p, {
    items: pending.filter(row => wanted.has(row.id)),
    q,
    rows: candidates,
  });
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const { id, revision, into } of targets) {
    const row = byId.get(id);
    if (
      !into ||
      row?.revision !== revision ||
      row.repeats?.id !== into.id ||
      row.repeats.revision !== into.revision
    ) {
      throw conflict(
        'The suggestion or its match changed. No memories were merged. Refresh and review it again.',
        { id }
      );
    }
  }
  return targets.toSorted(
    (a, b) =>
      Number(byId.get(b.id)?.createdAt) - Number(byId.get(a.id)?.createdAt) ||
      (a.id < b.id ? 1 : -1)
  );
}

/** Only re-read revisions changed by this transaction, after checking every
 * original revision. Other writes still use the revision sent by the caller.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Set<string>} changed - Destinations already written
 * @param {{id:string,revision:string}} ref - Reviewed note
 * @returns {Promise<string>} Revision for the single write
 */
async function current(deps, p, changed, ref) {
  if (!changed.has(ref.id)) {
    return ref.revision;
  }
  const [row] = await read(deps, p, { action: 'list', id: ref.id });
  return row.revision;
}

/** Run inside one serializable transaction, including each note's audit entry.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Input['action']} action - Common command
 * @param {Target[]} targets - Reviewed notes
 * @returns {Promise<{ids:string[]}>} Distinct changed destinations
 */
export async function writeMany(deps, p, action, targets) {
  if (p.proposal) {
    throw forbidden('Only people can review memories');
  }
  if (
    !['approve', 'reject', 'merge', 'delete'].includes(action) ||
    new Set(targets.map(t => t.id)).size !== targets.length ||
    (action !== 'merge' && targets.some(t => t.into))
  ) {
    throw invalid('Expected distinct memories and a bulk action');
  }
  // Rows FOR UPDATE by id, as a job that starts locks the notes it gets.
  const ids = targets.flatMap(t => (t.into ? [t.id, t.into.id] : [t.id]));
  await deps.store.all(
    `SELECT id FROM memories WHERE id IN ${sqlList(ids)} ORDER BY id${forUpdate(deps.store)}`,
    ids
  );
  let ordered = targets;
  if (action === 'merge') {
    ordered = await mergeOrder(deps, p, targets);
  }
  const changed = new Set(/** @type {string[]} */ ([]));
  // A merge can change only metadata first. Track actual text replacements
  // separately from the destinations whose revisions we re-read.
  const batch = { ...deps, versioned: new Set(/** @type {string[]} */ ([])) };
  for (const [index, target] of ordered.entries()) {
    // Let timers run during a long batch.
    if (index % 16 === 15) {
      await setImmediate();
    }
    const { id, into } = target;
    try {
      const revision = await current(deps, p, changed, target);
      const command = { action, id, revision, into };
      if (into) {
        const next = await current(deps, p, changed, into);
        command.into = { id: into.id, revision: next };
      }
      const result = await write(batch, p, command);
      changed.add(result);
    } catch (error) {
      if (!isVespiaryError(error)) {
        throw error;
      }
      throw new VespiaryError(
        error.code,
        `${error.message} No memories were changed.`,
        { details: { id }, cause: error }
      );
    }
  }
  return { ids: [...changed] };
}

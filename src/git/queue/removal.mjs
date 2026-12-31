import { z } from 'zod';

import { conflict } from '#core/errors.mjs';

import { settleBatches } from './batch.mjs';
import { assertIdle, edit, sortEntries } from './edit-entry.mjs';
import { readWorkLane, saveLane } from './state.mjs';

/** @import { LaneContext,Lane } from './types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */

export const snapshot = z.strictObject({
  id: z.string(),
  base: z.string(),
  key: z.string(),
  terms: z.string(),
  head: z.string(),
  review: z.string(),
});
/** @typedef {z.output<typeof snapshot>} Removal */

/** Check editability before asking, and again in the deciding transaction.
 * @param {LaneContext} ctx - Queue services
 * @param {string} id - Work
 * @param {string} [target] - Requested base
 * @returns {Promise<{old:Lane,lane:Lane,removal:Removal}>} Proposed change */
async function prepare(ctx, id, target) {
  const job = await ctx.services.jobs.get(id);
  const project = await ctx.services.projects.get(job.projectId);
  const old = await readWorkLane(ctx, project, id, target);
  assertIdle(old.entries);
  const lane = structuredClone(old);
  const entry = lane.entries.find(e => e.id === id);
  if (!entry) {
    throw conflict('No editable entry');
  }
  const caller = { by: 'merge-queue', at: ctx.clock.now() };
  edit(lane.entries, { action: 'remove', id }, caller);
  const { base, key, terms } = old;
  return {
    old,
    lane,
    removal: { id, base, key, terms, head: entry.head, review: entry.review },
  };
}

/** @param {LaneContext} ctx - Queue services
 * @param {string} id - Work
 * @param {string} [base] - Requested base
 * @returns {Promise<Removal>} Exact target for the confirmation */
export async function removalFor(ctx, id, base) {
  const { removal } = await prepare(ctx, id, base);
  return removal;
}

/** Never follow a replaced job or a changed default base on confirmation.
 * @param {LaneContext} ctx - Queue services
 * @param {Pick<Approval,'detail'|'requestedBy'>} approval - Confirmed operation
 * @param {{actorPersonId?:string|null,tokenId?:string}} [behind] - The person
 * and token that asked, for the audit log */
export async function applyRemoval(ctx, approval, behind) {
  const expected = snapshot.parse(approval.detail.removal);
  const { old, lane, removal } = await prepare(ctx, expected.id, expected.base);
  if (
    expected.key !== removal.key ||
    expected.terms !== removal.terms ||
    expected.head !== removal.head ||
    expected.review !== removal.review
  ) {
    throw conflict('Queue entry changed. Request removal again.');
  }
  settleBatches(lane);
  sortEntries(lane.entries);
  await saveLane(ctx, old, lane);
  await ctx.services.audit.record({
    actor: approval.requestedBy,
    ...behind,
    via: 'merge-queue',
    action: 'merge.remove',
    target: expected.id,
    data: { action: 'remove', id: expected.id, base: expected.base },
  });
}

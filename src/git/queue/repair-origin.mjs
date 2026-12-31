import { conflict } from '#core/errors.mjs';

import { missingOrConflict } from './errors.mjs';
import { assertApprovals } from './range-approval.mjs';
import { reviewed } from './state.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */

/** A check repair holds the complete change of the entry it replaces. It keeps
 * the people and the age of that approval, so a grant or an expiry that would
 * not cover the original does not cover its repair either.
 * @param {Entry} parent - Entry whose checks failed
 * @param {number} reviewedAt - Review of the repair
 * @returns {Pick<Entry,'author'|'requester'|'people'|'reviewedAt'|'solo'|'gate'|'mergeFix'|'ciRepairWork'|'selfStarted'|'issueTask'>} What the repair takes over */
export function inherit(parent, reviewedAt) {
  const chain = [...(parent.gate?.chain ?? []), parent.id];

  return {
    author: parent.author,
    requester: parent.requester,
    people: parent.people,
    reviewedAt: Math.min(parent.reviewedAt, reviewedAt),
    solo: true,
    // Nobody compared the models of this repair with those of the fix.
    mergeFix: parent.mergeFix && 'unconfirmed',
    ...(parent.ciRepairWork && { ciRepairWork: true }),
    ...(parent.selfStarted && { selfStarted: true }),
    ...(parent.issueTask && { issueTask: true }),
    gate: { of: chain[0], chain, attempts: parent.gate?.attempts ?? 0 },
  };
}

/** Another review of a repair may bring it back, but only in the place the
 * queue gave it. Anything else would drop the link to the original approval.
 * @param {Entry[]} entries - Current queue
 * @param {Job} job - Reviewed work
 * @param {number} reviewedAt - Its latest review
 * @returns {ReturnType<typeof inherit>|undefined} What it takes over, if it is a repair */
export function restored(entries, job, reviewedAt) {
  if (job.createdBy !== 'merge-queue' || !job.metadata.repairFrom) {
    return;
  }
  const parent = entries.find(row => row.id === job.parentId);
  if (parent?.supersededBy !== job.id) {
    throw conflict('Only the merge queue can add a check repair');
  }
  return inherit(parent, reviewedAt);
}

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Queue entry
 * @returns {Entry[]} The entries it repairs, oldest first */
export const origins = (lane, e) =>
  (e.gate?.chain ?? []).map(id => {
    const row = lane.entries.find(item => item.id === id);
    if (!row) {
      throw conflict(`The queue no longer knows ${id}, which this repairs`);
    }
    return row;
  });

/** Withdrawing the original approval must also stop its repair.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Queue entry */
export async function assertOrigins(ctx, p, lane, e) {
  for (const row of origins(lane, e)) {
    try {
      const job = await ctx.services.jobs.get(row.id);
      await reviewed(ctx, p, job);
      if (job.metadata.commit !== row.head) {
        throw conflict('Reviewed head changed');
      }
      await assertApprovals(ctx, p, lane, row);
    } catch (error) {
      if (!missingOrConflict(error)) {
        throw error;
      }
      throw conflict(
        `The approval of ${row.id}, which this repairs, no longer holds. ${error.message}`
      );
    }
  }
}

// What the approvals of an entry are still worth on a target that moved.

import { git } from '#executor/git.mjs';
import { mergesUnaided } from '#executor/landing-rule.mjs';

import { includesCommit } from './reviewed-range.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Run } from '#executor/conflict-hunks.mjs' */
/** @import { Entry } from './types.d.ts' */

/** An approval was given on top of a commit of the target. A target without
 * that commit was rewritten and not only moved on, so a person looks again.
 * @param {GitOptions} options - Private repo
 * @param {string} base - Where the candidate is built
 * @param {NonNullable<Entry['approvals']>} approvals - What the entry holds
 * @returns {Promise<NonNullable<Entry['approvals']>>} Those given on this history */
async function onSameHistory(options, base, approvals) {
  const kept = [];
  for (const approval of approvals) {
    const { target } = approval;
    let there = !target;
    if (target) {
      there = await includesCommit(options, base, target);
    }
    if (there) {
      kept.push(approval);
    }
  }
  return kept;
}

/** An approval from an earlier target also needs a change that Git still merges
 * without a merge driver. Else lines land together that nobody saw together.
 * @param {GitOptions} options - Private repo with the target and the change
 * @param {string} base - Where the candidate is built
 * @param {Entry} e - Reviewed work
 * @returns {Promise<Entry['approvals']>} Those that carry over to this target */
export async function carriedApprovals(options, base, e) {
  if (!e.approvals) {
    return;
  }
  const kept = await onSameHistory(options, base, e.approvals);
  const earlier = kept.some(approval => approval.base !== base);
  if (!earlier || !e.reviewedBase) {
    return kept;
  }
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  const range = { base, head: String(e.head), fork: e.reviewedBase };
  const unaided = await mergesUnaided(run, range);
  return unaided ? kept : kept.filter(approval => approval.base === base);
}

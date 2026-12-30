// What the approvals of an entry are still worth on a target that moved.

import { git } from '#executor/git.mjs';
import { mergesUnaided } from '#executor/landing-rule.mjs';

import { checkReader } from '../required-reader.mjs';
import { laneBases, policyFor } from './policy.mjs';
import { includesCommit } from './reviewed-range.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Run } from '#executor/conflict-hunks.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */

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

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} branch - Protected branch
 * @param {{checks:string[][],waitForRequiredCI:boolean}} policy - Queue settings
 * @returns {Promise<boolean>} Whether anything checks work again once it is rebuilt */
export async function checkedAgain(
  ctx,
  project,
  branch,
  { checks, waitForRequiredCI }
) {
  if (checks.length) {
    return true;
  }
  if (!waitForRequiredCI) {
    return false;
  }
  try {
    const ready = await checkReader(ctx, project, branch);
    return await ready('', 'configured');
  } catch {
    // Without proof that CI checks anything, the approval stays on its base.
    return false;
  }
}

/** `checkedAgain` for one entry. It asks the host, so never inside a
 * transaction. A repaired entry is bound to its commit anyway.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<boolean>} Whether the work is checked again once rebuilt */
export async function checksAgain(ctx, lane, entry) {
  if (entry.repair) {
    return false;
  }
  const project = await ctx.services.projects.get(lane.project);
  const policy = await policyFor(ctx, project);
  const checked = await checkedAgain(ctx, project, lane.base, policy);

  return checked;
}

/** `checkedAgain` for every base, ahead of the transaction that needs one.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Repository
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue settings
 * @returns {Promise<Map<string,boolean>>} The answer of each base */
export async function checkedBases(ctx, project, policy) {
  const checked = new Map();
  for (const base of laneBases(policy)) {
    const again = await checkedAgain(ctx, project, base, policy);
    checked.set(base, again);
  }
  return checked;
}

/** An approval from an earlier target needs a check on the new one, and a change
 * that Git still merges without a merge driver. Else lines land together that
 * nobody saw or tested together.
 * @param {GitOptions} options - Private repo with the target and the change
 * @param {string} base - Where the candidate is built
 * @param {Entry} e - Reviewed work
 * @param {()=>Promise<boolean>} checked - Whether the rebuilt work is checked
 * @returns {Promise<Entry['approvals']>} Those that carry over to this target */
export async function carriedApprovals(options, base, e, checked) {
  if (!e.approvals) {
    return;
  }
  const eligible = e.approvals.filter(a => !a.commitOnly || a.base === base);
  const kept = await onSameHistory(options, base, eligible);
  const here = kept.filter(approval => approval.base === base);
  if (here.length === kept.length) {
    return kept;
  }
  const runsChecks = await checked();
  if (!runsChecks) {
    return here;
  }
  if (!e.reviewedBase) {
    return kept;
  }
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  const range = { base, head: String(e.head), fork: e.reviewedBase };
  const unaided = await mergesUnaided(run, range);
  return unaided ? kept : here;
}

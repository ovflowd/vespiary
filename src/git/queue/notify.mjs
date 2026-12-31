import { queueAddress } from '../branches/work-target.mjs';
import { control } from './control.mjs';
import { fixLimit, fixesOf } from './entry-work.mjs';
import { unreviewedParents } from './failure-cause.mjs';
import { policyFor } from './policy.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

/** Failures of a conflict that only another agent or a person can end. */
const STOPPED_CONFLICT =
  /^(?:\w*Error: )*(?:Repair attempts exhausted|No eligible review model|Conflicts with |Reviewed changes conflict with target|Conflict exceeds|Unsupported deletion or mode conflict|Unsupported conflict|Binary conflict|Unsafe conflict|Ambiguous nested)/;

/** A refused result counts only if an agent wrote a part of it. */
const REFUSED =
  /^(?:\w*Error: )*(?:The lightweight review|Lightweight review cancelled)/;

/** @param {Entry} entry - Failed work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue settings
 * @returns {boolean} Whether preflight or repair stopped on a conflict */
const stoppedConflict = (entry, policy) => {
  const reason = entry.reason ?? '';
  // The final ancestry check can reject a stored fast-forward too. In
  // that case a fresh candidate can still land under the current policy.
  const missingParent =
    policy.mergeMethod === 'keep' &&
    !entry.candidate &&
    Boolean(entry.settled) &&
    /^(?:\w*Error: )*Keeping both parents/.test(reason);
  return (
    missingParent ||
    STOPPED_CONFLICT.test(reason) ||
    (Boolean(entry.repair?.attempts.length) && REFUSED.test(reason))
  );
};

/** @param {Entry} entry - Processed work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue settings
 * @returns {boolean} Whether the queue may start a fix for it */
export const wantsFix = (entry, policy) => {
  if (
    entry.state !== 'failed' ||
    entry.fix ||
    entry.rebuild ||
    entry.gate ||
    entry.needsPerson ||
    // No fix helps work that only waits for a node to take jobs again.
    entry.awaitsNode ||
    entry.credentials === 3 ||
    entry.cause === 'superseded'
  ) {
    return false;
  }
  return fixPolicy(entry, policy);
};

/** @param {Entry} entry - Failed work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue settings
 * @returns {boolean} Whether a fix is enabled for this reason */
function fixPolicy(entry, policy) {
  const reason = (entry.reason ?? '').replace(/^(?:\w*Error:\s*)+/, '');
  if (reason.startsWith(unreviewedParents)) {
    return (
      policy.conflicts &&
      !policy.parkStoppedConflicts &&
      (policy.queueFixOnFailure || stoppedConflict(entry, policy))
    );
  }
  if (stoppedConflict(entry, policy)) {
    return policy.conflicts && !policy.parkStoppedConflicts;
  }
  return !entry.repair && policy.queueFixOnFailure;
}

/** A fix has to be able to change the outcome, and a change that breaks every
 * time must not keep starting jobs.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Processed work */
export async function notify(ctx, p, lane, entry) {
  const policy = await policyFor(ctx, p);
  if (wantsFix(entry, policy) && fixesOf(lane, entry) < fixLimit(policy)) {
    const bases = await ctx.services.jobs.workBases(p, [entry.id]);
    const base = bases.get(entry.id);
    if (!base || !queueAddress([lane.base], base)) {
      return;
    }
    await control(
      ctx,
      { action: 'fix', id: entry.id, base: lane.base },
      'merge-queue',
      true
    );
  }
}
/** Report repairs that stopped only once the queue recorded it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Saved queue
 * @param {Entry[]} stopped - Entries without a usable repair */
export async function announce(ctx, p, lane, stopped) {
  for (const entry of stopped) {
    await notify(ctx, p, lane, entry);
  }
}

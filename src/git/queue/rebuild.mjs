import { isVespiaryError } from '#core/errors.mjs';
import { policyFor as reviewPolicy } from '#services/review/policy.mjs';

import { fix } from './control.mjs';
import { needsReconciliation } from './edit-entry.mjs';
import { fixLimit, fixesOf } from './entry-work.mjs';
import { rebuildFailure } from './failure-cause.mjs';
import { reviewed, saveLane } from './state.mjs';
import { failureText } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './types.d.ts' */
/** @import {Policy} from './retry.mjs' */

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Failed work
 * @param {Policy} policy - Queue settings
 * @returns {boolean} Whether a fresh checkout can repair this change */
export function canRebuild(lane, e, policy) {
  return rebuildFailure(e) && allowed(lane, e, policy);
}

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Known failure
 * @param {Policy} policy - Queue settings
 * @returns {boolean} Whether a new fix is permitted */
function allowed(lane, e, policy) {
  return (
    e.state === 'failed' &&
    !e.fix &&
    !e.gate &&
    !e.needsPerson &&
    !e.awaitsNode &&
    !e.approved &&
    !e.decisionRef &&
    !e.unverified &&
    e.cause !== 'superseded' &&
    e.credentials !== 3 &&
    policy.conflicts &&
    !policy.parkStoppedConflicts &&
    fixesOf(lane, e) < fixLimit(policy)
  );
}

/** @param {Entry} e - Failed work
 * @param {string} tried - Last attempt */
function stop(e, tried) {
  e.rebuild = 'stopped';
  e.reason = `${e.reason}. ${tried.replace(/[.\s]+$/, '')}. Submit a corrected change for review.`;
}

/** Queue at most one new rebuild per pass, including failures from before
 * the upgrade. Record its link in the same transaction as the job.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Current project
 * @param {{old:Lane,lane:Lane}} change - Queue before and after the sweep
 * @param {Policy} policy - Current budget
 * @returns {Promise<boolean>} Whether this pass saved the lane */
export async function recoverEntries(ctx, p, { old, lane }, policy) {
  if (
    lane.paused ||
    lane.entries.some(e => e.inFlight || needsReconciliation(e))
  ) {
    return false;
  }
  let changed = false;
  for (const e of lane.entries) {
    if (e.state !== 'failed' || e.rebuild === 'stopped') {
      continue;
    }
    if (e.rebuild === 'started') {
      const stopped = await checkRebuild(ctx, e);
      changed ||= stopped;
      continue;
    }
    if (!canRebuild(lane, e, policy)) {
      if (awaitingRecovery(e)) {
        stop(e, 'Automatic rebuild unavailable');
        changed = true;
      }
      continue;
    }
    const review = await reviewPolicy(ctx.services.settings, p);
    if (review.paused) {
      continue;
    }
    if (!review.enabled || !review.autoFix || !e.reviewedBase) {
      stop(e, 'Automatic fix or review unavailable');
      changed = true;
      continue;
    }
    return dispatch(ctx, p, { old, lane }, e);
  }
  if (changed) {
    await saveLane(ctx, old, lane);
  }
  return changed;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Original entry
 * @returns {Promise<boolean>} Whether this failure needs an alert */
async function checkRebuild(ctx, e) {
  const id = e.fix;
  if (!id) {
    stop(e, 'The rebuild job is missing');
    return true;
  }
  const job = await ctx.services.jobs.get(id).catch(error => {
    if (!isVespiaryError(error) || error.code !== 'E_NOT_FOUND') {
      throw error;
    }
    return null;
  });
  if (!job) {
    stop(e, 'The rebuild job is missing');
    return true;
  }
  if (
    ['failed', 'cancelled'].includes(job.state) ||
    (job.state === 'parked' &&
      ['attempts', 'target'].includes(job.metadata.parkReason)) ||
    (job.state === 'succeeded' && !job.metadata.pushed && !job.pushError)
  ) {
    const outcome =
      job.state === 'succeeded' ? 'produced no published change' : job.state;
    stop(e, `The rebuild ${outcome}. ${failureText(job.error ?? '')}`.trim());
    return true;
  }
  return false;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Current project
 * @param {{old:Lane,lane:Lane}} change - Queue snapshots
 * @param {Entry} e - Approved work
 * @returns {Promise<boolean>} Whether the queue was saved */
async function dispatch(ctx, p, { old, lane }, e) {
  try {
    await ctx.services.kv.transaction(async () => {
      const job = await ctx.services.jobs.get(e.id);
      const approval = await reviewed(ctx, p, job);
      if (approval.id !== e.review || job.metadata.commit !== e.head) {
        return;
      }
      await fix(ctx, lane, job, {
        actor: 'merge-queue',
        project: p,
        rebuild: true,
      });
      e.rebuild = 'started';
      await ctx.services.audit.record({
        actor: 'merge-queue',
        via: 'merge-queue',
        action: 'merge.fix',
        target: e.id,
        data: { fix: e.fix, base: lane.base },
      });
      await saveLane(ctx, old, lane);
    });
    return e.rebuild === 'started';
  } catch (error) {
    if (e.fix || !isVespiaryError(error)) {
      throw error;
    }
    stop(e, `Could not start a rebuild. ${failureText(error)}`);
    await saveLane(ctx, old, lane);
    return true;
  }
}

/** @param {Entry} e - Work a person has not taken over
 * @returns {boolean} Whether to finish recovery with a reason */
function awaitingRecovery(e) {
  return !e.fix && rebuildFailure(e) && !e.needsPerson && !e.decisionRef;
}

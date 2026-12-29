import { conflict, isVespiaryError } from '#core/errors.mjs';

import { MERGE_QUEUE_ACTOR } from './constants.mjs';
import { missingOrConflict } from './errors.mjs';

/** @import { LaneContext } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry } from './types.d.ts' */
/** @import { Gate } from './gate-repair.mjs' */

export const unfinished = new Set(['queued', 'leased', 'running']);

/** A new run of the checks starts a new series of attempts.
 * @param {Gate} gate - Attempt state
 * @param {string} [part] - Worker within the attempt
 * @returns {{ step: string; failure: string | undefined; }}
 * The step identifier and failure that scope this repair attempt.
 */
export const attemptOf = ({ check, attempts, failure }, part = '') => ({
  step: `${check}:${attempts}${part}`,
  failure,
});

/** Queue a worker once, even if the process stops before it saves the lane.
 * @param {ModuleContext} ctx - Leader
 * @param {{step:string,failure:string|undefined}} attempt - Attempt this worker belongs to, and the checks it repairs
 * @param {Parameters<ModuleContext['services']['queue']['enqueue']>[0]} job - Worker
 * @returns {Promise<string>} Its id */
export async function once(ctx, { step, failure }, job) {
  const { kv, queue } = ctx.services;

  return kv.transaction(async () => {
    const saved = await kv.get('merge.gate', step);
    if (typeof saved === 'string') {
      return saved;
    }
    const { id } = await queue.enqueue(job, MERGE_QUEUE_ACTOR).catch(error => {
      if (!isVespiaryError(error)) {
        throw error;
      }
      throw conflict(
        `${failure}. Could not queue a check repair. ${error.message}`
      );
    });
    await kv.set('merge.gate', step, id);
    return id;
  });
}

/** Cancel a worker nobody waits for. One that crashed stays parked, where it
 * would keep the only review slot of its commit.
 * @param {LaneContext} ctx - Leader
 * @param {string} [id] - Worker
 * @param {string} [reason] - Why it is no longer needed */
export async function dismiss(ctx, id, reason = 'Its attempt ended') {
  if (!id) {
    return;
  }
  const { jobs, queue } = ctx.services;
  try {
    const job = await jobs.get(id);
    if (unfinished.has(job.state) || job.state === 'parked') {
      await queue.cancel(id, { ...MERGE_QUEUE_ACTOR, reason });
    }
  } catch (error) {
    // It may have finished in the meantime, or its record is gone.
    if (!missingOrConflict(error)) {
      throw error;
    }
  }
}

/** Stop the agents of entries that left their repair, for example because an
 * owner removed them.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry[]} entries - Current queue */
export async function stopRepairs(ctx, entries) {
  for (const { state, gate } of entries) {
    if (state === 'repairing' || !gate?.stage) {
      continue;
    }
    for (const id of [gate.job, gate.review]) {
      await dismiss(ctx, id, 'The merge queue entry no longer needs a repair');
    }
    delete gate.stage;
  }
}

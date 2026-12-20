import { escalate, requestReview } from './owner.mjs';
import { retireParked, save } from './state.mjs';

/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Locked work
 * @param {Job} job - Failed review
 * @param {Round} round - Recorded attempt */
export async function failedReview(ctx, job, round) {
  const { data, policy, deps } = ctx;
  const converge = policy.convergence === 'converge';
  const limit = converge ? 3 : 2;
  const contractFailure = converge && job.state === 'succeeded';
  if (!data.retryAt) {
    recordFailure(data, round, contractFailure);
  }
  if ((data.contractFailures ?? 0) >= 2) {
    return escalate(ctx, 'Structured review was invalid twice.');
  }
  if ((data.failures ?? 0) >= limit) {
    await retireParked(ctx, job);
    if (converge) {
      return save(
        ctx,
        'stuck',
        `Review failed after two retries. ${job.error ?? job.id}`
      );
    }
    return escalate(ctx, 'Reviewer failed twice.');
  }
  if (converge && !contractFailure && !data.retryAt) {
    data.retryAt = deps.clock.now() + 15000 * 2 ** ((data.failures ?? 1) - 1);
    return save(ctx, 'reviewing', 'Reviewer failed. Retry scheduled.');
  }
  delete data.retryAt;
  return requestReview(ctx, true);
}

/** @param {Series} data - Stored work item
 * @param {Round} round - Failed attempt
 * @param {boolean} contractFailure - Invalid structured result */
function recordFailure(data, round, contractFailure) {
  data.history.push({
    ...round,
    verdict: 'review failed',
    reviewedSha: null,
    blockers: [],
    minors: [],
  });
  const key = contractFailure ? 'contractFailures' : 'failures';
  data[key] = (data[key] ?? 0) + 1;
}

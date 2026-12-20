import { setTimeout as sleep } from 'node:timers/promises';

import { isVespiaryError } from '#core/errors.mjs';

import {
  FINAL_SETTLE_ERRORS,
  SETTLE_ATTEMPTS,
  SETTLE_MAX_DELAY_MS,
} from './constants.mjs';

/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * Whether recording a result failed for good: a retry would get the same
 * answer, the lease is gone, or the tries ran out.
 *
 * @param {TrackedJob} item - The job
 * @param {unknown} error - What recording it threw
 * @param {number} attempt - Which try failed, from 1
 * @returns {boolean} True when it must not be tried again
 */
const settleFailedForGood = (item, error, attempt) =>
  (isVespiaryError(error) && FINAL_SETTLE_ERRORS.has(error.code)) ||
  item.stopping === 'lost' ||
  attempt >= SETTLE_ATTEMPTS;

/**
 * Records the result (complete/fail), retrying what may pass on a later try
 * with a doubling delay: a primary's database blip comes back as E_INTERNAL,
 * not E_UNAVAILABLE. The heartbeat keeps the lease meanwhile. When the daemon
 * stops first, the job stays on disk and the next start settles it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {(usage: { attempt?: string }) => Promise<unknown>} call - The queue
 * call that records the result and binds the attempt for any delayed final
 * @returns {Promise<boolean>} True once recorded, false when the daemon stopped
 * first
 */
export const settle = async (runtime, item, call) => {
  const { retryMs } = runtime.timings;
  const { job, phase, attempt: wrapper } = item.state;
  const usage = job.agent && phase === 'launched' ? { attempt: wrapper } : {};
  for (let attempt = 1; ; attempt += 1) {
    try {
      await call(usage);
      item.settled = true;

      return true;
    } catch (error) {
      if (settleFailedForGood(item, error, attempt)) {
        throw error;
      }

      if (!runtime.flags.running) {
        return false;
      }

      runtime.log.warn(
        { jobId: item.id, err: error, attempt },
        "could not record the job's result; retrying"
      );
      const delay = Math.min(retryMs * 2 ** (attempt - 1), SETTLE_MAX_DELAY_MS);
      await sleep(delay, undefined, { ref: false });

      if (!runtime.flags.running) {
        return false;
      }
    }
  }
};

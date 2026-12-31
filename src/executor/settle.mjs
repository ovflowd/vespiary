import { setTimeout as sleep } from 'node:timers/promises';

import { hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import { isStoreAway } from '#store/errors.mjs';

import {
  FINAL_SETTLE_ERRORS,
  SETTLE_ATTEMPTS,
  SETTLE_MAX_DELAY_MS,
} from './constants.mjs';

/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * Whether a call to the store or the signer failed for good: a retry would get
 * the same answer, the lease is gone, or the tries ran out.
 *
 * @param {TrackedJob} item - The job
 * @param {unknown} error - What it threw
 * @param {number} attempts - How many tries failed, of those that count
 * @returns {boolean} True when it must not be tried again
 */
const settleFailedForGood = (item, error, attempts) =>
  (isVespiaryError(error) && FINAL_SETTLE_ERRORS.has(error.code)) ||
  item.stopping === 'lost' ||
  item.stopping === 'cancelled' ||
  attempts >= SETTLE_ATTEMPTS;

/**
 * Repeats a call to the store or the signer that may pass on a later try, with
 * a doubling delay. The heartbeat keeps the lease meanwhile. Tries do not count
 * while the database is away: as long as the lease lasts, nobody else may do
 * the job again.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {() => Promise<void>} call - The call
 * @param {{ what: string, until?: () => boolean, patient?: boolean }} options
 * - What the log says is tried, when to give up between two tries, and whether
 * tries do not count either while the primary cannot be reached
 * @returns {Promise<boolean>} True once it passed, false when it was given up
 */
export const keepTrying = async (
  runtime,
  item,
  call,
  { what, until = () => false, patient = false }
) => {
  const { retryMs } = runtime.timings;
  let failures = 0;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await call();

      return true;
    } catch (error) {
      const away =
        isStoreAway(error) || (patient && hasErrorCode(error, 'E_UNAVAILABLE'));
      failures += away ? 0 : 1;

      if (settleFailedForGood(item, error, failures)) {
        throw error;
      }

      if (until()) {
        return false;
      }

      runtime.log.warn(
        { jobId: item.id, err: error, attempt },
        `could not ${what}; retrying`
      );
      const delay = Math.min(retryMs * 2 ** (attempt - 1), SETTLE_MAX_DELAY_MS);
      await sleep(delay, undefined, { ref: false });

      if (until()) {
        return false;
      }
    }
  }
};

/**
 * Records the result (complete/fail). When the daemon stops first, the job
 * stays on disk and the next start settles it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {(usage: { attempt?: string }) => Promise<unknown>} call - The queue
 * call that records the result and binds the attempt for any delayed final
 * @returns {Promise<boolean>} True once recorded, false when the daemon stopped
 * first
 */
export const settle = async (runtime, item, call) => {
  const { job, phase, attempt } = item.state;
  const usage = job.agent && phase === 'launched' ? { attempt } : {};
  /** Records it once. */
  const record = async () => {
    await call(usage);
    item.settled = true;
  };
  /**
   * Whether the daemon stopped.
   *
   * @returns {boolean} True once the daemon is stopping.
   */
  const until = () => !runtime.flags.running;
  const what = "record the job's result";
  const done = await keepTrying(runtime, item, record, {
    what,
    until,
    patient: true,
  });
  return done;
};

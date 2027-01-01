/**
 * The two things the default preset tells on its own, beside what asks for an
 * answer: a job that gave up, at once, and landed work, in the daily digest.
 */

import { hasErrorCode } from '#core/errors.mjs';
import { CI_REPAIR } from '#services/ci-repair-limits.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */

/** Jobs of these are retried or reported by whoever queued them. */
const LOOKED_AFTER = new Set([
  CI_REPAIR,
  'merge-queue',
  'review-autopilot',
  'review-triage',
]);

/** Why a parked job will not go on by itself. */
const FINAL_PARKS = new Set(['attempts', 'target']);

/**
 * @param {VespiaryEvent} event - A job or system event
 * @returns {boolean} Whether it says that a job will not be tried again
 */
const isFinal = ({ type, data }) =>
  type === 'job.failed' ||
  (type === 'job.parked' && FINAL_PARKS.has(String(data.reason)));

/**
 * @param {Services} services - Job lookups
 * @param {VespiaryEvent} event - A job or system event
 * @returns {Promise<boolean>} Whether a job gave up and waits for a person
 */
const gaveUpForGood = async ({ jobs }, event) => {
  const { jobId } = event.data;

  if (!isFinal(event) || typeof jobId !== 'string') {
    return false;
  }

  try {
    const job = await jobs.get(jobId);

    return !LOOKED_AFTER.has(job.createdBy);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return false;
    }
    throw error;
  }
};

/**
 * @param {Services} services - Job lookups
 * @param {VespiaryEvent} event - A job or system event
 * @param {string} level - The preset in force
 * @returns {Promise<{ own: { quietDefault?: 'immediate' }, atOnce: boolean }>}
 * What the notice of a job that gave up does by itself, and whether it goes
 * out although no rule asks for it
 */
export const gaveUpNotice = async (services, event, level) => {
  const gaveUp = await gaveUpForGood(services, event);

  return gaveUp
    ? { own: { quietDefault: 'immediate' }, atOnce: level === 'attention' }
    : { own: {}, atOnce: false };
};

/**
 * @param {Record<string, any>} data - An alert's properties
 * @returns {boolean} Whether it says that the merge queue landed work
 */
export const isLanding = ({ alertTitle }) => alertTitle === 'Merge landed';

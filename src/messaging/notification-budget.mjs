import { LIMITED_KINDS } from './constants.mjs';

/** @import { ChannelRuntime, DeliveryResult, HubDeps, OutboundMessage } from './types.d.ts' */

/**
 * Asks for another attempt at `at` at the latest.
 *
 * @param {DeliveryResult} result - Outcome so far; updated in place
 * @param {number} at - When to try again
 * @returns {void}
 */
export const retryAt = (result, at) => {
  result.pending = true;
  result.retryAt = result.retryAt === null ? at : Math.min(result.retryAt, at);
};

/** @param {OutboundMessage} message - Original notice before digest formatting
 * @returns {'progress'|'group'|null} Its hourly budget, or none when exempt
 */
export const budgetOf = ({ kind }) => {
  if (!LIMITED_KINDS.has(kind)) {
    return null;
  }
  return kind === 'progress' ? 'progress' : 'group';
};

/**
 * Reserve one slot per hourly budget represented in this send. A digest's
 * display kind does not describe the notices it contains.
 *
 * @param {HubDeps} deps - Hub and settings
 * @param {OutboundMessage[]} originals - Notices before formatting
 * @param {ChannelRuntime} runtime - The channel
 * @returns {{ release: () => void, nextAt: number | null }} Reservation or retry time
 */
export const takeBudget = ({ hub }, originals, runtime) => {
  const taken = new Set();
  /** Return all reserved slots if the send cannot proceed. */
  const release = () => {
    for (const budget of taken) {
      hub.limiter.release(budget);
    }
    taken.clear();
  };
  const { perHour } = hub.messagingSettings().rateLimit;
  for (const message of originals) {
    const name = budgetOf(message);
    if (name === null) {
      continue;
    }
    const budget = `${name}:${runtime.id}`;
    if (taken.has(budget)) {
      continue;
    }
    if (!hub.limiter.take(budget, perHour)) {
      release();
      return { release, nextAt: hub.limiter.nextSlotAt(budget, perHour) };
    }
    taken.add(budget);
  }
  return { release, nextAt: null };
};

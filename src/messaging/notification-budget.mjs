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

/**
 * Takes a slot from the channel's hourly budget for rate-limited kinds.
 *
 * @param {HubDeps} deps - Hub and settings
 * @param {OutboundMessage} message - The message
 * @param {ChannelRuntime} runtime - The channel
 * @returns {{ budget: string | null, nextAt: number | null }} The budget a slot
 * was taken from, or when one frees up
 */
export const takeBudget = ({ hub }, message, runtime) => {
  if (!LIMITED_KINDS.has(message.kind)) {
    return { budget: null, nextAt: null };
  }

  const budget =
    message.kind === 'progress'
      ? `progress:${runtime.id}`
      : `group:${runtime.id}`;
  const { perHour } = hub.messagingSettings().rateLimit;

  if (hub.limiter.take(budget, perHour)) {
    return { budget, nextAt: null };
  }

  return { budget: null, nextAt: hub.limiter.nextSlotAt(budget, perHour) };
};

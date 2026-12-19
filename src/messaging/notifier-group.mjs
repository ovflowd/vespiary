import {
  DELIVERY_RETRY_MS,
  LIMITED_KINDS,
  MAX_MENTIONED,
} from './constants.mjs';
import { identityOn } from './model.mjs';

/** @import { Person } from '#services/types.d.ts' */
/**
 * @import {
 *   ChannelRuntime,
 *   Delivery,
 *   DeliveryResult,
 *   HubDeps,
 *   Mention,
 *   OutboundMessage,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} GroupSend
 * @property {Delivery} delivery - What, to whom, and the outcome so far
 * @property {ChannelRuntime} runtime - The channel whose group gets it
 * @property {Person[]} privately - Recipients who already have it privately
 * @property {Person[]} rest - Recipients to mention in the group
 */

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
 * The mentions of people that a platform can tag.
 *
 * @param {Person[]} people - Who to mention
 * @param {string} platform - Platform the message goes to
 * @returns {Mention[]} One mention per person with an identity there
 */
const mentionsOn = (people, platform) =>
  people.flatMap(person => {
    const id = identityOn(person, platform);

    return id ? [{ platformId: id, name: person.name }] : [];
  });

/**
 * Lists names for a sentence.
 *
 * @param {Person[]} people - The people
 * @returns {string} Their names, comma separated
 */
const names = people => people.map(person => person.name).join(', ');

/**
 * The group's copy of a message some recipients got privately: it says so, and
 * when nobody is left to answer in the group it becomes a mere notice.
 *
 * @param {OutboundMessage} message - The message
 * @param {Person[]} privately - Who has it privately
 * @param {Person[]} rest - Who is mentioned in the group
 * @returns {{ message: OutboundMessage, mentioned: Person[] }} The group's
 * version and whom it mentions
 */
const groupCopy = (message, privately, rest) => {
  if (privately.length === 0) {
    return { message, mentioned: rest };
  }

  if (rest.length > 0) {
    const text = `_Also sent to ${names(privately)} as a private message (they answer there)._`;

    return { message: { ...message, title: null, text }, mentioned: rest };
  }

  const text = `_Sent to ${names(privately)} as a private message. They answer there; nothing needed here._`;

  return {
    message: {
      ...message,
      kind: 'info',
      text,
      title: 'Question sent by private message',
    },
    mentioned: [],
  };
};

/**
 * Tells whether a channel's group should get this message now.
 *
 * @param {OutboundMessage} message - The message
 * @param {ChannelRuntime} runtime - The channel
 * @param {Set<string>} done - Delivered targets
 * @returns {boolean} False when it has it already, has no group, or takes no
 * progress
 */
const wantsMessage = (message, runtime, done) => {
  if (done.has(`group:${runtime.id}`) || !runtime.config.group) {
    return false;
  }

  const progressKind = message.kind === 'progress' || message.kind === 'brief';

  return !progressKind || runtime.config.progress;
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

/**
 * Records which message announced an approval; a failure is only logged.
 *
 * @param {HubDeps} deps - Hub and logger
 * @param {ChannelRuntime} runtime - The channel
 * @param {OutboundMessage} message - The message sent
 * @param {string} messageId - Its id on the platform
 * @returns {Promise<void>}
 */
const recordGroupSend = async ({ hub, log }, runtime, message, messageId) => {
  try {
    await hub.recordSent(runtime, message, messageId);
  } catch (error) {
    log.warn(
      { err: error, channel: runtime.id },
      'approval message not recorded'
    );
  }
};

/**
 * Sends a message to one channel's group, within its rate limit, mentioning
 * only the named people.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {GroupSend} send - The delivery, the channel and who to mention
 * @returns {Promise<void>}
 */
export const sendToGroup = async (
  deps,
  { delivery, runtime, privately, rest }
) => {
  const { message, done, result } = delivery;
  const { platform } = runtime;

  if (!wantsMessage(message, runtime, done)) {
    return;
  }

  if (!platform) {
    retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);

    return;
  }

  const { budget, nextAt } = takeBudget(deps, message, runtime);

  if (nextAt !== null) {
    retryAt(result, nextAt);

    return;
  }

  // Retries must stay neutral even if the recipient was removed or changed preferences.
  const copy =
    done.has('private-copy') && !privately.length
      ? {
          message: {
            ...message,
            kind: /** @type {const} */ ('info'),
            title: null,
            text: 'Private notification.',
            ref: null,
          },
          mentioned: rest,
        }
      : groupCopy(message, privately, rest);
  let sent;

  try {
    sent = await platform.sendGroup({
      text: deps.hub.format(runtime, copy.message),
      mentions: mentionsOn(copy.mentioned, runtime.config.platform).slice(
        0,
        MAX_MENTIONED
      ),
      replyTo: message.replyTo[runtime.id] ?? null,
    });
  } catch (error) {
    if (budget) {
      deps.hub.limiter.release(budget);
    }

    runtime.stats.failed += 1;
    deps.log.warn({ err: error, channel: runtime.id }, 'group message failed');
    retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);

    return;
  }

  runtime.stats.sent += 1;
  done.add(`group:${runtime.id}`);
  result.sent += 1;
  await recordGroupSend(deps, runtime, message, sent.messageId);
};

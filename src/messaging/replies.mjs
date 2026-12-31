import { hasErrorCode } from '#core/errors.mjs';
import { readableProjects, seesProject } from '#services/read-scope.mjs';

import {
  DM_CONTEXT_STORED_CHARS,
  REPLY_BATCH,
  REPLY_MAX_AGE_MS,
  REQUEST_MESSAGE_NAMESPACE,
  WEB_CHANNEL_ID,
} from './constants.mjs';
import { guardReply, lookupRecipient } from './direct-message.mjs';
import { identityOn } from './model.mjs';
import { plainText } from './style.mjs';
import { createCoalescedRunner } from './task-runners.mjs';
import { canUseWebChat, channelsWithWeb } from './web-chat.mjs';

/** @import { Logger } from 'pino' */
/** @import { Person, Services } from '#services/types.d.ts' */
/** @import { Hub } from './hub.mjs' */
/** @import { ChannelRuntime, Clock, Platform } from './types.d.ts' */

/** @typedef {Awaited<ReturnType<Services['requests']['undeliveredReplies']>>[number]} PendingReply */

/**
 * @typedef {object} RelayDeps
 * @property {Services} services - Requests, people and kv
 * @property {Hub} hub - Channels and formatting
 * @property {Clock} clock - Time source
 * @property {Logger} log - Logger
 */

/**
 * @typedef {object} ReplyTarget
 * @property {ChannelRuntime} runtime - Channel the reply goes out on
 * @property {Platform} platform - Its connected adapter
 * @property {Person | null} person - Who asked, when still known
 * @property {string | null} platformId - Their id on the channel's platform
 */

/**
 * Sends a reply to the private chat it came from, and remembers it as the
 * context for their answer.
 *
 * @param {RelayDeps} deps - Relay dependencies
 * @param {ReplyTarget} target - Where it goes
 * @param {PendingReply} reply - The reply
 * @returns {Promise<{ messageId: string } | 'drop'>} Drop when the person cannot be reached on
 * this platform
 */
const sendDirect = async (deps, target, reply) => {
  const { services, hub, clock } = deps;
  const { runtime, platform, person } = target;
  const direct = reply.chatKind === 'dm';
  const visibility = { projectId: reply.projectId ?? undefined };
  const origin = await services.kv.get(
    REQUEST_MESSAGE_NAMESPACE,
    reply.requestId
  );
  const platformId =
    origin?.channelId === runtime.id
      ? (origin?.platformId ?? target.platformId)
      : target.platformId;

  if (!person || !platformId || (!direct && !runtime.config.dm)) {
    return 'drop';
  }

  const text = hub.format(runtime, {
    kind: 'reply',
    text: plainText(reply.text),
  });

  const dispatch = guardReply(deps, {
    person,
    runtime,
    destination: platformId,
    visibility,
    deferred: true,
  });
  const sent = await platform.sendDm({
    ...visibility,
    dispatch,
    to: platformId,
    chatId: direct ? reply.chatId : null,
    text,
    requestId: reply.requestId,
  });

  if (runtime.id === WEB_CHANNEL_ID) {
    return sent;
  }
  await services.privateText.rememberDm(`${runtime.id}:${person.id}`, {
    at: clock.now(),
    kind: 'info',
    // Follow-up requests have no project scope. Clear any previous context.
    text:
      reply.projectId === null
        ? reply.text.slice(0, DM_CONTEXT_STORED_CHARS)
        : '',
  });

  return sent;
};

/**
 * Sends a reply to the group, mentioning only the asker and quoting their
 * message.
 *
 * @param {RelayDeps} deps - Relay dependencies
 * @param {ReplyTarget} target - Where it goes
 * @param {PendingReply} reply - The reply
 * @returns {Promise<{ messageId: string }>} Always sent once the platform accepted it
 */
const sendToGroup = async ({ services, hub }, target, reply) => {
  const { runtime, platform, person, platformId } = target;
  const origin = await services.kv.get(
    REQUEST_MESSAGE_NAMESPACE,
    reply.requestId
  );
  const text = hub.format(runtime, {
    kind: 'reply',
    text: plainText(reply.text),
  });

  const sent = await platform.sendGroup({
    text,
    mentions: person && platformId ? [{ platformId, name: person.name }] : [],
    replyTo:
      origin?.channelId === runtime.id ? (origin.messageId ?? null) : null,
  });

  return sent;
};

/**
 * @param {Services} services - Project access
 * @param {Person | null} person - Current poster
 * @param {string | null} projectId - Reply scope
 * @returns {Promise<boolean>} Whether the poster may still read the reply
 */
const canReadReply = async (services, person, projectId) => {
  if (projectId === null) {
    return true;
  }
  if (!person) {
    return false;
  }
  const scope = await readableProjects(services.projects, person);
  return seesProject(scope, projectId);
};

/**
 * Checks that the person is still reachable and allowed to read the reply.
 *
 * @param {RelayDeps['services']} services - Current people and projects
 * @param {Platform} platform - The connected adapter
 * @param {PendingReply} reply - The reply
 * @returns {Promise<{ person: Person | null } | 'drop' | 'later'>} The
 * recipient, or what the sweep does with the reply instead
 */
const recipientOf = async (services, platform, reply) => {
  const person = await lookupRecipient(services, reply.personId);
  if (reply.personId && !person) {
    return 'drop';
  }
  if (reply.source === 'web' && platform.platform !== 'web') {
    return 'later';
  }
  if (platform.platform === 'web' && (!person || !canUseWebChat(person))) {
    return 'drop';
  }
  const visible = await canReadReply(services, person, reply.projectId);
  return visible ? { person } : 'drop';
};

/**
 * Sends one reply back to its chat.
 *
 * @param {RelayDeps} deps - Relay dependencies
 * @param {PendingReply} reply - The reply
 * @returns {Promise<{ messageId: string } | 'drop' | 'later'>} Later when the
 * channel is down or switched off
 */
const deliver = async (deps, reply) => {
  const { services, hub, log } = deps;
  const runtime = reply.channelId ? hub.runtime(reply.channelId) : null;

  if (!runtime) {
    const channels = channelsWithWeb(hub.messagingSettings());

    // Switched off or restarting: it may be back before the reply is too old.
    if (channels.some(channel => channel.id === reply.channelId)) {
      return 'later';
    }

    log.warn(
      { requestId: reply.requestId, channel: reply.channelId },
      'reply for a channel that no longer exists'
    );

    return 'drop';
  }

  const { platform } = runtime;

  if (!platform || platform.status().status !== 'connected') {
    return 'later';
  }

  const recipient = await recipientOf(services, platform, reply);
  if (typeof recipient === 'string') {
    return recipient;
  }
  const { person } = recipient;
  const target = {
    runtime,
    platform,
    person,
    platformId: identityOn(person, runtime.config.platform),
  };
  const send =
    reply.chatKind === 'dm' || reply.projectId ? sendDirect : sendToGroup;
  const outcome = await send(deps, target, reply);

  if (outcome !== 'drop') {
    runtime.stats.sent += 1;
  }

  return outcome;
};

/**
 * Delivers one reply, turning a failure into what the sweep does next.
 *
 * @param {RelayDeps} deps - Relay dependencies
 * @param {PendingReply} reply - The reply
 * @returns {Promise<{ messageId: string } | 'drop' | 'later' | 'retry'>} Retry when the send
 * failed and may work later
 */
const attempt = async (deps, reply) => {
  try {
    return await deliver(deps, reply);
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      deps.log.warn(
        { err: error, requestId: reply.requestId, channel: reply.channelId },
        'reply refused, dropped'
      );

      return 'drop';
    }

    deps.log.warn(
      { err: error, channel: reply.channelId },
      'reply not delivered, will retry'
    );

    return 'retry';
  }
};

/**
 * The chat a reply belongs to; replies to one chat are kept in order.
 *
 * @param {PendingReply} reply - The reply
 * @returns {string} Channel plus private chat, or channel plus group
 */
const chatOf = reply => {
  const chat =
    reply.chatKind === 'dm' ? (reply.chatId ?? reply.personId) : 'group';

  return `${reply.channelId}:${chat}`;
};

/**
 * @param {RelayDeps['services']} services - Knows whether this node's key opens
 * private chats
 * @param {PendingReply} reply - The reply
 * @param {Set<string>} blocked - Channels and chats that wait
 * @returns {boolean} Whether this sweep leaves it undelivered
 */
const waits = ({ privateText }, reply, blocked) =>
  blocked.has(String(reply.channelId)) ||
  blocked.has(chatOf(reply)) ||
  // Another node may read it: here it is neither sent nor given up.
  Boolean(reply.unreadable && privateText.locked());

/** @param {ChannelRuntime|null} runtime - Channel after terms review
 * @param {number} at - Original reply timestamp
 * @returns {number} The earliest delivery timestamp to consider.
 */
const deliveryStart = (runtime, at) => {
  const hold = runtime?.reviewHold;
  if (!hold || at >= hold.until) {
    return at;
  }
  return hold.until - Math.max(0, hold.from - at);
};

/**
 * Delivers every undelivered chat reply once, oldest first.
 *
 * @param {RelayDeps} deps - Relay dependencies
 * @returns {Promise<void>}
 */
const sweepOnce = async deps => {
  const { services, hub, clock, log } = deps;
  const replies = await services.requests.undeliveredReplies({
    source: 'chat',
    includeDashboard: hub.runtime(WEB_CHANNEL_ID)?.platform?.platform === 'web',
    heldChannels: hub
      .runtimes()
      .filter(r => r.awaitingReview)
      .map(r => r.id),
    limit: REPLY_BATCH,
  });
  /**
   * Channels that are down, and chats whose last send failed: later replies
   * there wait, to keep their order.
   */
  /** @type {Set<string>} */
  const blocked = new Set();

  for (const reply of replies) {
    if (reply.source === 'web') {
      reply.channelId = WEB_CHANNEL_ID;
      reply.chatKind = 'dm';
    }

    if (!reply.channelId) {
      continue;
    }

    if (waits(services, reply, blocked)) {
      continue;
    }

    const runtime = hub.runtime(reply.channelId);
    const since = deliveryStart(runtime, reply.at);
    if (clock.now() - since > REPLY_MAX_AGE_MS) {
      log.warn(
        { requestId: reply.requestId },
        'reply too old to send, skipped'
      );
      await services.requests.markDelivered(reply.id);
      continue;
    }

    // Never the notice in place of the answer, and no hold on later ones.
    if (reply.unreadable) {
      continue;
    }

    const leading = await hub.leading();

    if (!leading) {
      return;
    }

    const outcome = await attempt(deps, reply);

    if (outcome === 'retry') {
      blocked.add(chatOf(reply));
    } else if (outcome === 'later') {
      blocked.add(reply.channelId);
    } else {
      await services.requests.markDelivered(
        reply.id,
        outcome === 'drop' ? undefined : outcome.messageId
      );
    }
  }
};

/**
 * The orchestrator answers a chat message by replying on its request; the
 * answer goes back privately when scoped to a project or sent from a DM.
 * Other group answers mention only the asker and quote their message. A failed
 * send stays undelivered and is retried on the next sweep, unless the platform
 * refused it for good (E_FORBIDDEN: the person blocked the bot or left the
 * group), which drops it.
 *
 * @param {RelayDeps} deps - Relay dependencies
 * @returns {{ sweep: () => Promise<void> }} Sweeps once; a call during a sweep
 * runs one more pass after it and shares its promise
 */
export const createReplyRelay = deps => ({
  sweep: createCoalescedRunner(() => sweepOnce(deps)),
});

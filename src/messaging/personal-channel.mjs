import { isDeepStrictEqual } from 'node:util';

import { forbidden } from '#core/errors.mjs';
import { deliveryPlatforms as platforms } from '#services/notifications.mjs';

import { permitsPrivateChat, verifiedDestination } from './direct-message.mjs';
import { identityOn } from './model.mjs';
import { enqueueInternal } from './outbox.mjs';
import { channelsWithWeb } from './web-chat.mjs';

/** @import {ChannelConfig, ChannelRuntime, HubDeps} from './types.d.ts' */
/** @import {Person} from '#services/types.d.ts' */
/** @import {Hub} from './hub.mjs' */

/**
 * Resolve the same permitted bot as the digest, without returning chat IDs.
 * @param {HubDeps['services']} services - Current data
 * @param {string} personId - Signed-in person
 * @param {{channel:typeof platforms[number], now:number}} [test] - Single private test
 * @param {Hub | null} [hub] - Leader's connected adapters
 * @returns {Promise<{connected:string[],unconfirmedChats:string[],offline:string[],dmDisabled:string[],ineligible:string[]}>}
 * Platform labels grouped by connection and verification status.
 */
export const deliveryStatus = async (services, personId, test, hub) => {
  const person = await services.people.get(personId, { idOnly: true });
  const settings = await services.settings.get('messaging');
  const channels = channelsWithWeb(settings);
  const connected = [];
  const offline = [];
  const dmDisabled = [];
  const unconfirmedChats = [];
  const ineligible = [];
  for (const platform of test ? [test.channel] : platforms) {
    const configured = channels.filter(
      c => c.platform === platform && c.enabled
    );
    if (!configured.length) {
      continue;
    }
    const privateBots = configured.filter(c => c.dm);
    if (!privateBots.length) {
      dmDisabled.push(platform);
      continue;
    }
    const routes = await Promise.all(
      privateBots.map(bot => privateReadiness(services, person, bot, hub))
    );
    const ready = privateBots[routes.indexOf('connected')];
    if (ready) {
      connected.push(platform);
      if (test) {
        await queueTest(services, personId, ready.id, test.now);
      }
    } else if (routes.includes('offline')) {
      offline.push(platform);
    } else if (routes.includes('ineligible')) {
      ineligible.push(platform);
    } else if (platform !== 'web' && identityOn(person, platform)) {
      unconfirmedChats.push(platform);
    }
  }
  if (test && !connected.includes(test.channel)) {
    if (ineligible.includes(test.channel)) {
      throw forbidden(
        'Check your chat access and, for WhatsApp, membership in the bot’s group.'
      );
    }
    if (offline.includes(test.channel)) {
      throw forbidden(
        'The bot is offline or its connection could not be checked.'
      );
    }
    throw forbidden('Connect this channel before sending a test.');
  }
  return { connected, unconfirmedChats, offline, dmDisabled, ineligible };
};

/**
 * @param {HubDeps['services']} services - Outbox
 * @param {string} personId - Signed-in recipient
 * @param {string} channel - Verified bot
 * @param {number} now - Queue time
 */
const queueTest = async (services, personId, channel, now) => {
  await enqueueInternal(
    services,
    {
      kind: 'test',
      text: 'Test notification from Vespiary.',
      recipientIds: [personId],
      channel,
      dm: true,
    },
    now
  );
};

/**
 * Resolve confirmation, chat grants and group membership independently.
 * @param {HubDeps['services']} services - Current data
 * @param {Person} person - Current recipient
 * @param {ChannelConfig} bot - Configured private channel
 * @param {Hub | null} [hub] - Leader's connected adapters
 * @returns {Promise<'connected'|'offline'|'ineligible'|'unconfirmed'>} The route status
 */
const privateReadiness = async (services, person, bot, hub) => {
  if (!permitsPrivateChat(person, bot)) {
    return 'ineligible';
  }
  const to = await verifiedDestination(services, person, bot);
  if (!to) {
    return 'unconfirmed';
  }
  const report = await services.eventsLog.latest('messaging.status', {
    subjectId: bot.id,
  });
  if (report && report.data.status !== 'connected') {
    return 'offline';
  }
  const runtime = hub?.runtime(bot.id);
  const adapter = isDeepStrictEqual(runtime?.config, bot)
    ? runtime?.platform
    : null;
  return membershipStatus(bot, adapter, to);
};

/**
 * @param {ChannelConfig} bot - Configured private channel
 * @param {ChannelRuntime['platform'] | undefined} adapter - Live connection, if available
 * @param {string} to - Confirmed recipient
 * @returns {Promise<'connected'|'offline'|'ineligible'>} Whether membership allows the send
 */
const membershipStatus = async (bot, adapter, to) => {
  if (bot.platform !== 'whatsapp' || !bot.group) {
    return 'connected';
  }
  if (!adapter?.canDm) {
    return 'offline';
  }
  try {
    const member = await adapter.canDm(to);
    return member ? 'connected' : 'ineligible';
  } catch {
    return 'offline';
  }
};

/** @param {HubDeps['services']} services - Current data
 * @param {string} personId - Signed-in person
 * @returns {Promise<string[]>} Platform labels with an address awaiting confirmation.
 */
export const unconfirmedChats = async (services, personId) => {
  const status = await deliveryStatus(services, personId);
  return status.unconfirmedChats;
};

/**
 * @param {HubDeps} deps - Messaging
 * @param {Person} person - Current recipient
 * @param {typeof platforms[number]} channel - Preferred platform
 * @returns {Promise<{runtime:ChannelRuntime, confirmedTo:string} | undefined>} The confirmed private route
 */
export const privateRuntime = async ({ services, hub }, person, channel) => {
  for (const runtime of hub.runtimes()) {
    if (
      runtime.config.platform !== channel ||
      !permitsPrivateChat(person, runtime.config)
    ) {
      continue;
    }
    const confirmedTo = await verifiedDestination(
      services,
      person,
      runtime.config
    );
    if (confirmedTo) {
      const status = await membershipStatus(
        runtime.config,
        runtime.platform,
        confirmedTo
      );
      if (status === 'connected') {
        return { runtime, confirmedTo };
      }
    }
  }
};

import { WEB_CHANNEL_ID } from '../constants.mjs';

/**
 * @import {
 *   PlatformFactory,
 *   PlatformName,
 *   PlatformSpec,
 * } from '../types.d.ts'
 */

/** @type {Record<PlatformName, PlatformSpec>} */
export const PLATFORM_SPECS = {
  whatsapp: {
    secrets: [],
    group: /^[\d-]+@g\.us$/,
    groupHint: 'a WhatsApp group JID such as 120363000000000000@g.us',
    pairs: true,
  },
  telegram: {
    secrets: ['botToken'],
    // Numeric only: updates carry the numeric chat id, so an @username group
    // would never match an inbound message.
    group: /^-?\d{1,20}$/,
    groupHint: 'a Telegram chat id such as -1001234567890',
    pairs: false,
  },
  discord: {
    secrets: ['botToken'],
    group: /^\d{15,25}$/,
    groupHint: 'a Discord channel id (a long number)',
    pairs: false,
  },
  slack: {
    secrets: ['botToken', 'appToken'],
    group: /^[CG][A-Z0-9]{6,}$/,
    groupHint: 'a Slack channel id such as C0123456789',
    pairs: false,
  },
  memory: { secrets: [], group: null, groupHint: 'any id', pairs: true },
  web: { secrets: [], group: null, groupHint: 'no group', pairs: false },
};

/**
 * Imports an adapter module. Adapters load lazily, so a node that only uses
 * Telegram never imports discord.js or Baileys.
 *
 * @param {PlatformName} name - Platform
 * @returns {Promise<{ createPlatform: PlatformFactory }>} The adapter module
 */
const importAdapter = name => {
  switch (name) {
    case 'whatsapp':
      return import('./whatsapp.mjs');
    case 'telegram':
      return import('./telegram.mjs');
    case 'discord':
      return import('./discord.mjs');
    case 'slack':
      return import('./slack.mjs');
    case 'memory':
      return import('./memory.mjs');
    case 'web':
      return import('./web.mjs');
    default:
      throw new TypeError(`unknown messaging platform ${name}`);
  }
};

/**
 * Loads a platform's adapter factory.
 *
 * @param {PlatformName} name - Platform
 * @returns {Promise<PlatformFactory>} The factory
 */
export const loadPlatformFactory = async name => {
  const adapter = await importAdapter(name);

  return adapter.createPlatform;
};

/**
 * Why one channel's settings would not work, if they would not.
 *
 * @param {any} channel - A channel as submitted
 * @returns {string | undefined} The problem, or undefined
 */
const channelProblem = channel => {
  const spec = PLATFORM_SPECS[/** @type {PlatformName} */ (channel.platform)];

  if (!spec) {
    return undefined;
  }

  const missing = spec.secrets.filter(key => !channel.secrets?.[key]);

  if (channel.enabled && missing.length > 0) {
    return `messaging channel ${channel.id} (${channel.platform}) needs secrets: ${missing.join(', ')}`;
  }

  if (channel.group && spec.group && !spec.group.test(channel.group)) {
    return `messaging channel ${channel.id}: group must be ${spec.groupHint}`;
  }

  return undefined;
};

/**
 * Settings validator: required secrets per platform and the shape of `group`,
 * so a broken channel is refused when it is saved instead of failing later on
 * the leader.
 *
 * @param {string} section - Settings section being written
 * @param {any} value - Its new value
 * @returns {string | undefined} The first problem, or undefined
 */
export const validateMessagingSettings = (section, value) => {
  if (section !== 'messaging') {
    return undefined;
  }

  for (const channel of value?.channels ?? []) {
    if (channel.id === WEB_CHANNEL_ID && value?.web?.enabled !== false) {
      return `messaging channel id ${WEB_CHANNEL_ID} is the dashboard chat's: rename the channel, or turn the dashboard chat off`;
    }

    const problem = channelProblem(channel);

    if (problem) {
      return problem;
    }
  }

  return undefined;
};

import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ChannelCard } from '../channels/channel-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;
const GROUP = '120363000000000000@g.us';
const PAIR_HINT =
  "Scan a QR code with the phone that should be Vespiary's number.";

/**
 * A channel as GET /messaging/channels lists it: a WhatsApp number, paired,
 * connected, with no group picked yet.
 */
const WHATSAPP = {
  id: 'team',
  platform: 'whatsapp',
  label: 'Team WhatsApp',
  enabled: true,
  group: null,
  progress: true,
  commands: true,
  dm: true,
  status: 'connected',
  detail: null,
  reason: null,
  linked: true,
  account: '15555550100',
  since: Date.now() - 12 * MINUTE,
  manualDown: false,
  capabilities: null,
  stats: null,
};

/** A WhatsApp number that was never linked. */
const UNPAIRED = {
  ...WHATSAPP,
  status: 'needs_pairing',
  detail: 'pair from the dashboard or with `vespiary messaging pair`',
  linked: false,
  account: null,
};

/** The same on Telegram, with a bot token, already in a group. */
const TELEGRAM = {
  ...WHATSAPP,
  id: 'ops',
  platform: 'telegram',
  label: 'Ops on Telegram',
  group: '-1001234567890',
  linked: null,
  account: '@vespiary_bot',
};

/**
 * Checks every button of the card, in order (the primary one starred, Remove
 * by its label), and the line under the heading: the next step's hint, or
 * the status detail.
 *
 * @param {string[]} expected - The labels
 * @param {string | null} note - The line, or null when there is none
 * @returns {NonNullable<StoryObj<typeof ChannelCard>['play']>} The check
 */
const shows =
  (expected, note) =>
  async ({ canvasElement }) => {
    const card = canvasElement.querySelector('article');
    const labels = [
      ...(card?.querySelectorAll(':scope > .row button') ?? []),
    ].map(button => {
      const label =
        button.getAttribute('aria-label') ?? button.textContent?.trim();

      return `${button.classList.contains('primary') ? '*' : ''}${label}`;
    });
    const line = card?.querySelector(':scope > p.muted');

    await expect(labels).toEqual(expected);
    await expect(line?.textContent?.trim() ?? null).toBe(note);
  };

/** @type {Meta<typeof ChannelCard>} */
export default {
  title: 'Channels/ChannelCard',
  component: ChannelCard,
  args: { channel: WHATSAPP, allIds: ['team'], onChanged: () => {} },
  render: args =>
    html`<div class="grid wide"><${ChannelCard} ...${args} /></div>`,
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppUnpaired = {
  args: { channel: UNPAIRED },
  play: shows(['*Pair', 'Disable', 'Edit', 'Remove team'], PAIR_HINT),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppPairing = {
  args: {
    channel: {
      ...UNPAIRED,
      status: 'connecting',
      detail: 'preparing a QR code',
      reason: 'pairing',
    },
  },
  play: shows(
    ['*Pair', 'Disable', 'Edit', 'Remove team'],
    'preparing a QR code'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppLoggedOut = {
  args: {
    channel: {
      ...UNPAIRED,
      group: GROUP,
      detail: 'logged out by WhatsApp; pair again',
      reason: 'logged_out',
    },
  },
  play: shows(
    ['*Re-pair', 'Disable', 'Edit', 'Remove team'],
    'Vespiary was logged out of WhatsApp. Scan a new QR code to link the phone again.'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppPairedWithoutGroup = {
  play: shows(
    ['*Pick group', 'Disconnect', 'Unlink', 'Disable', 'Edit', 'Remove team'],
    'Pick the group for progress, commands and approvals.'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppReady = {
  args: { channel: { ...WHATSAPP, group: GROUP } },
  play: shows(
    [
      'Test message',
      'Change group',
      'Disconnect',
      'Unlink',
      'Disable',
      'Edit',
      'Remove team',
    ],
    null
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppReconnecting = {
  args: {
    channel: {
      ...WHATSAPP,
      group: GROUP,
      status: 'connecting',
      detail: 'connection lost (code 428), retrying in 4 s',
    },
  },
  play: shows(
    ['Disconnect', 'Disable', 'Edit', 'Remove team'],
    'connection lost (code 428), retrying in 4 s'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppInError = {
  args: {
    channel: {
      ...WHATSAPP,
      group: GROUP,
      status: 'error',
      detail: 'another WhatsApp Web client replaced this session',
    },
  },
  play: shows(
    ['*Reconnect', 'Unlink', 'Disable', 'Edit', 'Remove team'],
    'another WhatsApp Web client replaced this session'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppFailedBeforePairing = {
  args: {
    channel: {
      ...UNPAIRED,
      status: 'error',
      detail: 'getaddrinfo EAI_AGAIN web.whatsapp.com',
    },
  },
  play: shows(
    ['*Reconnect', 'Disable', 'Edit', 'Remove team'],
    'getaddrinfo EAI_AGAIN web.whatsapp.com'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppDisconnected = {
  args: {
    channel: {
      ...WHATSAPP,
      group: GROUP,
      status: 'stopped',
      detail: 'disconnected by an admin',
      manualDown: true,
    },
  },
  play: shows(
    ['*Connect', 'Disable', 'Edit', 'Remove team'],
    'disconnected by an admin'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppDisabled = {
  args: {
    channel: {
      ...UNPAIRED,
      enabled: false,
      status: 'disabled',
      detail: null,
      since: null,
    },
  },
  play: shows(['*Enable', 'Edit', 'Remove team'], null),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const TelegramReady = {
  args: { channel: TELEGRAM },
  play: shows(
    [
      'Test message',
      'Change group',
      'Disconnect',
      'Disable',
      'Edit',
      'Remove ops',
    ],
    null
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const TelegramWithoutGroup = {
  args: { channel: { ...TELEGRAM, group: null } },
  play: shows(
    ['*Pick group', 'Disconnect', 'Disable', 'Edit', 'Remove ops'],
    'Pick the group for progress, commands and approvals.'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const TelegramInError = {
  args: {
    channel: {
      ...TELEGRAM,
      status: 'error',
      detail: 'getMe: 502 Bad Gateway',
      account: null,
    },
  },
  play: shows(
    ['*Reconnect', 'Disable', 'Edit', 'Remove ops'],
    'getMe: 502 Bad Gateway'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const TelegramTokenRefused = {
  args: {
    channel: {
      ...TELEGRAM,
      status: 'error',
      detail: 'invalid bot token (check it with @BotFather)',
      reason: 'credentials',
      account: null,
    },
  },
  play: shows(
    ['*Edit token', 'Reconnect', 'Disable', 'Remove ops'],
    'invalid bot token (check it with @BotFather)'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const Disconnected = {
  args: {
    channel: {
      ...TELEGRAM,
      platform: 'slack',
      label: 'Slack',
      group: 'C0123456789',
      status: 'stopped',
      detail: 'disconnected by an admin',
      manualDown: true,
    },
  },
  play: shows(
    ['*Connect', 'Disable', 'Edit', 'Remove ops'],
    'disconnected by an admin'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const Disabled = {
  args: {
    channel: {
      ...TELEGRAM,
      platform: 'discord',
      label: 'Discord',
      group: '123456789012345678',
      enabled: false,
      status: 'disabled',
      since: null,
    },
  },
  play: shows(['*Enable', 'Edit', 'Remove ops'], null),
};

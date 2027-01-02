import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { ChannelCard } from '../channels/channel-card.mjs';
import { TestMessageDialog } from '../channels/test-message-dialog.mjs';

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
  detail: 'no phone linked yet',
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
 * Checks the card's button, which leaves the page's one main button to Add
 * channel, the entries of its menu in order, and the line under the heading: the next step's hint, or
 * the status detail. The status is on the line of the name, once.
 *
 * @param {string | null} main - The button's label, if it has one
 * @param {string[]} expected - The entries
 * @param {string | null} note - The line, or null when there is none
 * @returns {NonNullable<StoryObj<typeof ChannelCard>['play']>} The check
 */
const shows =
  (main, expected, note) =>
  async ({ canvas, canvasElement }) => {
    const card = canvas.getByRole('article');
    const button = card.querySelector(
      ':scope > .control-row > button:not([aria-expanded])'
    );
    if (main) {
      await expect(button).toHaveAccessibleName(new RegExp(`^${main} `));
      await expect(button).toHaveTextContent(/^$/);
    } else {
      await expect(button).toBeNull();
    }
    await expect(card.querySelector('.primary')).toBeNull();

    const more = canvas.getByRole('button', { name: /^More actions for / });
    await userEvent.click(more);
    const menu = canvas.getByRole('group', { name: /^More actions for / });
    await expect(
      [...menu.querySelectorAll('button')].map(entry =>
        entry.textContent?.trim()
      )
    ).toEqual(expected);
    await userEvent.keyboard('{Escape}');

    const line = card.querySelector(':scope > p.muted');
    await expect(line?.textContent?.trim() ?? null).toBe(note);

    const badges = canvasElement.querySelectorAll('.badge');
    await expect(badges).toHaveLength(1);
    const badge = badges[0].getBoundingClientRect();
    const name = canvas.getByRole('heading').getBoundingClientRect();
    await expect(badge.top + badge.height / 2).toBeLessThan(name.bottom);
  };

/** @type {Meta<typeof ChannelCard>} */
export default {
  title: 'Channels/ChannelCard',
  component: ChannelCard,
  subcomponents: { TestMessageDialog },
  args: { channel: WHATSAPP, onChanged: () => {}, onEdit: () => {} },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async () => ({
      groups: [
        { id: GROUP, name: 'Release crew' },
        { id: TELEGRAM.group, name: 'Ops' },
      ],
    }));
    return () => get.mockRestore();
  },
  render: args =>
    html`<div class="grid wide"><${ChannelCard} ...${args} /></div>`,
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppUnpaired = {
  args: { channel: UNPAIRED },
  play: shows('Pair', ['Edit', 'Disable', 'Remove'], PAIR_HINT),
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
  play: shows('Pair', ['Edit', 'Disable', 'Remove'], 'preparing a QR code'),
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
    'Re-pair',
    ['Edit', 'Disable', 'Remove'],
    'Vespiary was logged out of WhatsApp. Scan a new QR code to link the phone again.'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppPairedWithoutGroup = {
  play: shows(
    'Pick group',
    ['Disconnect', 'Unlink', 'Edit', 'Disable', 'Remove'],
    'Pick the group for commands and mentions.'
  ),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const WhatsAppReady = {
  args: { channel: { ...WHATSAPP, group: GROUP } },
  play: shows(
    'Test message',
    ['Change group', 'Disconnect', 'Unlink', 'Edit', 'Disable', 'Remove'],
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
    null,
    ['Disconnect', 'Edit', 'Disable', 'Remove'],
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
    'Reconnect',
    ['Unlink', 'Edit', 'Disable', 'Remove'],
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
    'Reconnect',
    ['Edit', 'Disable', 'Remove'],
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
    'Connect',
    ['Edit', 'Disable', 'Remove'],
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
  play: shows('Enable', ['Edit', 'Remove'], null),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const TelegramReady = {
  args: { channel: TELEGRAM },
  play: shows(
    'Test message',
    ['Change group', 'Disconnect', 'Edit', 'Disable', 'Remove'],
    null
  ),
};

/**
 * The group reads by its name, its id only in the tooltip.
 *
 * @type {StoryObj<typeof ChannelCard>}
 */
export const GroupByName = {
  args: { channel: TELEGRAM },
  play: async ({ canvas }) => {
    const name = await canvas.findByText('Ops');
    await expect(canvas.queryByText(TELEGRAM.group)).toBeNull();
    await userEvent.hover(name);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(TELEGRAM.group);
  },
};

/**
 * Only a connected channel can ask for the name; until then the card says that
 * a group is picked, not its id.
 *
 * @type {StoryObj<typeof ChannelCard>}
 */
export const GroupWithoutName = {
  args: { channel: { ...TELEGRAM, status: 'connecting' } },
  play: async ({ canvas }) => {
    const group = await canvas.findByText('Picked');
    await expect(canvas.queryByText(TELEGRAM.group)).toBeNull();
    await userEvent.hover(group);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(TELEGRAM.group);
  },
};

/** @type {StoryObj<typeof ChannelCard>} */
export const TelegramWithoutGroup = {
  args: { channel: { ...TELEGRAM, group: null } },
  play: shows(
    'Pick group',
    ['Disconnect', 'Edit', 'Disable', 'Remove'],
    'Pick the group for commands and mentions.'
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
    'Reconnect',
    ['Edit', 'Disable', 'Remove'],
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
    'Edit token',
    ['Reconnect', 'Disable', 'Remove'],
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
    'Connect',
    ['Edit', 'Disable', 'Remove'],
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
  play: shows('Enable', ['Edit', 'Remove'], null),
};

/** @type {StoryObj<typeof ChannelCard>} */
export const SendTestMessage = {
  args: { channel: TELEGRAM },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockResolvedValue({ ok: true });
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: /^Test message / })
      );
      const dialog = canvas.getByRole('dialog', {
        name: 'Send a test message',
      });
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Send' })
      );
      await expect(post).toHaveBeenCalledWith('/messaging/channels/ops/test', {
        text: 'Hello from Vespiary',
      });
    } finally {
      post.mockRestore();
    }
  },
};

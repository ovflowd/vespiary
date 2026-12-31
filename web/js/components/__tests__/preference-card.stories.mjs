import { useState } from 'preact/hooks';
import { expect, fn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { DeliverySettings } from '../../pages/profile/delivery.mjs';
import { PreferenceCard, PreferenceRow } from '../preference-card.mjs';

/** @import { VNode } from 'preact' */
/** @import {StoryObj} from '@storybook/preact-vite' */
export default {
  title: 'Profile/Notifications',
  component: DeliverySettings,
  subcomponents: { PreferenceCard, PreferenceRow },
  args: { connected: ['web'], unconfirmedChats: ['telegram'], refresh: fn() },
  beforeEach: () => {
    const post = api.post;
    api.post = fn(async () => ({}));
    return () => {
      api.post = post;
      toasts.value = [];
    };
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const Defaults = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const web = canvas.getByRole('switch', { name: 'Dashboard chat' });
    const jobs = canvas.getByRole('combobox', {
      name: 'Jobs for Dashboard chat',
    });
    await expect(web).not.toBeChecked();
    await expect(jobs).toHaveValue('Off');
    for (const name of ['Approvals', 'Requests']) {
      await expect(
        canvas.getByRole('combobox', { name: `${name} for Dashboard chat` })
      ).toHaveValue('All');
    }
    await expect(
      canvas.getByRole('link', { name: 'Connect Telegram' })
    ).toHaveAttribute('href', '#/profile/notifications?connect=telegram');
    await userEvent.click(web);
    await canvas.findByText('Saved');
    await userEvent.selectOptions(jobs, 'Only critical');
    await expect(api.post).toHaveBeenLastCalledWith(
      '/notifications',
      expect.objectContaining({
        channels: ['web'],
        byChannel: {
          web: expect.objectContaining({
            kinds: ['approval', 'request', 'job'],
            onlyCritical: ['job'],
          }),
        },
        action: 'delivery',
      })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Send test to Dashboard chat' })
    );
    await expect(api.post).toHaveBeenLastCalledWith('/notifications', {
      action: 'test',
      channel: 'web',
    });
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const BrowserCategories = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const browser = canvas.getByLabelText(
      'Approvals for Browser notifications'
    );
    const dashboard = canvas.getByLabelText('Approvals for Dashboard chat');
    await expect(browser).toHaveValue('All');
    await userEvent.selectOptions(browser, 'Off');
    await canvas.findByText('Saved');
    await expect(dashboard).toHaveValue('All');
    await expect(api.post).toHaveBeenLastCalledWith(
      '/notifications',
      expect.objectContaining({
        kinds: ['request'],
        byChannel: expect.objectContaining({
          web: { kinds: ['approval', 'request'], onlyCritical: [] },
        }),
      })
    );
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const Overnight = {
  args: {
    connected: ['web', 'discord'],
    delivery: {
      channels: ['discord'],
      kinds: ['security', 'job'],
      onlyCritical: ['job'],
      start: 22,
      end: 7,
      allowCritical: true,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByLabelText('From')).toHaveAttribute('type', 'time');
    await expect(
      canvas.getByRole('switch', { name: /Allow critical/ })
    ).toBeChecked();
    await userEvent.click(
      canvas.getByRole('switch', { name: 'Pause delivery' })
    );
    await expect(api.post).toHaveBeenCalledWith(
      '/notifications',
      expect.objectContaining({ start: 0, end: 0 })
    );
    await expect(canvas.queryByLabelText('Until')).toBeNull();
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const SaveFailed = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    api.post = fn(async () => {
      throw new Error('Offline');
    });
    const web = canvas.getByRole('switch', { name: 'Dashboard chat' });
    await userEvent.click(web);
    await canvas.findByText(/Previous settings restored/);
    await expect(web).not.toBeChecked();
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const MemberProfile = {
  parameters: { rights: { admin: false, projects: [], actions: ['request'] } },
  beforeEach: () => {
    const get = api.get;
    api.get = async () => ({ connected: ['web'], offline: ['discord'] });
    return () => {
      api.get = get;
    };
  },
  render: () => html`<${ProfilePage} notifications />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText('Offline');
    await expect(
      canvas.getByRole('tab', { name: 'Notifications' })
    ).toHaveAttribute('aria-selected', 'true');
    await expect(
      canvas.getByRole('switch', { name: 'Telegram' })
    ).toBeEnabled();
  },
};

/**
 * Render each Profile tab with the same signed-in member.
 * @returns {VNode} Markup for the profile page.
 */
const MemberRecordsDemo = () => {
  const [sessions, showSessions] = useState(false);
  return html`<button onClick=${() => showSessions(true)}>Show sessions</button>
    <${ProfilePage} sessions=${sessions} />`;
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const MemberRecords = {
  parameters: MemberProfile.parameters,
  beforeEach: () => {
    const get = api.get;
    const person = {
      id: 'person_story',
      name: 'Claudio',
      roles: ['member'],
      identities: {},
    };
    api.get = async () => ({
      person,
      passkeys: [{ id: 'key-1', label: 'Desk passkey' }],
      sessions: [
        { id: 'session-1', person, credentialId: 'key-1', current: true },
      ],
    });
    return () => {
      api.get = get;
    };
  },
  render: () => html`<${MemberRecordsDemo} />`,
  play: async ({ canvas, userEvent: interact }) => {
    const passkey = await canvas.findByText('Desk passkey');
    await expect(passkey).toBeVisible();
    await interact.click(canvas.getByRole('button', { name: 'Show sessions' }));
    await canvas.findByText('Desk passkey');
    await expect(canvas.getByText('This browser')).toBeVisible();
    await expect(
      canvas.queryByRole('button', {
        name: /sign out|end session|add a passkey/i,
      })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const PersonalChannels = {
  args: {
    connected: ['web', 'whatsapp', 'slack'],
    dmDisabled: ['discord'],
    delivery: {
      channels: ['slack', 'whatsapp'],
      kinds: ['job'],
      onlyCritical: ['job'],
      start: 0,
      end: 0,
      byChannel: { whatsapp: { kinds: ['request'], intervalMinutes: 60 } },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Private messages disabled')).toBeVisible();
    await expect(canvas.queryByLabelText('Jobs for Telegram')).toBeNull();
    await expect(canvas.getByLabelText('Jobs for WhatsApp')).toHaveValue('Off');
    await expect(canvas.getByLabelText('Jobs for Slack')).toHaveValue(
      'Only critical'
    );
    await userEvent.selectOptions(
      canvas.getByLabelText('Summaries for Slack'),
      '15'
    );
    await expect(api.post).toHaveBeenLastCalledWith(
      '/notifications',
      expect.objectContaining({
        byChannel: {
          whatsapp: { kinds: ['request'], intervalMinutes: 60 },
          slack: { kinds: ['job'], onlyCritical: ['job'], intervalMinutes: 15 },
        },
      })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Send test to WhatsApp' })
    );
    await expect(api.post).toHaveBeenLastCalledWith('/notifications', {
      action: 'test',
      channel: 'whatsapp',
    });
  },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const AllConnected = {
  args: { connected: ['web', 'telegram', 'discord', 'whatsapp', 'slack'] },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const AwaitingConfirmation = {
  args: { connected: [], unconfirmedChats: ['whatsapp', 'slack'] },
};

/** @type {StoryObj<typeof DeliverySettings>} */
export const ChatAccessRequired = {
  args: { ineligible: ['whatsapp'] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Chat access required')).toBeVisible();
    await expect(
      canvas.getByText(/membership in the bot’s group/)
    ).toBeVisible();
    await expect(
      canvas.queryByRole('link', { name: 'Connect WhatsApp' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Send test to WhatsApp' })
    ).toBeNull();
  },
};

import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat.mjs';
import { html } from '../../lib/html.mjs';
import {
  Delivery,
  NotificationToolbar,
  PanelHeader,
  Occurrences,
} from '../notification-controls.mjs';
import { Bell, Inbox, Notifications } from '../notifications.mjs';

const items = Array.from({ length: 50 }, (_, i) => ({
  key: String(i),
  title: ['Update available', 'Job failed', 'Work finished'][i % 3],
  detail: 'Build service · production',
  at: Date.now() - i * 60000,
  kind: ['update', 'job', 'activity'][i % 3],
  actionable: i % 3 === 1,
  severity: ['info', 'critical', 'info'][i % 3],
  path: '/',
  read: i % 3 === 2,
}));
const mixed = [
  ...items.slice(0, 2),
  items[2],
  {
    ...items[3],
    title: 'Build failed',
    kind: 'alert',
    severity: 'critical',
    actionable: true,
    occurrences: 7,
  },
  {
    ...items[4],
    title: 'Review deployment',
    kind: 'approval',
    severity: 'warning',
    ref: '123',
    at: Date.now() - 86400000,
  },
  {
    ...items[5],
    kind: 'account',
    title: `Account ${'Long text '.repeat(20)}`,
    detail: 'A long description '.repeat(30),
    at: Date.now() - 200000000,
  },
];
export default {
  title: 'Components/Notifications',
  component: Inbox,
  subcomponents: { PanelHeader, Occurrences, Delivery, NotificationToolbar },
  args: { items: mixed, change: fn() },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const Mixed = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const more = canvas.getByRole('combobox', {
      name: 'More options for Work finished',
    });
    await userEvent.selectOptions(more, 'unread');
    await expect(args.change).toHaveBeenCalledWith('unread', '2');
    await userEvent.selectOptions(more, 'mute');
    await expect(args.change).toHaveBeenCalledWith('mute', 'activity');
  },
};
export const Loading = {
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    const get = api.get;
    const pending = Promise.withResolvers();
    api.get = () => pending.promise;
    inboxOpen.value = true;
    return () => {
      inboxOpen.value = false;
      api.get = get;
      pending.resolve({ items: [] });
    };
  },
  render: () => html`<${Notifications} />`,
};
export const Empty = { args: { items: [] } };
export const LongList = { args: { items } };
export const Snoozed = { args: { items: items.slice(1, 3) } };
/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const SmallScreen = {
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    inboxOpen.value = false;
    const get = api.get;
    api.get = async url => ({
      unconfirmedChats: ['telegram'],
      count: 2,
      critical: 1,
      next: null,
      unread: 2,
      items: items
        .slice(0, 3)
        .filter(row =>
          row.title
            .toLowerCase()
            .includes(
              new URL(url, 'https://example.org').searchParams.get('query') ??
                ''
            )
        ),
    });
    return () => {
      inboxOpen.value = false;
      api.get = get;
    };
  },
  render: () => html`<${Bell} /><${Notifications} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = await canvas.findByRole('button', {
      name: 'Notifications, 2 need action',
    });
    await userEvent.click(bell);
    const expand = await canvas.findByRole('button', {
      name: 'Search notifications',
    });
    await userEvent.click(expand);
    const search = await canvas.findByRole('searchbox');
    await userEvent.type(search, 'failed');
    await waitFor(() => expect(canvas.getByText('Job failed')).toBeVisible());
    await waitFor(() => expect(canvas.queryByText('Work finished')).toBeNull());
    await userEvent.clear(search);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Delivery settings' })
    );
    await expect(
      canvas.getByText(/telegram — Confirm this chat/)
    ).toBeVisible();
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const Center = {
  ...SmallScreen,
  beforeEach: () => {
    inboxOpen.value = false;
    const get = api.get;
    api.get = async url => {
      const params = new URL(url, 'https://example.org').searchParams;
      const start = Number(params.get('cursor'));
      const rows = mixed.filter(row => !params.has('unread') || !row.read);
      return {
        count: 4,
        critical: 2,
        unread: 4,
        items: rows.slice(start, start + 3),
        next: start + 3 < rows.length ? start + 3 : null,
      };
    };
    return () => {
      inboxOpen.value = false;
      api.get = get;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = await canvas.findByRole('button', {
      name: 'Notifications, 4 need action',
    });
    await userEvent.click(bell);
    await canvas.findByText(/×7, latest/);
    await canvas.findByRole('button', { name: 'Review' });
    const only = canvas.getByRole('checkbox', { name: 'Unread only' });
    await userEvent.click(only);
    await waitFor(() => expect(canvas.queryByText('Work finished')).toBeNull());
    await userEvent.click(only);
    await canvas.findByText('Work finished');
    await canvas.findByText(/×7, latest/);
  },
};

const activity = {
  ...items[2],
  title: '**Progress**',
  detail: 'Done `j_214` on _main_',
  summary: '2 jobs finished in the last hour',
  occurrences: 2,
  history: [{ ...items[3], title: 'Earlier build', detail: 'Done `j_213`' }],
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const GroupedActivity = {
  args: { items: [activity] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Progress').tagName).toBe('STRONG');
    await expect(canvas.getByText('j_214').tagName).toBe('CODE');
    await expect(canvas.getByText('main').tagName).toBe('EM');
    await expect(canvas.queryByText('Open')).toBeNull();
    const group = canvas.getByRole('button', { name: activity.summary });
    await userEvent.click(group);
    await expect(canvas.getByText('Earlier build')).toBeVisible();
    await expect(group).toHaveFocus();
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(group);
    await expect(canvas.queryByText('Earlier build')).toBeNull();
    await expect(group).toHaveFocus();
    await expect(group).toHaveAttribute('aria-expanded', 'false');
  },
};
export const ActionItems = {
  args: {
    items: [
      mixed[4],
      {
        ...items[1],
        kind: 'request',
        title: 'Choose a branch',
        path: '/requests/one',
      },
      { ...items[4], kind: 'security', title: 'Security advisory' },
    ],
  },
};
export const LongText = {
  args: {
    items: [{ ...items[2], detail: `Build output \`${'a'.repeat(160)}\`` }],
  },
};

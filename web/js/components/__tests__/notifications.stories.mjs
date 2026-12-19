import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { Bell, Inbox, Notifications } from '../notifications.mjs';

const items = Array.from({ length: 50 }, (_, i) => ({
  key: String(i),
  title: ['Update available', 'Job failed', 'Work finished'][i % 3],
  detail: 'Build service · production',
  at: Date.now() - i * 60000,
  kind: i % 3 ? 'job' : 'update',
  severity: ['warning', 'critical', 'info'][i % 3],
  path: '/',
  read: false,
}));
export default {
  title: 'Components/Notifications',
  component: Inbox,
  subcomponents: { Bell, Notifications },
  args: { items: items.slice(0, 3), change: fn() },
};
export const Mixed = {};
export const Empty = { args: { items: [] } };
export const LongList = { args: { items } };
export const Snoozed = { args: { items: items.slice(1, 3) } };
/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const SmallScreen = {
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    const get = api.get;
    api.get = async () => ({
      unconfirmedChats: ['telegram'],
      count: 2,
      critical: 1,
      next: null,
      items: items.slice(0, 3),
    });
    return () => {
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
    const search = await canvas.findByRole('searchbox');
    await userEvent.type(search, 'failed');
    await waitFor(() => expect(canvas.getByText('Job failed')).toBeVisible());
    await waitFor(() => expect(canvas.queryByText('Work finished')).toBeNull());
    await userEvent.clear(search);
    await userEvent.click(canvas.getByText('Chat delivery'));
    await expect(
      canvas.getByText(/telegram — Confirm this chat/)
    ).toBeVisible();
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const JobProjects = {
  args: {
    items: [
      { ...items[1], projectId: 'p_build' },
      { ...items[2], projectId: 'p_deleted' },
    ],
  },
  beforeEach: () => {
    const get = api.get;
    api.get = async () => ({
      projects: [
        {
          id: 'p_build',
          name: 'build-service',
          sourceKind: 'git',
          source: 'git@github.com:org/build.git',
        },
      ],
    });
    return () => {
      api.get = get;
    };
  },
  play: async ({ canvas }) => {
    const project = await canvas.findByRole('link', { name: 'build-service' });
    await expect(project).toHaveAttribute('href', '#/projects?project=p_build');
    await expect(canvas.queryByRole('link', { name: 'p_deleted' })).toBeNull();
    await waitFor(() => expect(canvas.getByText(/p_deleted/)).toBeVisible());
  },
};

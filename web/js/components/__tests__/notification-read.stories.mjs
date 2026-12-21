import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { toasts } from '../../lib/toast.mjs';
import { Bell, Notifications } from '../notifications.mjs';

/** @import {StoryObj} from '@storybook/preact-vite' */
const group = {
  key: 'one',
  title: 'Build failed',
  kind: 'alert',
  severity: 'critical',
  detail: 'Deploy',
  occurrences: 3,
  actionable: true,
  at: Date.now(),
  path: '/',
  read: false,
};
const single = {
  ...group,
  key: 'two',
  title: 'Review changes',
  severity: 'warning',
  occurrences: 1,
};
let remaining = [group, single];
const stream = new EventTarget();
Object.assign(stream, { close: fn() });
export default {
  title: 'Components/NotificationRead',
  component: Notifications,
  parameters: { layout: 'fullscreen' },
  render: () => html`<${Bell} /><${Notifications} />`,
  beforeEach: () => {
    remaining = [group, single];
    const { get, post, stream: original } = api;
    api.get = async () => ({
      count: remaining.length,
      unread: remaining.length,
      critical: Number(remaining.includes(group)),
      items: remaining,
    });
    api.stream = () => /** @type {EventSource} */ (stream);
    inboxOpen.value = false;
    connectLive();
    return () => {
      disconnectLive();
      inboxOpen.value = false;
      toasts.value = [];
      Object.assign(api, { get, post, stream: original });
    };
  },
};

/** @param {HTMLElement} element - Canvas */
const start = async element => {
  const canvas = within(element);
  const bell = await canvas.findByRole('button', {
    name: 'Notifications, 2 need attention',
  });
  await userEvent.click(bell);
  const actions = await canvas.findByRole('button', { name: 'Needs action' });
  await userEvent.click(actions);
  await waitFor(() => expect(actions).toHaveAttribute('aria-pressed', 'true'));
  await canvas.findByText('Build failed');
  return { canvas, bell };
};

/** @type {StoryObj<typeof Notifications>} */
export const GroupAndAll = {
  play: async ({ canvasElement }) => {
    const { canvas, bell } = await start(canvasElement);
    const pending = Promise.withResolvers();
    api.post = fn(() => pending.promise);
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: /for Build failed/ }),
      'read'
    );
    await waitFor(() =>
      expect(bell).toHaveAttribute(
        'aria-label',
        'Notifications, 1 need attention'
      )
    );
    await expect(bell).toHaveAttribute('data-tone', 'warning');
    await expect(canvas.queryByText('Build failed')).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Mark all read' })
    );
    await waitFor(() =>
      expect(bell).toHaveAttribute(
        'aria-label',
        'Notifications, 0 need attention'
      )
    );
    await canvas.findByText(/Nothing needs your attention/);
    remaining = [];
    pending.resolve({});
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
  },
};

/** @type {StoryObj<typeof Notifications>} */
export const Rollback = {
  play: async ({ canvasElement }) => {
    const { canvas, bell } = await start(canvasElement);
    const pending = Promise.withResolvers();
    api.post = fn(() => pending.promise);
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: /for Review changes/ }),
      'read'
    );
    await waitFor(() =>
      expect(canvas.queryByText('Review changes')).toBeNull()
    );
    await waitFor(() =>
      expect(bell).toHaveAttribute(
        'aria-label',
        'Notifications, 1 need attention'
      )
    );
    pending.reject(new Error('Read failed'));
    await canvas.findByText('Review changes');
    await waitFor(() =>
      expect(bell).toHaveAttribute(
        'aria-label',
        'Notifications, 2 need attention'
      )
    );
    await expect(toasts.value.at(-1)).toMatchObject({
      kind: 'danger',
      text: 'Read failed',
    });
  },
};

/** @type {StoryObj<typeof Notifications>} */
export const AnotherTab = {
  play: async ({ canvasElement }) => {
    const { canvas, bell } = await start(canvasElement);
    remaining = [single];
    const type = 'notification.read';
    stream.dispatchEvent(
      new MessageEvent(type, { data: JSON.stringify({ type }) })
    );
    await waitFor(() =>
      expect(bell).toHaveAttribute(
        'aria-label',
        'Notifications, 1 need attention'
      )
    );
    await expect(canvas.queryByText('Build failed')).toBeNull();
  },
};

/** @type {StoryObj<typeof Notifications>} */
export const BulkActions = {
  play: async ({ canvasElement }) => {
    const { canvas } = await start(canvasElement);
    api.post = fn(async () => ({}));
    const toggle = canvas.getByRole('button', { name: 'Select' });
    await userEvent.click(toggle);
    for (const action of ['readSelected', '1h', 'dismiss']) {
      await userEvent.click(canvas.getByRole('button', { name: 'Select all' }));
      await canvas.findByText('2 selected');
      if (action === '1h') {
        await userEvent.selectOptions(canvas.getByLabelText('Snooze'), action);
      } else {
        await userEvent.click(
          canvas.getByRole('button', {
            name: action === 'dismiss' ? 'Dismiss' : 'Mark read',
          })
        );
      }
      await canvas.findByText('0 selected');
      if (action === 'readSelected') {
        await expect(api.post).toHaveBeenCalledWith('/notifications', {
          action,
          keys: ['one', 'two'],
          read: true,
        });
      } else {
        for (const key of ['one', 'two']) {
          await expect(api.post).toHaveBeenCalledWith('/notifications', {
            action,
            key,
          });
        }
      }
    }
    await userEvent.click(toggle);
    await expect(canvas.queryByRole('group', { name: 'Selection' })).toBeNull();
    await expect(canvas.getAllByRole('combobox')).toHaveLength(2);
  },
};

import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { toasts } from '../../lib/toast.mjs';
import { Bell, Notifications } from '../notifications.mjs';
import { notificationCanvas } from './notification-canvas.mjs';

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
let stream = new EventTarget();
export default {
  title: 'Components/NotificationRead',
  component: Notifications,
  parameters: { layout: 'fullscreen' },
  render: () => html`<${Bell} /><${Notifications} />`,
  /**
   * @param {{canvasElement: HTMLElement}} context - Story canvas
   * @returns {() => Promise<void>} Callback that runs the deferred operation.
   */
  beforeEach: context => {
    const unmount = notificationCanvas(context);
    remaining = [group, single];
    stream = Object.assign(new EventTarget(), { close: fn() });
    const { get, post, stream: original } = api;
    api.get = async url => ({
      count: remaining.length,
      unread: remaining.length,
      critical: Number(remaining.includes(group)),
      // The pressed tab changes before useResource replaces the old page.
      // Only expose actionable rows once the filtered response renders.
      items: url.includes('&actions=1') ? remaining : [],
    });
    api.stream = () => /** @type {EventSource} */ (stream);
    inboxOpen.value = false;
    connectLive();
    return async () => {
      await unmount();
      disconnectLive();
      inboxOpen.value = false;
      toasts.value = [];
      Object.assign(api, { get, post, stream: original });
    };
  },
};

/**
 * @param {HTMLElement} element - Canvas
 * @returns {Promise<{ canvas: ReturnType<typeof within>, attention: (count: number) => Promise<HTMLElement> }>} Promise for the canvas and attention.
 */
const start = async element => {
  const canvas = within(element);
  const bell = await canvas.findByRole('button', {
    name: `Notifications, ${remaining.length} need attention`,
  });
  await userEvent.click(bell);
  const actions = await canvas.findByRole('button', { name: 'Needs action' });
  await userEvent.click(actions);
  await waitFor(() => expect(actions).toHaveAttribute('aria-pressed', 'true'));
  await canvas.findByText('Build failed');
  // Opening the inbox changes the tooltip around the bell. Query the live
  // button on each retry, after the feed and its subscriber both render.
  /**
   * @param {number} count - Expected outstanding actions
   * @returns {Promise<HTMLElement>} Promise for the matching control once it appears in the story.
   */
  const attention = count =>
    canvas.findByRole('button', {
      name: `Notifications, ${count} need attention`,
      hidden: true,
    });
  await attention(remaining.length);
  return { canvas, attention };
};

/** One live event must reach only the currently mounted feed. */
const refresh = async () => {
  api.get = fn(api.get);
  const type = 'notification.read';
  stream.dispatchEvent(
    new MessageEvent(type, { data: JSON.stringify({ type }) })
  );
  await expect(api.get).toHaveBeenCalledTimes(1);
};

/** @param {HTMLElement} element - Canvas
 * @param {typeof group} row - Notification to mark read
 * @returns {Promise<{ canvas: ReturnType<typeof within>, attention: (count: number) => Promise<HTMLElement>, pending: PromiseWithResolvers<unknown> }>} Promise for the canvas, attention and pending.
 */
const markRead = async (element, row) => {
  const { canvas, attention } = await start(element);
  const pending = Promise.withResolvers();
  api.post = fn(() => pending.promise);
  const menu = canvas.getByRole('button', {
    name: `More options for ${row.title}`,
  });
  await waitFor(() =>
    expect(menu.getBoundingClientRect().left).toBeGreaterThanOrEqual(0)
  );
  await userEvent.click(menu);
  await userEvent.click(canvas.getByRole('button', { name: 'Mark read' }));
  await expect(api.post).toHaveBeenCalledWith('/notifications', {
    action: 'read',
    key: row.key,
  });
  // Replay the still-unconfirmed decision over a fresh server snapshot.
  await refresh();
  await waitFor(() => expect(canvas.queryByText(row.title)).toBeNull());
  const bell = await attention(1);
  await expect(bell).toHaveAttribute(
    'aria-label',
    'Notifications, 1 need attention'
  );
  await expect(bell).toHaveAttribute(
    'data-tone',
    row === group ? 'warning' : 'critical'
  );
  return { canvas, attention, pending };
};

/** @type {StoryObj<typeof Notifications>} */
export const GroupAndAll = {
  play: async ({ canvasElement }) => {
    const { canvas, attention, pending } = await markRead(canvasElement, group);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Mark all read' })
    );
    await attention(0);
    await canvas.findByText(/Nothing needs your attention/);
    remaining = [];
    pending.resolve({});
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
  },
};

/** @param {typeof group} row - Notification whose write fails
 * @returns {StoryObj<typeof Notifications>} Optimistic read and rollback */
const rollback = row => ({
  play: async ({ canvasElement }) => {
    const { canvas, attention, pending } = await markRead(canvasElement, row);
    pending.reject(new Error('Read failed'));
    await canvas.findByText(row.title);
    const restored = await attention(2);
    await expect(restored).toHaveAttribute('data-tone', 'critical');
    await expect(toasts.value.at(-1)).toMatchObject({
      kind: 'danger',
      text: 'Read failed',
    });
  },
});

export const Rollback = rollback(single);
export const GroupRollback = rollback(group);

/** @type {StoryObj<typeof Notifications>} */
export const AnotherTab = {
  play: async ({ canvasElement }) => {
    const { canvas, attention } = await start(canvasElement);
    remaining = [single];
    await refresh();
    await attention(1);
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
        const snooze = canvas.getByRole('button', { name: 'Snooze' });
        await userEvent.click(snooze);
        const durations = canvas.getByRole('group', {
          name: 'Snooze duration',
        });
        await expect(
          within(durations).getByRole('button', { name: '1 day' })
        ).toBeVisible();
        await userEvent.keyboard('{Escape}');
        await expect(durations).not.toBeVisible();
        await expect(snooze).toHaveFocus();
        await userEvent.click(snooze);
        await userEvent.click(
          within(durations).getByRole('button', { name: '1 hour' })
        );
        await expect(durations).not.toBeVisible();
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
    await expect(
      canvas.getAllByRole('button', { name: /More options/ })
    ).toHaveLength(2);
  },
};

/** @type {StoryObj<typeof Notifications>} */
export const DismissRollback = {
  play: async ({ canvasElement }) => {
    const extra = Array.from({ length: 24 }, (_, i) => ({
      ...single,
      key: String(i),
      title: `Notice ${i}`,
    }));
    remaining = [...extra.slice(0, 12), group, single, ...extra.slice(12)];
    const { canvas, attention } = await start(canvasElement);
    const pending = Promise.withResolvers();
    api.post = fn(() => pending.promise);
    const row = /** @type {HTMLElement} */ (
      canvas.getByText(group.title).closest('li')
    );
    const list = row.closest('.inbox-scroll');
    row.scrollIntoView({ block: 'center' });
    const top = list?.scrollTop;
    await expect(top).toBeGreaterThan(0);
    const next = row.nextElementSibling;
    await userEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(next).toHaveFocus());
    await expect(canvas.queryByText(group.title)).toBeNull();
    await expect(api.post).toHaveBeenCalledWith('/notifications', {
      action: 'dismiss',
      key: group.key,
    });
    await refresh();
    await attention(25);
    await expect(list?.scrollTop).toBe(top);
    await expect(canvas.queryByText(group.title)).toBeNull();
    pending.reject(new Error('Dismiss failed'));
    await canvas.findByText(group.title);
    await attention(26);
    await expect(next).toHaveFocus();
    await expect(list?.scrollTop).toBe(top);
    await expect(toasts.value.at(-1)).toMatchObject({
      kind: 'danger',
      text: 'Dismiss failed',
    });
  },
};

/** @type {StoryObj<typeof Notifications>} */
export const DismissLast = {
  play: async ({ canvasElement }) => {
    const { canvas, attention } = await start(canvasElement);
    api.post = async () => {
      remaining = remaining.slice(1);
      return {};
    };
    for (const count of [1, 0]) {
      await userEvent.click(
        canvas.getAllByRole('button', { name: 'Dismiss' })[0]
      );
      await attention(count);
    }
    const heading = canvas.getByRole('heading', { name: /Needs attention/ });
    await waitFor(() => expect(heading).toHaveFocus());
    await expect(canvasElement.querySelector('.inbox-scroll')?.scrollTop).toBe(
      0
    );
  },
};

/**
 * Dismiss acts at once. Enter held on it dismisses that notice only: the next
 * row takes focus, not a button in it.
 *
 * @type {StoryObj<typeof Notifications>}
 */
export const DismissWithAHeldKey = {
  play: async ({ canvasElement }) => {
    const more = Array.from({ length: 3 }, (_, i) => ({
      ...single,
      key: `more${i}`,
      title: `Notice ${i}`,
    }));
    remaining = [group, single, ...more];
    const { canvas } = await start(canvasElement);
    api.post = fn(async () => ({}));
    const row = /** @type {HTMLElement} */ (
      canvas.getByText(group.title).closest('li')
    );
    const next = canvas.getByText(single.title).closest('li');
    within(row).getByRole('button', { name: 'Dismiss' }).focus();
    await userEvent.setup({ delay: 30 }).keyboard('{Enter>12/}');
    await expect(api.post).toHaveBeenCalledTimes(1);
    await expect(next).toHaveFocus();
    await expect(canvas.getByText('Notice 2')).toBeVisible();
  },
};

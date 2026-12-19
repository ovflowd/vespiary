import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { Delivery, NotificationToolbar } from '../notification-controls.mjs';
import { Bell, Inbox, Notifications } from '../notifications.mjs';

const items = Array.from({ length: 50 }, (_, i) => ({
  key: String(i),
  title: ['Update available', 'Job failed', 'Work finished'][i % 3],
  detail: 'Build service · production',
  at: Date.now() - i * 60000,
  kind: i % 3 ? 'job' : 'update',
  severity: ['warning', 'critical', 'info'][i % 3],
  path: '/',
  read: i % 3 === 2,
}));
const mixed = [
  ...items.slice(0, 2),
  { ...items[2], severity: 'success' },
  { ...items[3], title: 'orchestrator.stale', kind: 'alert', occurrences: 7 },
  {
    ...items[4],
    title: 'Review deployment',
    kind: 'approval',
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
  subcomponents: { Bell, Notifications, Delivery, NotificationToolbar },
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
    await expect(args.change).toHaveBeenCalledWith('mute', 'job');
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

/** @param {typeof items} initial - Initial inbox */
const liveFeed = initial => {
  let rows = initial;
  const { get, post, stream } = api;
  api.post = fn(async () => ({}));
  const events = new EventTarget();
  Object.assign(events, { close: fn() });
  api.stream = () => /** @type {EventSource} */ (events);
  api.get = async url => {
    const params = new URL(url, 'https://example.org').searchParams;
    if (params.get('limit') === '1') {
      return { items: [], unread: rows.length };
    }
    const start = Number(params.get('cursor'));
    const end = start + Number(params.get('limit'));
    return {
      items: rows.slice(start, end),
      unread: rows.length,
      next: end < rows.length ? end : null,
    };
  };
  connectLive();
  inboxOpen.value = false;
  return {
    /** @param {typeof items} next - Authoritative feed after the event */
    refresh(next) {
      rows = next;
      const type = 'request.posted';
      events.dispatchEvent(
        new MessageEvent(type, { data: JSON.stringify({ type }) })
      );
    },
    cleanup() {
      disconnectLive();
      inboxOpen.value = false;
      Object.assign(api, { get, post, stream });
    },
  };
};

const parked = items.slice(0, 31).map((row, i) => ({
  ...row,
  kind: 'job',
  severity: 'warning',
  title: `Private job ${i + 1}`,
  detail: 'parked',
}));
/** @type {ReturnType<typeof liveFeed>} */
let feed;

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const RevokedProject = {
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    feed = liveFeed(parked);
    return feed.cleanup;
  },
  render: () => html`<${Bell} /><${Notifications} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    const last = await canvas.findByText('Private job 30');
    last.scrollIntoView();
    await canvas.findByText('Private job 31');
    feed.refresh([]);
    await waitFor(
      () => expect(canvas.queryByText('Private job 1')).toBeNull(),
      { timeout: 3000 }
    );
    await expect(canvas.queryByText('Private job 31')).toBeNull();
    await expect(canvas.getByText(/all caught up/)).toBeVisible();
  },
};

const request = {
  ...items[0],
  key: 'one',
  kind: 'request',
  title: 'Choose a branch',
  path: '/requests/one',
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const LiveReply = {
  ...RevokedProject,
  beforeEach: () => {
    feed = liveFeed([request]);
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    await waitFor(() =>
      expect(
        canvasElement.querySelector('.chat-header button, dialog button')
      ).toHaveFocus()
    );
    const reply = await canvas.findByRole('button', { name: 'Reply' });
    await userEvent.click(reply);
    const editor = await canvas.findByRole('textbox', { name: 'Reply' });
    await userEvent.type(editor, 'Use main');
    await expect(editor).toHaveValue('Use main');
    await expect(editor).toHaveFocus();
    feed.refresh([
      { ...request, key: 'two', title: 'New request', path: '/requests/two' },
      request,
    ]);
    await canvas.findByText('New request', {}, { timeout: 3000 });
    await expect(canvas.getByRole('textbox', { name: 'Reply' })).toHaveValue(
      'Use main'
    );
    await expect(editor).toHaveFocus();
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const LiveReplyOnPageTwo = {
  ...RevokedProject,
  beforeEach: () => {
    feed = liveFeed([...parked.slice(0, 30), request]);
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    const job = await canvas.findByText('Private job 29');
    job.scrollIntoView();
    const reply = await canvas.findByRole('button', { name: 'Reply' });
    await userEvent.click(reply);
    const editor = await canvas.findByRole('textbox', { name: 'Reply' });
    await userEvent.type(editor, 'Use main');
    await expect(editor).toHaveValue('Use main');
    const close = { name: 'Close the request' };
    await userEvent.click(canvas.getByRole('checkbox', close));

    feed.refresh([
      { ...parked[0], title: 'Updated job' },
      ...parked.slice(1, 30),
      request,
    ]);
    await canvas.findByText('Updated job', {}, { timeout: 3000 });
    const last = await canvas.findByText('Private job 30');
    last.scrollIntoView();
    const reopened = await canvas.findByRole('button', { name: 'Reply' });
    await userEvent.click(reopened);
    await expect(canvas.getByRole('textbox', { name: 'Reply' })).toHaveValue(
      'Use main'
    );
    await expect(canvas.getByRole('checkbox', close)).toBeChecked();
    await userEvent.click(canvas.getByRole('button', { name: 'Send reply' }));
    await expect(api.post).toHaveBeenCalledWith('/requests/one/reply', {
      text: 'Use main',
      close: true,
    });
    await userEvent.click(reopened);
    await expect(canvas.getByRole('textbox', { name: 'Reply' })).toHaveValue(
      ''
    );
    await expect(canvas.getByRole('checkbox', close)).not.toBeChecked();
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const LiveReplyMovedToPageTwo = {
  ...LiveReplyOnPageTwo,
  beforeEach: () => {
    feed = liveFeed([...parked.slice(1, 30), request]);
    return feed.cleanup;
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const RevokedDuringLoad = {
  ...RevokedProject,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const get = api.get;
    const pending = Promise.withResolvers();
    const started = /** @type {PromiseWithResolvers<AbortSignal|undefined>} */ (
      Promise.withResolvers()
    );
    api.get = (url, options) => {
      if (url.includes('cursor=30')) {
        started.resolve(options?.signal);
        return pending.promise;
      }
      return get(url, options);
    };
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    const last = await canvas.findByText('Private job 30');
    last.scrollIntoView();
    const signal = await started.promise;
    feed.refresh([]);
    await canvas.findByText(/all caught up/, {}, { timeout: 3000 });
    pending.resolve({ items: parked.slice(30), next: null });
    await expect(signal?.aborted).toBe(true);
    await expect(canvas.queryByText('Private job 31')).toBeNull();
  },
};

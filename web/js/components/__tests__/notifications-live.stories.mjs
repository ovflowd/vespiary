import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { Bell, Inbox, Notifications } from '../notifications.mjs';

const items = Array.from({ length: 50 }, (_, i) => ({
  key: String(i),
  title: ['Update available', 'Job failed', 'Work finished'][i % 3],
  detail: 'Build service · production',
  at: Date.now() - i * 60000,
  kind: i % 3 ? 'job' : 'update',
  actionable: true,
  severity: ['warning', 'critical', 'info'][i % 3],
  path: '/',
  read: i % 3 === 2,
}));

export default {
  title: 'Components/LiveNotifications',
  component: Inbox,
  subcomponents: { Bell, Notifications },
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
    await expect(
      canvas.getByText(/Nothing needs your attention/)
    ).toBeVisible();
  },
};

const request = {
  ...items[0],
  key: 'one',
  kind: 'request',
  title: 'Choose a branch',
  path: '/requests/one',
};
const approval = {
  ...request,
  key: 'approval',
  kind: 'approval',
  title: 'Review deployment',
  path: '/approvals?ref=ABCD',
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof Inbox>} */
export const NavigationOnly = {
  ...RevokedProject,
  beforeEach: () => {
    feed = liveFeed([request, approval]);
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    const requestLink = await canvas.findByRole('link', {
      name: 'View request',
    });
    await expect(requestLink).toHaveAttribute('href', '#/requests/one');
    await expect(
      canvas.getByRole('link', { name: 'Review approval' })
    ).toBeVisible();
    await expect(canvasElement.querySelector('textarea')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: /reply|approve|deny/i })
    ).toBeNull();
    feed.refresh([]);
    await canvas.findByText(
      'Nothing needs your attention.',
      {},
      { timeout: 3000 }
    );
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
    await canvas.findByText(
      /Nothing needs your attention/,
      {},
      { timeout: 3000 }
    );
    pending.resolve({ items: parked.slice(30), next: null });
    await expect(signal?.aborted).toBe(true);
    await expect(canvas.queryByText('Private job 31')).toBeNull();
  },
};

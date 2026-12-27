import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { Shell } from '../layout.mjs';
import { Bell, Inbox, Notifications } from '../notifications.mjs';
import { SideSheet } from '../side-sheet.mjs';
import { notificationCanvas } from './notification-canvas.mjs';
import { expectSheetAlignment } from './sheet-surface.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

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
  beforeEach: notificationCanvas,
  title: 'Components/LiveNotifications',
  component: Inbox,
  subcomponents: { Bell, Notifications, SideSheet },
};

/**
 * @param {typeof items} initial - Initial inbox
 * @returns {{ refresh(next: typeof items): void; cleanup(): void }} Controls to update the mock inbox and restore the original transport.
 */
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
  state: 'parked',
}));
/** @type {ReturnType<typeof liveFeed>} */
let feed;

/** @type {StoryObj<typeof Inbox>} */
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
      { timeout: 10000 }
    );
    await expect(canvas.queryByText('Private job 31')).toBeNull();
    const empty = await canvas.findByText(/Nothing needs your attention/);
    await expect(empty).toBeVisible();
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

/** @type {StoryObj<typeof Inbox>} */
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
      { timeout: 10000 }
    );
  },
};

/** @type {StoryObj<typeof Inbox>} */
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
      { timeout: 10000 }
    );
    pending.resolve({ items: parked.slice(30), next: null });
    await expect(signal?.aborted).toBe(true);
    await expect(canvas.queryByText('Private job 31')).toBeNull();
  },
};

const alerts = items.slice(0, 32).map((row, i) => ({
  ...row,
  kind: 'security',
  severity: 'critical',
  read: false,
  path: '/updates',
  title: `UBUNTU-CVE-2026-1234567-${i}`,
  detail: 'build-3 · Ubuntu 24.04',
}));

/** @type {StoryObj<typeof Inbox>} */
export const GroupedAlerts = {
  parameters: { layout: 'fullscreen' },
  render: () => html`<${Shell}><h1>Queue</h1><//>`,
  beforeEach: () => {
    const group = {
      ...alerts[0],
      key: 'group',
      summary: '32 security alerts on build-3',
      occurrences: 32,
      history: alerts.slice(1),
    };
    feed = liveFeed([
      {
        ...alerts[0],
        key: 'single',
        title: `UBUNTU-CVE-2026-1234567-${'A'.repeat(160)}`,
      },
      group,
      ...parked,
    ]);
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getAllByRole('button', { name: /Notifications,/ })[0]
    );
    const link = await canvas.findByRole('link', {
      name: 'View security alert',
    });
    const sheet = /** @type {HTMLElement} */ (
      link.closest('.chat-dock, .chat-sheet')
    );
    const sidebar = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.sidebar')
    );
    const modal = sheet.matches('dialog');
    await waitFor(() =>
      expect(sheet.getBoundingClientRect().left).toBe(
        modal ? 0 : sidebar.getBoundingClientRect().right
      )
    );
    if (modal) {
      await expect(sheet.getBoundingClientRect().right).toBe(
        document.documentElement.clientWidth
      );
    }
    await expect(sheet.getBoundingClientRect().top).toBe(0);
    await expect(getComputedStyle(sheet).backgroundColor).not.toBe(
      getComputedStyle(sidebar).backgroundColor
    );
    await expect(sheet.clientHeight).toBe(window.innerHeight);
    await expect(sheet.offsetWidth).toBe(Math.min(448, window.innerWidth));
    const row = /** @type {HTMLElement} */ (link.closest('.inbox-row'));
    const title = /** @type {HTMLElement} */ (row.querySelector('strong'));
    const time = /** @type {HTMLElement} */ (row.querySelector('time'));
    const menu = within(row).getByRole('button', { name: /More options/ });
    await expect(getComputedStyle(title).overflowWrap).toBe('anywhere');
    await expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
    await expect(time.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      title.getBoundingClientRect().bottom
    );
    await expect(menu.closest('td')).toBe(link.closest('td'));
    await expect(menu.getBoundingClientRect().right).toBeLessThanOrEqual(
      row.getBoundingClientRect().right
    );
    await expect(row.scrollWidth).toBe(row.clientWidth);
    await userEvent.click(canvas.getByRole('button', { name: 'View alerts' }));
    const list = canvas.getByRole('list', { name: 'Alerts' });
    await expect(list.children).toHaveLength(32);
    await userEvent.click(
      canvas.getByRole('button', { name: /More options for 32 security/ })
    );
    const read = canvas.getByRole('button', { name: 'Mark group read' });
    await userEvent.click(read);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/notifications', {
        action: 'read',
        key: 'group',
      })
    );
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const CompactAlerts = {
  ...GroupedAlerts,
  globals: { viewport: { value: 'compact' } },
};

/** @type {StoryObj<typeof Inbox>} */
export const SheetWithCards = {
  ...GroupedAlerts,
  beforeEach: () => {
    feed = liveFeed([
      request,
      { ...alerts[0], title: 'Security update required' },
      {
        ...items[2],
        title: 'Deployment finished',
        actionable: false,
      },
    ]);
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getAllByRole('button', { name: /Notifications,/ })[0]
    );
    const news = await canvas.findByRole('link', {
      name: 'Deployment finished',
    });
    const row = news.closest('.inbox-row');
    const list = canvas.getByRole('region', { name: 'Needs attention' });
    const card = list.querySelector('.inbox-row');
    if (!row || !card) {
      throw new Error('Expected a line of news and a card');
    }
    // Both tables keep quiet news distinct from actionable notices.
    const line = getComputedStyle(row);
    await expect(line.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    await expect(line.boxShadow).toBe('none');
    await expect(row.querySelector('.button, .primary')).toBeNull();
    await expect(card.querySelector('.button')).toBeVisible();
    // One main button for each card would be many on a page.
    await expect(card.querySelector('.primary')).toBeNull();
    await expect(card.closest('table')).toHaveAccessibleName('Needs attention');
  },
};

const failureReason =
  'The required build check timed out before the runner could upload its results.';
const repeatedFailure = {
  ...parked[0],
  severity: 'critical',
  detail: failureReason,
  state: 'failed',
  occurrences: 2,
  summary: '2 jobs in the last hour',
  history: [{ ...parked[0], key: 'earlier', at: parked[0].at - 60000 }],
};

/**
 * Check the toolbar alignment and reserved end gutter in a real sheet.
 * @param {boolean} overflow - Whether the feed fills the panel
 * @returns {StoryObj<typeof Inbox>} Layout story
 */
const alignment = overflow => ({
  ...RevokedProject,
  beforeEach: () => {
    feed = liveFeed([repeatedFailure, ...parked.slice(1, overflow ? 20 : 1)]);
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    const job = await canvas.findByText('Private job 1');
    const card = job.closest('.inbox-row');
    const scroll = card?.closest('.inbox-scroll');
    const sheet = scroll?.closest('.chat-sheet, .chat-dock');
    const title = canvas.getByRole('heading', { name: 'Notifications' });
    const heading = canvas.getByRole('heading', { name: /Needs attention/ });
    const toolbar = sheet?.querySelector('.inbox > .inbox-buttons');
    if (!(card instanceof HTMLElement) || !scroll || !sheet || !toolbar) {
      throw new Error(
        'Expected a notification card and toolbar inside the sheet'
      );
    }
    const reason = within(card).getByText(failureReason);
    await expect(getComputedStyle(reason).textOverflow).toBe('ellipsis');
    await expect(getComputedStyle(reason).whiteSpace).toBe('nowrap');
    await expect(within(card).getByText('×2')).toBeVisible();
    await expectSheetAlignment(
      scroll,
      /** @type {HTMLElement} */ (card.closest('.inbox-list')),
      toolbar,
      overflow
    );
    const { left, right } = toolbar.getBoundingClientRect();
    await expect(heading.getBoundingClientRect().left).toBeCloseTo(left, 0);
    await expect(title.getBoundingClientRect().left).toBeCloseTo(left, 0);
    const filter = canvas.getByRole('button', { name: 'Filter' });
    await expect(filter.getBoundingClientRect().right).toBeCloseTo(right, 0);
    const settings = canvas.getByRole('link', { name: 'Delivery settings' });
    const close = canvas.getByRole('button', { name: /^Close/ });
    await expect(close.getBoundingClientRect().top).toBeCloseTo(
      settings.getBoundingClientRect().top,
      0
    );
  },
});

/** @type {StoryObj<typeof Inbox>} */
export const RunAgain = {
  ...RevokedProject,
  beforeEach: () => {
    const failed = { ...repeatedFailure, path: '/jobs/j_failed' };
    const stuck = {
      ...failed,
      key: 'stuck',
      title: 'Private job 2',
      state: 'parked',
      severity: 'warning',
      path: '/jobs/j_parked',
    };
    feed = liveFeed([failed, stuck]);
    const get = api.get;
    api.get = async (url, options) =>
      url === '/jobs/j_parked'
        ? { id: 'j_parked', title: stuck.title, state: 'parked' }
        : get(url, options);
    api.post = fn(async () => ({
      mode: 'retried',
      job: { state: 'queued' },
    }));
    return feed.cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Notifications,/ })
    );
    await canvas.findByText('Private job 2');
    // A menu closes while its button is still sliding into view.
    await waitFor(() => expect(document.getAnimations()).toHaveLength(0));
    for (const [title, id] of [
      ['Private job 1', 'j_failed'],
      ['Private job 2', 'j_parked'],
    ]) {
      const more = await canvas.findByRole('button', {
        name: `More options for ${title}`,
      });
      await userEvent.click(more);
      const again = await canvas.findByRole('button', {
        name: `Run again: ${title}`,
      });
      await expect(again).toBeEnabled();
      await expect(again).not.toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(again);
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith(`/jobs/${id}/run-again`, {})
      );
    }
  },
};

export const AlignedWithoutOverflow = alignment(false);
export const AlignedWithOverflow = alignment(true);

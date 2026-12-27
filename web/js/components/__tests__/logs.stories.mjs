import { expect, userEvent, within, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { LogsPage } from '../../pages/logs.mjs';
import { expectLiveAlignment, openStream } from './live-alignment.mjs';

/** @import { LogEntry } from '../../pages/logs/rows.mjs' */
/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const MINUTE = 60_000;
const first = 'j_0000000000000000000001';
const second = 'j_0000000000000000000002';
const account = 'ga_0000000000000000000003';
const third = 'j_0000000000000000000004';
const LONG_TITLE = `Refactor, by person “Olivia Owner” · ${'and a very long title '.repeat(11)}here`;
/** @type {LogEntry[]} */
const entries = [
  {
    id: 'e6',
    source: 'event',
    type: 'orchestrator.nudged',
    category: 'orchestrator',
    level: 'info',
    subject: { kind: 'orchestrator', id: 'n_0000000000000000000001' },
    nodeId: 'n_0000000000000000000001',
    at: Date.now(),
    data: { jobIds: [first, second], reason: 'work' },
  },
  {
    id: 'a5',
    source: 'audit',
    type: 'git.grant',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: account },
    nodeId: null,
    at: Date.now() - MINUTE,
    actor: { name: `job:${first}`, via: 'executor' },
    data: { purpose: 'push', projectId: 'p_0000000000000000000001' },
  },
  {
    id: 'e4',
    source: 'event',
    type: 'job.leased',
    category: 'jobs',
    level: 'info',
    subject: { kind: 'job', id: first },
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 2 * MINUTE,
    data: { nodeId: 'n_0000000000000000000001', attempt: 1, maxAttempts: 3 },
  },
  {
    id: 'a3',
    source: 'audit',
    type: 'job.enqueue',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: first },
    nodeId: null,
    at: Date.now() - 3 * MINUTE,
    actor: { name: 'token:release', via: 'token' },
    data: {},
  },
  {
    id: 'e2',
    source: 'event',
    type: 'plugin.check',
    category: 'system',
    level: 'info',
    subject: null,
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 4 * MINUTE,
    data: { result: 'passed', checks: 4 },
  },
  {
    id: 'e1',
    source: 'event',
    type: 'job.requeued',
    category: 'jobs',
    level: 'info',
    subject: { kind: 'job', id: first },
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 5 * MINUTE,
    data: { by: `token:job ${second}`, reason: 'resume' },
  },
  {
    id: 'a0',
    source: 'audit',
    type: 'review.transition',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: second },
    nodeId: null,
    at: Date.now() - 6 * MINUTE,
    actor: { name: 'review-autopilot', via: 'daemon' },
    data: {},
  },
  {
    id: 'e0',
    source: 'event',
    type: 'board.updated',
    category: 'orchestrator',
    level: 'info',
    subject: null,
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 7 * MINUTE,
    data: { by: 'token=[redacted]', length: 20 },
  },
  {
    id: 'a-1',
    source: 'audit',
    type: 'job.enqueue',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: third },
    nodeId: null,
    at: Date.now() - 8 * MINUTE,
    actor: { name: `token:job ${second}`, via: 'mcp' },
    data: {},
  },
];

const responses = new Map([
  ['logs', { entries, next: null }],
  [
    'projects',
    { projects: [{ id: 'p_0000000000000000000001', name: 'Dashboard' }] },
  ],
  ['nodes', { nodes: [{ id: 'n_0000000000000000000001', name: 'office' }] }],
  [
    'jobs',
    {
      jobs: [
        { id: first, title: 'Repair login' },
        { id: second, title: 'Update docs' },
        { id: third, title: LONG_TITLE },
      ],
    },
  ],
  ['git/accounts', { accounts: [{ id: account, label: 'Release bot' }] }],
]);

/** @type {Meta<typeof LogsPage>} */
export default {
  title: 'Pages/Logs',
  component: LogsPage,
  beforeEach: () => {
    const restore = openStream();
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      const result = responses.get(url.pathname.replace('/api/v1/', ''));
      return result ? Response.json(result) : real(input);
    };
    return () => {
      restore();
      globalThis.fetch = real;
    };
  },
};

/** @type {StoryObj<typeof LogsPage>} */
export const Mixed = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expectLiveAlignment(
      canvasElement,
      canvas.getByRole('heading', { name: 'Logs' })
    );
    if (
      globalThis.matchMedia('(max-width: 900px), (pointer: coarse)').matches
    ) {
      const details = await canvas.findByRole('button', {
        name: 'Details of Orchestrator nudged',
      });
      const { width, height } = details.getBoundingClientRect();
      await expect(width).toBeGreaterThanOrEqual(44);
      await expect(height).toBeGreaterThanOrEqual(44);
    }
    // The severity it starts with leaves out only debug entries: no filter.
    await expect(
      canvasElement.querySelector('.filters-toggle')
    ).toHaveTextContent(/^Filters$/);
    const [docs] = await canvas.findAllByRole('link', {
      name: 'Update docs',
    });
    await expect(docs).toHaveAttribute('href', `#/jobs/${second}`);
    await expect(docs.parentElement).toHaveTextContent(
      'Repair login, Update docs'
    );
    await waitFor(() =>
      expect(canvasElement).toHaveTextContent(
        'Repair login received Git credentials from Release bot for a push (Dashboard)'
      )
    );
    await expect(canvasElement).toHaveTextContent(
      'Repair login leased on office (attempt 1/3)'
    );
    // Who did it stands on a line of its own, below what it was done to.
    const by = canvas.getByText('By token “release”', { selector: '.log-by' });
    await expect(by.previousElementSibling).toHaveTextContent(/^Repair login$/);
    await expect(canvas.getByText('Plugin check')).not.toHaveAttribute('href');
    for (const text of [
      'Repair login · Resumed by job “Update docs”',
      'By review autopilot',
      'By a token',
    ]) {
      await expect(canvasElement).toHaveTextContent(text);
    }
    // A long title with an author of its own is cut. The real one stays.
    const cut = /** @type {HTMLElement} */ (
      canvas.getByRole('link', { name: LONG_TITLE }).parentElement
    );
    await expect(cut.scrollHeight).toBeGreaterThan(cut.clientHeight);
    const real = /** @type {HTMLElement} */ (cut.nextElementSibling);
    await expect(real).toHaveTextContent(/^By job “Update docs”$/);
    await expect(real).toBeVisible();
    await expect(real.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      cut.getBoundingClientRect().bottom
    );
    await expect(canvasElement.innerText).not.toMatch(
      /redacted|unavailable|Untitled/
    );
    const list = /** @type {HTMLElement} */ (docs.closest('.table-wrap'));
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    // The description links to the job already.
    await expect(canvas.queryByRole('link', { name: 'Job leased' })).toBeNull();
    await expect(canvasElement).not.toHaveTextContent(/job\.leased|n_0000/);
  },
};

/** @type {EventTarget} */
let events;

/**
 * Replaces the event stream of the app with one the story drives.
 *
 * @returns {() => void} Puts the stream of the app back
 */
const driveStream = () => {
  const { stream } = api;
  events = Object.assign(new EventTarget(), { close() {} });
  api.stream = () => /** @type {EventSource} */ (events);
  connectLive();
  return () => {
    disconnectLive();
    api.stream = stream;
  };
};

/**
 * Only what the log stores is a line of it: an event without an id is gone
 * after a reload.
 *
 * @type {StoryObj<typeof LogsPage>}
 */
export const StoredEventsOnly = {
  beforeEach: driveStream,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findAllByRole('link', { name: 'Update docs' });
    const rows = canvas.getAllByRole('row').length;
    for (const [type, fields] of Object.entries({
      'data.changed': { data: { area: 'account' } },
      'webchat.message': { data: { personId: 'pe_1' } },
      alert: { id: 7, data: { text: 'Disk almost full' } },
    })) {
      const event = { type, at: Date.now(), nodeId: 'n_1', ...fields };
      events.dispatchEvent(
        new MessageEvent(type, { data: JSON.stringify(event) })
      );
    }
    await canvas.findByText(/Disk almost full/);
    await expect(canvas.getAllByRole('row')).toHaveLength(rows + 1);
  },
};

/**
 * Lets the feed miss two alerts and open again, as also when it opens late
 * behind a proxy that never answers the socket. The next alert gets through.
 *
 * @param {number} at - When the first happened
 * @returns {() => void} Restores what the daemon answers
 */
const missTwo = at => {
  /** @type {typeof entries} */
  const missed = ['Disk almost full', 'Disk full'].map((text, index) => ({
    id: `e${7 + index}`,
    source: 'event',
    type: 'alert',
    category: 'alerts',
    level: 'warning',
    subject: null,
    nodeId: 'n_0000000000000000000001',
    at: at + index,
    data: { text },
  }));
  responses.set('logs', {
    entries: [...entries, ...missed].toSorted((a, b) => b.at - a.at),
    next: null,
  });
  // A page waits a random time before it asks. Storybook's own spies need it.
  const { random } = Math;
  Math.random = () => 0;
  events.dispatchEvent(new Event('open'));
  events.dispatchEvent(new Event('open'));
  Math.random = random;
  const next = { id: 9, type: 'alert', at: Date.now() + 1000 };
  const event = { ...next, nodeId: 'n_1', data: { text: 'Disk replaced' } };
  events.dispatchEvent(
    new MessageEvent('alert', { data: JSON.stringify(event) })
  );

  return () => responses.set('logs', { entries, next: null });
};

/**
 * What happened while the feed was away joins the list, which stays as it is.
 *
 * @type {StoryObj<typeof LogsPage>}
 */
export const MissedEvents = {
  beforeEach: driveStream,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findAllByRole('link', { name: 'Update docs' });
    const [, newest] = canvas.getAllByRole('row');
    const restore = missTwo(Date.now());
    try {
      await canvas.findByText(/Disk full/);
      const rows = canvas.getAllByRole('row');
      await expect(rows).toHaveLength(entries.length + 4);
      await expect(rows[1]).toHaveTextContent('Disk replaced');
      await expect(rows[2]).toHaveTextContent('Disk full');
      await expect(rows[3]).toHaveTextContent('Disk almost full');
      await expect(rows[4]).toBe(newest);
    } finally {
      restore();
    }
  },
};

/**
 * Further down the page they wait, and then go where the log has them.
 *
 * @type {StoryObj<typeof LogsPage>}
 */
export const MissedWhileReading = {
  beforeEach: driveStream,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findAllByRole('link', { name: 'Update docs' });
    const [, newest] = canvas.getAllByRole('row');
    canvasElement.style.minHeight = '300vh';
    window.scrollTo({ top: 500 });
    // Older than the newest entry.
    const restore = missTwo(Date.now() - MINUTE / 2);
    try {
      const button = await canvas.findByRole('button', {
        name: '3 new entries',
      });
      await userEvent.click(button);
      const rows = canvas.getAllByRole('row');
      await expect(rows).toHaveLength(entries.length + 4);
      await expect(rows[1]).toHaveTextContent('Disk replaced');
      await expect(rows[2]).toBe(newest);
      await expect(rows[3]).toHaveTextContent('Disk full');
      await expect(rows[4]).toHaveTextContent('Disk almost full');
    } finally {
      restore();
      canvasElement.style.minHeight = '';
      window.scrollTo({ top: 0 });
    }
  },
};

/**
 * What was missed is read with the filters of the page, and no longer wanted
 * once they change.
 *
 * @type {StoryObj<typeof LogsPage>}
 */
export const MissedBeforeAFilter = {
  beforeEach: driveStream,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findAllByRole('link', { name: 'Update docs' });
    const original = window.location.href;
    const originalRoute = route.value;
    const { fetch } = globalThis;
    const answer = Promise.withResolvers();
    /** @type {Set<string | null>} */
    const levels = new Set();
    globalThis.fetch = async (input, init) => {
      const response = await fetch(input, init);
      const { pathname, searchParams } = new URL(String(input), original);
      const level = searchParams.get('minLevel');
      if (pathname.endsWith('/logs')) {
        levels.add(level);
        if (level !== 'warning') {
          await answer.promise;
          init?.signal?.throwIfAborted();
        }
      }

      return response;
    };
    const restore = missTwo(Date.now());
    try {
      await waitFor(() => expect([...levels]).toEqual(['info']));
      restore();
      navigate('/logs?level=warning', { replace: true });
      await waitFor(() => expect([...levels]).toEqual(['info', 'warning']));
      await canvas.findAllByRole('link', { name: 'Update docs' });
      answer.resolve(undefined);
      await new Promise(resolve => setTimeout(resolve, 100));
      await expect(canvas.queryByText(/Disk/)).toBeNull();
    } finally {
      restore();
      globalThis.fetch = fetch;
      window.history.replaceState(null, '', original);
      route.value = originalRoute;
    }
  },
};

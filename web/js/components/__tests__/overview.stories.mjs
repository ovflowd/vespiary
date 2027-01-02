import { Fragment } from 'preact';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { OverviewPage } from '../../pages/overview.mjs';
import { resolve } from '../../routes.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { expectCardPadding } from './card-padding.mjs';
import { expectHeaderAlignment } from './header-alignment.mjs';
import { expectLiveAlignment, openStream } from './live-alignment.mjs';
import styles from './overview.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const now = Date.now();
const node = {
  id: 'primary',
  name: 'build-1',
  leader: true,
  draining: false,
  mode: 'member',
  role: 'primary',
  version: '0.3.0',
  health: 'ok',
  lastSeenAt: now,
  capacity: 6,
};
const nodes = [
  node,
  { ...node, id: 'worker', name: 'build-2', leader: false, role: 'worker' },
];
const jobs = [
  'Update invoice templates',
  'Add keyboard shortcuts for the queue',
  'Review the deployment checklist',
  'Refresh the staging environment',
].map((title, i) => ({
  id: String(i),
  title,
  provider: 'codex',
  leaseNode: node.id,
  startedAt: now - (i + 1) * 60_000,
}));
const events = Array.from({ length: 25 }, (_, i) => ({
  id: 25 - i,
  type: i % 2 ? 'job.started' : 'job.succeeded',
  at: now - (i + 1) * 60_000,
  subject: { kind: 'job', id: String(i) },
  data: { title: `Change ${25 - i} · ${jobs[i % jobs.length]?.title}` },
}));
const usageWindows = ['session', 'weekly', 'weekly_opus'].map((kind, i) => ({
  kind,
  windowMinutes: i ? 10080 : 300,
  observedAt: now,
  resetsAt: now + (i + 1) * 3600_000,
  usedPercent: 35 + 20 * i,
}));

/**
 * @param {Record<string, any>} parameters - The story's review state
 * @param {number} count - How many review loops to show
 * @returns {{ paused: boolean; items: any[]; followUpCount: number; stuck: any; converging: number; roundsToApproval: number[]; approvalRate: number }} A synthetic review queue snapshot with aggregate review statistics.
 */
function reviewMetrics(parameters, count) {
  const { idle, paused, dismiss, long, decisions = 1 } = parameters;
  let statuses = ['needs owner', 'fixing', 'pending'];
  if (paused) {
    statuses = ['pending', 'reviewing'];
  } else if (dismiss) {
    statuses = ['fix failed', 'reviewing'];
  }
  return {
    paused: Boolean(paused),
    items: Array.from({ length: idle ? 0 : count }, (_, i) => ({
      id: `work${i}`,
      title: i
        ? `Deploy change ${i}`
        : 'Fix: Fix: Fix: Fix round 3: Fix round 2: Review publishing',
      ...(long && {
        title: `${i === 0 ? 'Fix round 3: ' : ''}Keep the queue readable while change ${i} waits`,
        unpublished: true,
        findings: 12,
      }),
      round: i + 1,
      needsAction: !paused && (i === 0 || (dismiss && i % 2 === 0)),
      status: statuses[paused || dismiss ? i % 2 : Math.min(i, 2)],
      dismissible: paused
        ? i % 2 === 0
        : i === 0 || Boolean(dismiss && i % 2 === 0),
      trend: ['flat', 'converging', 'diverging'][i % 3],
    })),
    followUpCount: idle ? 0 : 5,
    stuck: idle ? 0 : decisions,
    converging: idle ? 0 : 3,
    roundsToApproval: [2, 4],
    approvalRate: 0.75,
  };
}

/** @type {Meta<typeof OverviewPage>} */
export default {
  title: 'Pages/Overview',
  component: OverviewPage,
  parameters: {
    layout: 'fullscreen',
    rights: { admin: false, actions: [], projects: null },
  },
  decorators: [
    (story, { parameters }) =>
      html`<main class=${`main ${styles[parameters.panelWidth] ?? ''}`}>
        ${story()}<${ConfirmHost} />
      </main>`,
  ],
  beforeEach: ({ parameters }) => {
    const count = parameters.count ?? 8;
    let metrics = reviewMetrics(parameters, count);
    if (parameters.dismissLast) {
      metrics.items = metrics.items.filter(item => item.dismissible);
    }
    const post = parameters.dismissLast
      ? spyOn(api, 'post').mockImplementation(async (path, body) => {
          if (path !== '/review/loops/dismiss') {
            throw new Error(`Unexpected POST ${path}`);
          }
          const dismissed = metrics.items.map(item => item.id);
          await expect(body).toEqual({ ids: dismissed });
          metrics = { ...metrics, stuck: 0, items: [] };
          return { dismissed, skipped: [] };
        })
      : undefined;
    const previous = status.value;
    const restore = openStream();
    const running = parameters.idle ? [] : jobs;
    status.value = {
      now,
      node,
      nodes: { total: nodes.length, draining: 0, list: nodes },
      orchestrator: {
        state: 'idle',
        at: now,
        provider: 'codex',
        nodeId: node.id,
        usageWindows: parameters.idle ? [] : usageWindows,
      },
      jobs: { running: running.length, queued: 3 },
      requests: { open: 2, waiting: 5 },
      approvals: { pending: 1 },
      usage: { today: { inputTokens: 175000, costUsd: 1.75 } },
      redMain: parameters.red,
    };
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.startsWith('/jobs/work')) {
        return {
          id: path.slice(6),
          title: 'Review publishing',
          state: 'succeeded',
        };
      }
      if (path === '/review/metrics') {
        return metrics;
      }
      if (path === '/capacity') {
        if (parameters.idle) {
          return { pool: null };
        }
        const gib = 2 ** 30;
        return {
          pool: {
            max: 12 * gib,
            used: 4 * gib,
            reserved: gib,
            reserve: gib,
            hostFree: 8 * gib,
            enforcedMax: 12 * gib,
            slots: { memory: 4, cpu: 3, limit: 2 },
            reason: null,
            jobs: running.map(job => ({
              ...job,
              current: gib,
              estimate: gib,
              peak: gib,
              paused: false,
            })),
          },
        };
      }
      if (path.startsWith('/queue?')) {
        return { jobs: path.includes('state=running') ? running : [] };
      }
      if (path.startsWith('/events/recent')) {
        if (path.endsWith('alerts=open')) {
          return {
            events: events.slice(0, count).map(event => ({
              ...event,
              type: 'alert',
              data: {
                alertTitle: 'Review stuck: owner decision required',
                status: 'stuck',
                cta: 'Review',
                subjectTitle: event.data.title,
              },
            })),
          };
        }
        return { events: count < 5 ? events.slice(0, count) : events };
      }
      if (path.startsWith('/approvals')) {
        return { approvals: [{ expiresAt: now + 600_000 }] };
      }
      return { nodes, nodeId: node.id };
    });
    return () => {
      get.mockRestore();
      post?.mockRestore();
      restore();
      status.value = previous;
    };
  },
};

/**
 * Check row edges, including when a tile has an extra line of text.
 * @param {Element[]} cards - Tiles or host cards in reading order
 * @param {boolean} stacked - One column on phones
 */
const expectRows = async (cards, stacked) => {
  const bottoms = new Map();
  for (const card of cards) {
    const { top, bottom } = card.getBoundingClientRect();
    if (bottoms.has(top)) {
      await expect(bottom).toBe(bottoms.get(top));
    }
    bottoms.set(top, bottom);
  }
  await expect(bottoms.size === cards.length).toBe(stacked);
};

/** @type {StoryObj<typeof OverviewPage>} */
export const Busy = {
  play: async ({ canvas, canvasElement: root }) => {
    await canvas.findAllByText(/Change 25 /);
    await canvas.findByText('build-2');
    await expect(
      canvas.getByText('1 review loop waiting for a decision')
    ).toBeVisible();
    const page = canvas.getByRole('main');
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    const panels = root.querySelector('.overview-panels');
    if (!panels) {
      throw new Error('Missing Overview panels');
    }
    const width = panels.getBoundingClientRect().width / rem;
    const stacked = panels.clientWidth < 900;
    const wide = panels.clientWidth >= 1200;
    await expect(
      canvas.getByRole('link', { name: 'Review publishing' })
    ).toBeVisible();
    const review = canvas.getByRole('region', { name: 'Review loops' });
    await expect(
      within(review).getByRole('link', { name: 'All review loops' })
    ).toHaveAttribute('href', '#/review-loops');
    const pairs = [
      [
        root.querySelector('.alerts h2 > span'),
        root.querySelector('.alerts h2 > .badge'),
      ],
      [
        root.querySelector('.capacity header h2'),
        root.querySelector('.capacity header .badge'),
      ],
      [
        root.querySelector('.activity-card header h2'),
        root.querySelector('.activity-card header .badge'),
      ],
      [
        canvas.getByRole('heading', { name: 'Hosts' }),
        canvas.getByText('2 nodes'),
      ],
    ];
    for (const [label, badge] of pairs) {
      if (!label || !badge) {
        throw new Error('Missing header label or status');
      }
      await expectHeaderAlignment(label, badge);
    }
    await expect(root.querySelectorAll('.review-chains li')).toHaveLength(5);
    await expect(root.querySelectorAll('.alert-preview li')).toHaveLength(5);
    await expect(canvas.getByText('Answer the review request')).toBeVisible();
    await expectRows([...panels.children], stacked);
    // Nothing scrolls inside a card, and none is a page of its own.
    for (const panel of panels.children) {
      await expect(panel.getBoundingClientRect().height).toBeLessThanOrEqual(
        32 * rem
      );
      await expect(panel.scrollHeight).toBeLessThanOrEqual(
        panel.clientHeight + 1
      );
      await expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
      await expect(getComputedStyle(panel).overflowY).toBe('visible');
    }
    await expect(page.scrollWidth).toBeLessThanOrEqual(page.clientWidth);
    const stats = [...root.querySelectorAll('.overview-stats .stat')];
    const hosts = [...root.querySelectorAll('.overview-hosts .node-card')];
    await expect(stats).toHaveLength(7);
    await expect(hosts).toHaveLength(2);
    await expectRows(stats, false);
    // The small text sits under its number, never beside it.
    for (const stat of stats) {
      const value = stat.querySelector('.value')?.getBoundingClientRect();
      const hint = stat.querySelector('.value ~ .small');
      if (value && hint) {
        await expect(hint.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          value.bottom
        );
      }
    }
    await expectRows(hosts, width < 37);
    const agent = canvas
      .getByRole('region', { name: 'Orchestrator' })
      .getBoundingClientRect();
    const running = canvas
      .getByRole('region', { name: 'Running jobs' })
      .getBoundingClientRect();
    const activity = canvas.getByRole('region', { name: 'Live activity' });
    const feed = activity.getBoundingClientRect();
    if (stacked) {
      await expect(feed.top).toBeGreaterThan(running.bottom);
      await expect(feed.width).toBe(agent.width);
    } else {
      await expect(running.top).toBe(agent.top);
      const capacity = canvas
        .getByRole('region', { name: 'Capacity' })
        .getBoundingClientRect();
      const reviewTop = review.getBoundingClientRect().top;
      await expect(capacity.top).toBe(wide ? agent.top : reviewTop);
      await expect(feed.top).toBe(
        wide
          ? reviewTop
          : panels.querySelector('.alerts')?.getBoundingClientRect().top
      );
    }
    const meters = root.querySelectorAll('.usage-windows .meter');
    const runningJobs = root.querySelectorAll('.overview-jobs li');
    await expect(meters).toHaveLength(3);
    await expect(runningJobs).toHaveLength(jobs.length);
    for (const row of [...meters, ...runningJobs]) {
      await expect(getComputedStyle(row).paddingBlock).toBe(
        getComputedStyle(meters[0]).paddingBlock
      );
      await expect(getComputedStyle(row).minHeight).toBe(
        getComputedStyle(meters[0]).minHeight
      );
    }
    await expectCardPadding(activity);
    await expectLiveAlignment(
      root,
      canvas.getByRole('heading', { name: 'Live activity' })
    );
    const table = await canvas.findByRole('table', { name: 'Latest events' });
    const list = /** @type {HTMLElement} */ (table.querySelector('tbody'));
    await waitFor(async () => {
      const row = list.children[0].getBoundingClientRect();
      const count = Math.floor(
        list.getBoundingClientRect().height / row.height
      );
      await expect(list.children).toHaveLength(count);
      await expect(count).toBe(5);
      await expect(list.lastElementChild).toHaveTextContent(
        `Change ${26 - count} ·`
      );
    });
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    const link = canvas.getByText('View all activity').getBoundingClientRect();
    await expect(link.top).toBeGreaterThanOrEqual(
      list.getBoundingClientRect().bottom
    );
    await expect(feed.bottom - link.bottom).toBeLessThan(24);
    // A ticking time is no news: the list announces nothing.
    await expect(list.closest('[aria-live]')).toBeNull();
  },
};

/** @type {StoryObj<typeof OverviewPage>} */
export const Idle = {
  parameters: { idle: true, count: 0 },
  play: async ({ canvas }) => {
    await canvas.findByText('Nothing is running.');
    // The tile leads to those that wait, so it counts them.
    await expect(
      canvas.getByRole('link', { name: 'Requests 5' })
    ).toHaveAttribute('href', '#/requests');
    await canvas.findByText('No active reviews.');
    const quiet = await canvas.findByText('No activity yet.');
    const alerts = await canvas.findByText('Nothing needs action.');
    await expect(quiet.offsetHeight).toBe(alerts.offsetHeight);
    await expect(
      canvas.getByRole('heading', { name: /^Alerts/ })
    ).toHaveTextContent(/^Alerts$/);
    await expect(canvas.queryByText('Usage limits')).toBeNull();
    await expect(canvas.getByText(/^\d+ min left$/)).toBeVisible();
    // A node that measures nothing yet has no empty bars.
    await expect(canvas.getAllByText('0 of 6 running')).not.toHaveLength(0);
    await expect(canvas.queryByText('Memory')).toBeNull();
  },
};

export const Wide = { ...Busy, parameters: { panelWidth: 'wide' } };
export const Medium = { ...Busy, parameters: { panelWidth: 'medium' } };
export const Narrow = { ...Busy, parameters: { panelWidth: 'narrow' } };

/** @type {StoryObj<typeof OverviewPage>} */
export const Few = {
  parameters: { count: 2 },
  play: async ({ canvas, canvasElement: root }) => {
    await canvas.findAllByText(/Change 25 /);
    for (const selector of [
      '.review-chains',
      '.alert-preview',
      '.activity-card',
    ]) {
      await waitFor(async () => {
        await expect(
          root.querySelectorAll(
            selector === '.activity-card'
              ? '.activity-card tbody tr'
              : `${selector} li`
          ),
          selector
        ).toHaveLength(2);
      });
    }
    await expect(
      canvas.getByRole('link', { name: 'View all alerts' })
    ).toBeVisible();
    const panels = /** @type {HTMLElement} */ (
      root.querySelector('.overview-panels')
    );
    if (panels.clientWidth < 900) {
      const list = /** @type {HTMLElement} */ (
        canvas
          .getByRole('table', { name: 'Latest events' })
          .querySelector('tbody')
      );
      const last = /** @type {Element} */ (list.lastElementChild);
      const link = canvas.getByText('View all activity');
      await expect(
        link.getBoundingClientRect().top - last.getBoundingClientRect().bottom
      ).toBeLessThan(24);
    }
  },
};

/** @type {StoryObj<typeof OverviewPage>} */
export const DismissLoops = {
  parameters: {
    dismiss: true,
    decisions: 4,
    rights: { admin: true, actions: [], projects: null },
  },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockResolvedValue({ skipped: ['work2'] });
    try {
      const select = await canvas.findByRole('button', { name: 'Select' });
      await userEvent.click(select);
      await userEvent.click(canvas.getByLabelText('Select page'));
      const bulk = canvas.getByRole('button', { name: 'Actions' });
      await userEvent.click(bulk);
      await userEvent.click(canvas.getByRole('menuitem', { name: /Dismiss/ }));
      const confirm = await canvas.findByRole('button', {
        name: 'Dismiss 3 review loops',
      });
      await userEvent.click(confirm);
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith('/review/loops/dismiss', {
          ids: ['work0', 'work2', 'work4'],
        })
      );
      const result = await canvas.findByRole('region', {
        name: '2 review loops dismissed, 1 skipped',
      });
      await expect(within(result).getAllByRole('link')[0]).toHaveAttribute(
        'href',
        '#/jobs/work2'
      );
    } finally {
      post.mockRestore();
    }
  },
};

/** @param {'overview' | 'review-loops'} page - Where the last loops are dismissed
 * @returns {StoryObj<typeof OverviewPage>} A dismissal whose reload empties the list */
function dismissLastLoops(page) {
  return {
    parameters: {
      count: 3,
      decisions: 2,
      dismiss: true,
      dismissLast: true,
      rights: { admin: true, actions: [], projects: null },
    },
    ...(page === 'review-loops' && { render: PausedReviewsPage.render }),
    play: async ({ canvas }) => {
      const select = await canvas.findByRole('button', { name: 'Select' });
      await userEvent.click(select);
      await userEvent.click(canvas.getByLabelText('Select page'));
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(canvas.getByRole('menuitem', { name: /Dismiss/ }));
      const dialog = await canvas.findByRole('alertdialog', {
        name: 'Dismiss 2 review loops?',
      });
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Dismiss 2 review loops' })
      );

      await canvas.findByText(/^No active reviews\.?$/);
      const report = canvas.getByRole('region', {
        name: '2 review loops dismissed',
      });
      const results = within(report);
      await expect(results.getAllByRole('link')).toHaveLength(2);
      await expect(
        results.getByRole('link', { name: 'Review publishing' })
      ).toHaveAttribute('href', '#/jobs/work0');
      await expect(
        results.getByRole('link', { name: 'Deploy change 2' })
      ).toHaveAttribute('href', '#/jobs/work2');
    },
  };
}

/** A title is the only way to tell one loop from another, so beside a long next
 * step it still gets its whole line, or all the room that it needs.
 * @param {NodeListOf<Element>} list - Rows of review loops */
const expectReadableTitles = async list => {
  const rows = [...list].filter(row =>
    row.querySelector('button[aria-label^="Dismiss"]')
  );
  await expect(rows).not.toHaveLength(0);
  for (const row of rows) {
    const link = /** @type {HTMLElement} */ (row.querySelector('a'));
    await expect(link.clientWidth).toBeGreaterThanOrEqual(
      Math.min(link.scrollWidth, row.clientWidth) - 1
    );
  }
};

/** @type {StoryObj<typeof OverviewPage>} */
export const LongDecisions = {
  parameters: {
    dismiss: true,
    long: true,
    decisions: 4,
    rights: { admin: true, actions: [], projects: null },
  },
  play: async ({ canvas, canvasElement: root }) => {
    const name = 'Keep the queue readable while change 0 waits';
    const dismiss = await canvas.findByRole('button', {
      name: `Dismiss ${name}`,
    });
    await expectReadableTitles(root.querySelectorAll('.review-chains li'));
    await userEvent.click(dismiss);
    const confirmation = await canvas.findByRole('alertdialog');
    await expect(confirmation).toHaveTextContent(`the review of “${name}”`);
    await expect(confirmation).not.toHaveTextContent('reviews');
    await userEvent.click(
      within(confirmation).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** @type {StoryObj<typeof OverviewPage>} */
export const PausedReviews = {
  parameters: {
    paused: true,
    decisions: 0,
    rights: { admin: true, actions: [], projects: null },
  },
  play: async ({ canvas }) => {
    const region = await canvas.findByRole('region', { name: 'Review loops' });
    const card = within(region);
    await expect(card.getByText(/Review autopilot is paused\./)).toBeVisible();
    await expect(card.queryByText('Pending')).toBeNull();
    await expect(
      card.getByRole('link', { name: 'All review loops' })
    ).toHaveAttribute('href', '#/review-loops');
  },
};

/** @type {StoryObj<typeof OverviewPage>} */
export const PausedReviewsPage = {
  parameters: PausedReviews.parameters,
  render: () => html`<${Fragment}>${resolve('/review-loops').view}<//>`,
  play: async ({ canvas }) => {
    await canvas.findByText(/Review autopilot is paused\./);
    await expect(canvas.queryByText('Pending')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Dismiss Deploy change 1' })
    ).toBeNull();
    const post = spyOn(api, 'post').mockResolvedValue({ skipped: [] });
    try {
      const select = await canvas.findByRole('button', { name: 'Select' });
      await userEvent.click(select);
      await userEvent.click(canvas.getByLabelText('Select page'));
      const bulk = canvas.getByRole('button', { name: 'Actions' });
      await userEvent.click(bulk);
      await userEvent.click(canvas.getByRole('menuitem', { name: /Dismiss/ }));
      let confirm = await canvas.findByRole('alertdialog', {
        name: 'Dismiss 4 review loops?',
      });
      await expect(post).not.toHaveBeenCalled();
      await userEvent.click(
        within(confirm).getByRole('button', { name: 'Cancel' })
      );
      await expect(post).not.toHaveBeenCalled();

      await userEvent.click(
        canvas.getByRole('button', { name: 'Dismiss Deploy change 6' })
      );
      confirm = await canvas.findByRole('alertdialog', {
        name: 'Dismiss this review loop?',
      });
      await userEvent.click(
        within(confirm).getByRole('button', { name: 'Dismiss' })
      );
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith('/jobs/work6/review-loop', {
          action: 'dismiss',
        })
      );

      await userEvent.click(bulk);
      await userEvent.click(canvas.getByRole('menuitem', { name: /Dismiss/ }));
      confirm = await canvas.findByRole('alertdialog', {
        name: 'Dismiss 4 review loops?',
      });
      await userEvent.click(
        within(confirm).getByRole('button', { name: 'Dismiss 4 review loops' })
      );
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith('/review/loops/dismiss', {
          ids: ['work0', 'work2', 'work4', 'work6'],
        })
      );
    } finally {
      post.mockRestore();
    }
  },
};

export const DismissLastLoopsOverview = dismissLastLoops('overview');
export const DismissLastLoopsPage = dismissLastLoops('review-loops');

/** What Vespiary does about a red step, or why it waits for a person.
 *
 * @type {StoryObj<typeof OverviewPage>}
 */
export const RedSteps = {
  parameters: {
    idle: true,
    count: 0,
    rights: { admin: true, actions: [], projects: null },
    red: [
      {
        project: 'p_1',
        name: 'customer-portal',
        branch: 'main',
        detail: 'CI / Unit tests on Linux',
        reason: 'Vespiary is working on it',
        steps: ['s_1'],
      },
      {
        project: 'p_1',
        name: 'customer-portal',
        branch: 'release/2.0',
        detail: '3 steps, first CodeQL / Analyze',
        reason:
          'GitHub did not start it because of a failed payment or a spending limit',
        steps: ['s_2', 's_3', 's_4'],
      },
    ],
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Vespiary is working on it/)).toBeVisible();
    const post = spyOn(api, 'post').mockResolvedValue({ left: true });
    try {
      const [, second] = canvas.getAllByRole('button', { name: 'Leave it' });
      await userEvent.click(second);
      await expect(post).toHaveBeenCalledWith('/projects/p_1/ci/leave', {
        steps: ['s_2', 's_3', 's_4'],
      });
    } finally {
      post.mockRestore();
    }
  },
};

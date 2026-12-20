import { expect, spyOn, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { OverviewPage } from '../../pages/overview.mjs';
import { expectCardPadding } from './card-padding.mjs';
import { expectLiveAlignment, openStream } from './live-alignment.mjs';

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

/** @type {Meta<typeof OverviewPage>} */
export default {
  title: 'Pages/Overview',
  component: OverviewPage,
  parameters: {
    layout: 'fullscreen',
    rights: { admin: false, actions: [], projects: null },
  },
  decorators: [story => html`<main class="main">${story()}</main>`],
  beforeEach: ({ parameters }) => {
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
      requests: { open: 2 },
      approvals: { pending: 1 },
      usage: { today: { inputTokens: 175000, costUsd: 1.75 } },
    };
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/review/metrics') {
        return {
          items: [
            {
              id: 'j_work',
              title: 'Review publishing',
              status: 'needs owner',
              trend: 'flat',
            },
          ],
          stuck: 1,
          converging: 2,
          roundsToApproval: [2, 4],
          approvalRate: 0.75,
        };
      }
      if (path.startsWith('/queue?')) {
        return { jobs: path.includes('state=running') ? running : [] };
      }
      if (path.startsWith('/events/recent')) {
        return { events };
      }
      if (path.startsWith('/approvals')) {
        return { approvals: [{ expiresAt: now + 600_000 }] };
      }
      return { nodes, nodeId: node.id };
    });
    return () => {
      get.mockRestore();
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
    await canvas.findByText(/Change 25 /);
    await canvas.findByText('build-2');
    await expect(canvas.getByText('1 items stuck, 2 converging')).toBeVisible();
    const page = canvas.getByRole('main');
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    const panels = root.querySelector('.overview-panels');
    if (!panels) {
      throw new Error('Missing Overview panels');
    }
    const width = panels.getBoundingClientRect().width / rem;
    const stacked = width < 53;
    await expect(page.scrollWidth).toBeLessThanOrEqual(page.clientWidth);
    const stats = [...root.querySelectorAll('.overview-stats .stat')];
    const hosts = [...root.querySelectorAll('.overview-hosts .node-card')];
    await expect(stats).toHaveLength(7);
    await expect(hosts).toHaveLength(2);
    await expectRows(stats, width <= 26);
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
      await expect(feed.top).toBe(agent.top);
      await expect(feed.bottom).toBe(running.bottom);
      await expect(feed.left).toBeGreaterThan(agent.right);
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
    const list = canvas.getByRole('list', { name: 'Latest events' });
    await waitFor(async () => {
      const row = list.children[0].getBoundingClientRect();
      const count = Math.floor(
        list.getBoundingClientRect().height / row.height
      );
      await expect(list.children).toHaveLength(count);
      await expect(count).toBeGreaterThan(stacked ? 7 : 8);
      await expect(list.lastElementChild).toHaveTextContent(
        `Change ${26 - count} ·`
      );
    });
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    const link = canvas.getByText('View all activity').getBoundingClientRect();
    await expect(link.top).toBeGreaterThanOrEqual(
      list.getBoundingClientRect().bottom
    );
    await expect(feed.bottom - link.bottom).toBeLessThan(20);
  },
};

/** @type {StoryObj<typeof OverviewPage>} */
export const Idle = {
  parameters: { idle: true },
  play: async ({ canvas }) => {
    await canvas.findByText('Nothing is running.');
    await canvas.findByText(/Change 25 /);
    await expect(canvas.queryByText('Usage limits')).toBeNull();
  },
};

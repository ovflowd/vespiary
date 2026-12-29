import { signal } from '@preact/signals';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { AgentIcon } from '../agent-label.mjs';
import {
  JobUsage,
  PoolBar,
  PoolFacts,
  PoolStatus,
} from '../capacity-details.mjs';
import { CapacityPanel } from '../capacity-panel.mjs';
import { JobTitle, TruncatedText } from '../truncated-text.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { CapacityPool } from '../capacity-panel.mjs' */

const gib = 2 ** 30;
const now = Date.now();
const pool = {
  at: now,
  max: 12 * gib,
  used: 4 * gib,
  reserved: gib,
  reserve: 2 * gib,
  hostFree: 8 * gib,
  enforcedMax: 12 * gib,
  slots: { memory: 4, cpu: 3, limit: 2 },
  reason: null,
  jobs: [
    {
      id: 'j_build',
      provider: 'codex',
      model: 'gpt-5',
      effort: 'high',
      accountId: 'team-west',
      leaseNode: 'builder',
      startedAt: now - 560000,
      priority: 1,
      title: 'Build UI',
      current: 3 * gib,
      estimate: 4 * gib,
      peak: 3 * gib,
      paused: false,
    },
    {
      id: 'j_review',
      provider: 'claude',
      startedAt: now - 50000,
      priority: 0,
      title: 'Review UI',
      current: gib,
      estimate: gib,
      peak: gib,
      paused: false,
    },
  ],
};

/** @type {Meta<typeof CapacityPanel>} */
export default {
  title: 'Status/Capacity',
  component: CapacityPanel,
  subcomponents: {
    AgentIcon,
    JobTitle,
    JobUsage,
    PoolBar,
    PoolFacts,
    PoolStatus,
    TruncatedText,
  },
  args: { pool },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Healthy = {
  play: async ({ canvas, canvasElement }) => {
    const trigger = canvas.getByRole('button', { name: 'Memory by job' });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(canvas.queryByRole('dialog')).toBeNull();
    const term = canvas.getByText('Host free').getBoundingClientRect();
    const value = canvas
      .getByText('8.0 GiB, 2.0 GiB kept aside')
      .getBoundingClientRect();
    await expect(value.left).toBeGreaterThan(term.right);
    const detail = 'Build UI · 3.0 GiB current / 4.0 GiB estimated';
    const segment = canvas.getByRole('img', { name: 'Job 1' });
    await expect(segment.closest('td')).toHaveAttribute('colspan', '250');
    await expect(segment).toHaveAccessibleDescription(detail);
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = canvas.getByRole('dialog', { name: 'Memory by job' });
    const details = within(dialog);
    await expect(details.getByRole('heading')).toHaveFocus();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(
      details.getByRole('link', { name: 'Build UI' })
    ).toHaveAttribute('href', '#/jobs/j_build');
    await expect(details.getByText('9m ago')).toBeVisible();
    const icon = details.getByRole('img', { name: 'OpenAI Codex' });
    await expect(canvasElement.querySelector('[title]')).toBeNull();
    await userEvent.hover(icon);
    await expect(details.getByRole('tooltip')).toHaveTextContent(
      /^OpenAI Codex · gpt-5 · team-west · builder Effort: high$/u
    );
    const swatch = details.getByText('1', {
      selector: '.pool-index [data-colour]',
    });
    await userEvent.hover(swatch);
    await expect(details.getByRole('tooltip')).toHaveTextContent(detail);
    await userEvent.unhover(swatch);
    await expect(details.getAllByRole('progressbar')).toHaveLength(2);
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(dialog).not.toBeVisible());
    await expect(trigger).toHaveFocus();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Paused = {
  args: {
    pool: {
      ...pool,
      reason: 'Memory pressure',
      slots: { ...pool.slots, memory: 0 },
      jobs: pool.jobs.map(job => ({ ...job, paused: job.id === 'j_review' })),
    },
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const HeldByLimit = {
  args: {
    pool: {
      ...pool,
      reason: 'Job held by its memory limit',
      jobs: pool.jobs.map(job => ({ ...job, held: job.id === 'j_build' })),
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Job at its limit')).toBeVisible();
    await expect(
      canvas.getByText('Waits for the job at its limit')
    ).toBeVisible();
    await expect(canvas.queryByText('Room for')).toBeNull();
    await expect(canvas.queryByText('At limit')).toBeNull();
    await userEvent.click(canvas.getByText('Memory by job'));
    await expect(canvas.getByText('At limit')).toBeVisible();
    await expect(canvas.queryByText('Memory pressure')).toBeNull();
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Unavailable = { args: { pool: null } };

/** @type {StoryObj<typeof CapacityPanel>} */
export const Idle = {
  args: { pool: { ...pool, jobs: [], used: 0, reserved: 0 } },
};

/** @type {StoryObj<typeof CapacityPanel>} */
const candidate = {
  play: async ({ canvas, args }) => {
    if (args.pool?.reason === 'Insufficient memory') {
      await expect(canvas.getByText('Waiting for memory')).toBeVisible();
      await expect(
        canvas.getByText('Needs 3.0 GiB, 2.1 GiB left in the pool')
      ).toBeVisible();
    } else {
      await expect(canvas.queryByText('Waiting for memory')).toBeNull();
      await expect(canvas.getByText('Healthy')).toBeVisible();
      await expect(
        canvas.getByText('Can start now, needs 3.0 GiB')
      ).toBeVisible();
    }
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const SuccessfulLease = {
  ...candidate,
  args: { pool: { ...pool, free: 7 * gib, nextEstimate: 3 * gib } },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const WaitingForMemory = {
  ...candidate,
  args: {
    pool: {
      ...pool,
      max: 7.1 * gib,
      enforcedMax: 7.1 * gib,
      reason: 'Insufficient memory',
      nextEstimate: 3 * gib,
      slots: { ...pool.slots, memory: 0 },
    },
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Pressure = {
  args: {
    pool: {
      ...pool,
      pressure: true,
      reason: 'Memory pressure',
      slots: { ...pool.slots, memory: 0 },
    },
  },
};

/**
 * @param {string} enforcementHint - Launcher diagnostic
 * @returns {StoryObj<typeof CapacityPanel>} Pool without kernel enforcement
 */
const unenforced = enforcementHint => ({
  args: { pool: { ...pool, enforcedMax: null, enforcementHint } },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(`Not enforced. ${enforcementHint}`)
    ).toBeVisible();
    await expect(canvas.queryByRole('link', { name: 'Fix' })).toBeNull();
  },
});

export const SliceUnavailable = unenforced(
  'Check systemctl --user status vespiary-agents.slice and cgroup v2 memory delegation.'
);
export const Detached = unenforced(
  'Detached jobs have no systemd memory slice.'
);

/** @type {StoryObj<typeof CapacityPanel>} */
export const OverEstimate = {
  args: {
    pool: {
      ...pool,
      used: 5.4 * gib,
      jobs: pool.jobs.map(job =>
        job.id === 'j_build'
          ? { ...job, current: 4.4 * gib, estimate: 3 * gib }
          : job
      ),
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText('Memory by job'));
    await expect(canvas.getByText('4.4')).toHaveClass('above');
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const LongTitles = {
  args: {
    pool: {
      ...pool,
      used: 10 * gib,
      jobs: Array.from({ length: 10 }, (_, i) => ({
        ...pool.jobs[1],
        id: `job${i}`,
        title: i
          ? `Build ${i}`
          : 'Check compatibility across all supported platforms and validate the results of every integration test '.repeat(
              3
            ),
        current: gib,
        estimate: gib,
        peak: gib,
        paused: false,
      })),
    },
  },
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(canvas.getByText('Memory by job'));
    const list = canvas.getByRole('list', { name: 'Running jobs' });
    for (const { name, clipped } of [
      { name: /Check compatibility/, clipped: true },
      { name: 'Build 1', clipped: false },
    ]) {
      const link = canvas.getByRole('link', { name });
      if (clipped) {
        await waitFor(() =>
          expect(link.nextElementSibling).toHaveAttribute('role', 'tooltip')
        );
        await userEvent.hover(link);
        const tooltip = await canvas.findByRole('tooltip');
        await expect(tooltip).toHaveTextContent(link.textContent?.trim() ?? '');
        await userEvent.keyboard('{Escape}');
      } else {
        await userEvent.hover(link);
        await expect(canvas.queryByRole('tooltip')).toBeNull();
      }
    }
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
    await expect(list.children).toHaveLength(10);
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  },
};

/**
 * @param {number} count - Running jobs in the reading
 * @returns {CapacityPool} A reading with the same totals
 */
const withJobs = count => ({
  ...pool,
  jobs: Array.from({ length: count }, (_, i) => ({
    ...pool.jobs[i % pool.jobs.length],
    id: `build-${i + 1}`,
    title: `Build ${i + 1}`,
    current: gib / 10,
  })),
});

const threeJobs = {
  ...withJobs(3),
  max: 35 * gib,
  used: 2.2 * gib,
  reserved: 8.7 * gib,
  enforcedMax: 35 * gib,
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const ThreeJobs = {
  args: { pool: threeJobs },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const NarrowLegend = {
  ...ThreeJobs,
  parameters: { layout: 'fullscreen' },
  render: args =>
    html`<div style="max-inline-size: 398px">
      <${CapacityPanel} ...${args} />
    </div>`,
  play: async ({ canvas }) => {
    const legend = canvas.getByRole('group', { name: 'Memory legend' });
    const items = within(legend);
    const first = items.getByText('Job 1');
    const free = items.getByText('Free');
    await expect(free.getBoundingClientRect().top).toBeGreaterThan(
      first.getBoundingClientRect().top
    );
    await expect(free.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      legend.getBoundingClientRect().bottom
    );
    await expect(legend.scrollHeight).toBe(legend.clientHeight);
    await expect(getComputedStyle(legend).overflowY).toBe('visible');
    await expect(items.queryByRole('button')).toBeNull();
  },
};

const reading = signal(withJobs(1));

/** @returns {Markup} The card as new readings arrive */
const LiveCapacity = () => html`<${CapacityPanel} pool=${reading.value} />`;

/** @type {StoryObj<typeof CapacityPanel>} */
export const FortyJobs = {
  beforeEach: () => {
    reading.value = withJobs(1);
  },
  render: () => html`<${LiveCapacity} />`,
  play: async ({ canvas }) => {
    const card = canvas.getByRole('region', { name: 'Capacity' });
    const trigger = canvas.getByRole('button', { name: 'Memory by job' });
    const height = card.getBoundingClientRect().height;
    await userEvent.click(trigger);
    await expect(card.getBoundingClientRect().height).toBe(height);
    const dialog = canvas.getByRole('dialog', { name: 'Memory by job' });
    const details = within(dialog);
    const list = details.getByRole('list', { name: 'Running jobs' });

    for (const count of [1, 4, 40]) {
      reading.value = { ...withJobs(count), used: 4.5 * gib };
      await waitFor(() => expect(list.children).toHaveLength(count));
      await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
      await expect(list.scrollHeight > list.clientHeight).toBe(count === 40);
    }
    const close = details.getByRole('button', { name: 'Close' });
    const closeTop = close.getBoundingClientRect().top;
    list.scrollTop = list.scrollHeight;
    await expect(list.scrollTop).toBeGreaterThan(0);
    await expect(close.getBoundingClientRect().top).toBe(closeTop);
    const last = details.getByRole('link', { name: 'Build 40' });
    await expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      list.getBoundingClientRect().bottom
    );
    const swatch = details.getByText('40', {
      selector: '.pool-index [data-colour]',
    });
    const colour = swatch.getAttribute('data-colour');
    await expect(colour).toBeTruthy();
    await expect(
      canvas.getByRole('img', { name: 'Job 40' }).closest('td')
    ).toHaveAttribute('data-colour', colour);

    await userEvent.click(close);
    await expect(trigger).toHaveFocus();
    const legend = canvas.getByRole('group', { name: 'Memory legend' });
    const items = within(legend);
    const more = items.getByRole('button', { name: '+37 more' });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(items.queryByText('Job 4')).toBeNull();
    for (const label of ['Other usage', 'Reserved', 'Free']) {
      await expect(items.getByText(label)).toBeVisible();
    }
    await expect(legend.scrollHeight).toBe(legend.clientHeight);
    more.focus();
    await userEvent.keyboard('{Enter}');
    const less = items.getByRole('button', { name: 'Show less' });
    await expect(less).toHaveFocus();
    await expect(less).toHaveAttribute('aria-expanded', 'true');
    await expect(items.getByText('Job 40')).toHaveAttribute(
      'data-colour',
      colour
    );
    await expect(legend.scrollHeight).toBe(legend.clientHeight);
    await userEvent.keyboard('{Enter}');
    await expect(more).toHaveFocus();
    await expect(items.queryByText('Job 40')).toBeNull();
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const LastJobFinishes = {
  beforeEach: () => {
    const snapshot = withJobs(1);
    reading.value = {
      ...snapshot,
      jobs: [{ ...snapshot.jobs[0], estimate: null }],
    };
  },
  render: () => html`<${LiveCapacity} />`,
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole('button', { name: 'Memory by job' });
    await userEvent.click(trigger);
    const details = within(
      canvas.getByRole('dialog', { name: 'Memory by job' })
    );
    const title = details.getByRole('link', { name: 'Build 1' });
    await expect(title).toBeVisible();
    await expect(title.closest('li')).toHaveTextContent('102 MiB');
    await expect(
      details.getByText('1', { selector: '.pool-index [data-colour]' })
    ).toHaveAttribute('data-colour', 'pool-colour-0');
    reading.value = withJobs(0);
    const empty = await details.findByText('No running jobs.');
    await expect(empty).toBeVisible();
    await userEvent.click(details.getByRole('button', { name: 'Close' }));
    await expect(trigger).toHaveFocus();
  },
};

/**
 * @param {number} count - Cluster size
 * @returns {{ name: string; agents: boolean; offline: boolean; draining: boolean; running: number; limit: number; limitReason: "paused" | null; pool: { used: number; enforcedMax: number | null; at: number; max: number; reserved: number; reserve: number; hostFree: number; slots: { memory: number; cpu: number; limit: number }; reason: null; jobs: ({ id: string; provider: string; model: string; effort: string; accountId: string; leaseNode: string; startedAt: number; title: string; current: number; estimate: number; peak: number; paused: boolean } | { id: string; provider: string; startedAt: number; title: string; current: number; estimate: number; peak: number; paused: boolean; model?: undefined; effort?: undefined; accountId?: undefined; leaseNode?: undefined })[] } | null; jobs: ({ id: string; provider: string; model: string; effort: string; accountId: string; leaseNode: string; startedAt: number; title: string; current: number; estimate: number; peak: number; paused: boolean } | { id: string; provider: string; startedAt: number; title: string; current: number; estimate: number; peak: number; paused: boolean; model?: undefined; effort?: undefined; accountId?: undefined; leaseNode?: undefined })[] }[]} The result for cluster size.
 */
const cluster = count =>
  Array.from({ length: count }, (_, i) => ({
    name: ['Primary', 'Builder', 'Runner', 'Archive'][i] ?? `Worker ${i + 1}`,
    agents: true,
    offline: i === 3,
    draining: i === 0,
    running: i === 1 ? 2 : 0,
    limit: i === 0 ? 0 : 4,
    limitReason: /** @type {'paused'|null} */ (i === 0 ? 'paused' : null),
    pool:
      i === 3
        ? null
        : {
            ...pool,
            used: i === 1 ? pool.used : gib,
            enforcedMax: i === 2 ? null : pool.max,
          },
    jobs: i === 1 ? pool.jobs : [],
  }));

/** @type {StoryObj<typeof CapacityPanel>} */
export const DrainedPrimary = {
  args: { nodes: cluster(4), pool: null },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Drained')).toBeVisible();
    await expect(canvas.getByText(/Can start now/)).toBeVisible();
    await expect(canvas.getByText('Offline')).toBeVisible();
    await expect(canvas.getByText('Not enforced')).toBeVisible();
    await userEvent.click(canvas.getByText('Memory by job'));
    await expect(
      canvas.getByRole('link', { name: 'Build UI' }).closest('li')
    ).toHaveTextContent('Builder');
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Offline = {
  args: {
    nodes: [
      cluster(4)[0],
      { ...cluster(4)[3], pool },
      { ...cluster(4)[2], pool: null },
    ],
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('No recent reading')).toBeVisible();
    await expect(canvas.getByText('Unknown')).toBeVisible();
    await expect(canvas.getAllByRole('progressbar')).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const TwelveNodes = {
  args: { nodes: cluster(12) },
  play: async ({ canvas }) => {
    const list = canvas.getByRole('list', { name: 'Capacity by node' });
    await expect(list.children).toHaveLength(12);
    await expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const NoRoom = {
  args: {
    nodes: [
      { ...cluster(2)[0], draining: false },
      { ...cluster(2)[1], limit: 2 },
      { ...cluster(3)[2], pool: { ...pool, free: 0 } },
    ],
  },
  play: async ({ canvas }) => {
    for (const text of [
      'Waiting',
      'Paused',
      'Job limit',
      'Insufficient memory',
    ]) {
      await expect(canvas.getByText(text)).toBeVisible();
    }
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const LongNodeNames = {
  args: {
    nodes: cluster(2).map((node, i) => ({
      ...node,
      name: i ? 'build-runner-frankfurt-production-01' : node.name,
    })),
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText('Memory by job'));
    const row = canvas.getByRole('link', { name: 'Build UI' }).closest('li');
    const name = /** @type {HTMLElement} */ (row?.querySelector('.node-name'));
    await expect(name).toHaveTextContent(
      'build-runner-frankfurt-production-01'
    );
    await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    await expect(row?.scrollHeight).toBeLessThanOrEqual(
      Number(row?.clientHeight)
    );
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const NoSlots = {
  args: {
    nodes: [
      { ...cluster(3)[2], name: 'Hosting', limit: 0, limitReason: 'runners' },
      { ...cluster(3)[2], name: 'Older', limit: 0, limitReason: undefined },
    ],
  },
  play: async ({ canvas }) => {
    const [hosting, older] = within(
      canvas.getByRole('list', { name: 'Capacity by node' })
    ).getAllByRole('listitem');
    await expect(hosting).toHaveTextContent('Runners take every slot');
    await expect(older).not.toHaveTextContent(/Paused|Runners|Job limit/);
    await expect(canvas.getByText('Waiting')).toBeVisible();
  },
};

import { expect, userEvent, waitFor, within } from 'storybook/test';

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

const preference = 'vespiary.capacity-facts.person_story';
const gib = 2 ** 30;
const pool = {
  at: 600000,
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
      startedAt: 40000,
      title: 'Build UI',
      current: 3 * gib,
      estimate: 4 * gib,
      peak: 3 * gib,
      paused: false,
    },
    {
      id: 'j_review',
      provider: 'claude',
      startedAt: 550000,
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
  beforeEach: () => {
    localStorage.removeItem(preference);
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Healthy = {
  play: async ({ canvas, canvasElement }) => {
    const summary = canvas.getByText('Memory by job').closest('summary');
    if (!summary) {
      throw new Error('Missing capacity details summary');
    }
    const memory = canvas.getByRole('link', { name: 'Build UI' });
    await expect(summary.parentElement).not.toHaveAttribute('open');
    await expect(memory).not.toBeVisible();
    await expect(summary.querySelector('.badge')).toBeNull();
    await userEvent.click(summary);
    await expect(memory).toBeVisible();
    await waitFor(() => expect(localStorage.getItem(preference)).toBe('open'));
    const term = canvas.getByText('Host free').getBoundingClientRect();
    const value = canvas
      .getByText('8.0 GiB, 2.0 GiB kept aside')
      .getBoundingClientRect();
    await expect(value.left).toBeGreaterThan(term.right);
    await expect(canvas.getByText('9m 20s')).toBeVisible();
    const detail = 'Build UI · 3.0 GiB current / 4.0 GiB estimated';
    const segment = canvas.getByRole('img', { name: 'Job 1' });
    await expect(segment.closest('td')).toHaveAttribute('colspan', '250');
    await expect(segment).toHaveAccessibleDescription(detail);
    const icon = canvas.getByRole('img', { name: 'OpenAI Codex' });
    await expect(canvasElement.querySelector('[title]')).toBeNull();
    await userEvent.hover(icon);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      'OpenAI Codex · gpt-5 · high · team-west · builder'
    );
    const swatch = canvas.getByText('1', {
      selector: '.pool-index [data-colour]',
    });
    await userEvent.hover(swatch);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(detail);
    await userEvent.unhover(swatch);
    await expect(canvas.getAllByRole('progressbar')).toHaveLength(2);
    await userEvent.click(summary);
    await waitFor(() =>
      expect(localStorage.getItem(preference)).toBe('closed')
    );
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
    await expect(canvas.getByText('At limit')).not.toBeVisible();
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
    const list = canvas.getByRole('list');
    for (const { name, clipped } of [
      { name: /Check compatibility/, clipped: true },
      { name: 'Build 1', clipped: false },
    ]) {
      const link = canvas.getByRole('link', { name });
      await userEvent.hover(link);
      if (clipped) {
        await expect(canvas.getByRole('tooltip').textContent).toBe(
          link.textContent
        );
        await userEvent.keyboard('{Escape}');
      } else {
        await expect(canvas.queryByRole('tooltip')).toBeNull();
      }
    }
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
    await expect(list.children).toHaveLength(6);
    await userEvent.click(canvas.getByRole('button', { name: 'View all 10' }));
    await expect(list.children).toHaveLength(10);
    await expect(list.scrollHeight).toBe(list.clientHeight);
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

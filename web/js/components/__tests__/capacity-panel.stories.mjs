import { expect, userEvent, waitFor } from 'storybook/test';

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

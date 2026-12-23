import { expect, userEvent, within } from 'storybook/test';

import { num, usd } from '../../lib/format.mjs';
import { UsageCards } from '../../pages/job/usage-and-load.mjs';
import { UsageCost } from '../usage-cost.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const totals = {
  records: 1,
  inputTokens: 122433,
  outputTokens: 11557,
  reasoningTokens: 2427,
  cacheReadTokens: 5981766,
  cacheWriteTokens: 0,
  reportedRecords: 1,
  costUsd: 0.19,
};
const samples = Array.from({ length: 60 }, (_, i) => ({
  at: Date.UTC(2026, 11, 19, 10) + i * 15000,
  cpuPct: 20 + 15 * Math.sin(i / 4),
  rssBytes: (300 + i * 2) * 1024 ** 2,
}));

/** @type {Meta<typeof UsageCards>} */
export default {
  title: 'Data/JobUsage',
  component: UsageCards,
  subcomponents: { UsageCost },
  args: {
    active: false,
    running: false,
    usage: { data: { totals } },
    samples: { data: { samples } },
  },
};

/** @type {StoryObj<typeof UsageCards>} */
export const Running = {
  args: { active: true, running: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Live')).toBeVisible();
    await expect(canvas.getByText(num(136417))).toBeVisible();
    const [cpu, memory] = canvas
      .getAllByRole('img')
      .map(element => element.getBoundingClientRect());
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    await expect(cpu?.height).toBeCloseTo(7 * rem);
    await expect(Number(memory?.top) - Number(cpu?.bottom)).toBeCloseTo(
      0.75 * rem
    );
  },
};

/** @type {StoryObj<typeof UsageCards>} */
export const Finished = {
  args: {
    usage: {
      data: {
        totals,
        byModel: [
          { key: 'main', ...totals, inputTokens: 122333 },
          { key: 'review', inputTokens: 100 },
        ],
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('Live')).toBeNull();
    await expect(
      canvas.getByRole('heading', { name: 'By model · 2' })
    ).toBeVisible();
    await expect(canvas.getByText('review: 100 tokens')).toBeVisible();
    await expect(canvas.getByText(usd(0.19))).toBeVisible();
  },
};

/** @type {StoryObj<typeof UsageCards>} */
export const NoUsage = {
  args: { usage: { data: { totals: { records: 0 } } } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('The provider reported no token usage.')
    ).toBeVisible();
    await expect(canvas.queryByText(usd(0))).toBeNull();
  },
};

/** @type {StoryObj<typeof UsageCards>} */
export const Subscription = {
  args: {
    usage: {
      data: {
        totals: {
          ...totals,
          costUsd: 0,
          reportedRecords: 0,
          subscriptionRecords: 1,
          estimatedCostUsd: 2.01,
        },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = canvas.getByRole('button', {
      name: 'Included in subscription',
    });
    // A figure with more to say, not a button among the numbers.
    const line = Number.parseFloat(getComputedStyle(button).lineHeight);
    await expect(button.getBoundingClientRect().height).toBeLessThan(
      line * 1.2
    );
    const card = /** @type {HTMLElement} */ (button.closest('.card'));
    await expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
      card.getBoundingClientRect().right
    );
    await userEvent.hover(button);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(usd(2.01));
  },
};

/** @type {StoryObj<typeof UsageCards>} */
export const UnknownModel = {
  args: {
    usage: {
      data: {
        totals: {
          ...totals,
          reportedRecords: 0,
          costUsd: 0,
          subscriptionRecords: 1,
          estimatedCostUsd: null,
        },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Included in subscription')).toBeVisible();
    await expect(canvas.queryByRole('button')).toBeNull();
  },
};

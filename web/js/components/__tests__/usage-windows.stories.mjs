import { UsageWindows } from '../usage-windows.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;

/** @type {Meta<typeof UsageWindows>} */
export default {
  title: 'Data/UsageWindows',
  component: UsageWindows,
};

/** @type {StoryObj<typeof UsageWindows>} */
export const Reported = {
  args: {
    windows: [
      {
        kind: 'session',
        usedPercent: 42,
        resetsAt: Date.now() + 3 * HOUR,
        windowMinutes: 300,
        observedAt: Date.now() - 60_000,
      },
      {
        kind: 'weekly',
        usedPercent: 93,
        history: [
          { at: Date.now() - 3 * HOUR, value: 53 },
          { at: Date.now() - 2 * HOUR, value: 80 },
          { at: Date.now() - HOUR, value: 93 },
        ],
        thresholds: [80, 90, 100],
        resetsAt: Date.now() + 50 * HOUR,
        windowMinutes: 10_080,
        observedAt: Date.now() - 60_000,
      },
    ],
  },
};

/** @type {StoryObj<typeof UsageWindows>} */
export const ResetPassed = {
  args: {
    windows: [
      {
        kind: 'session',
        usedPercent: 100,
        resetsAt: Date.now() - HOUR,
        windowMinutes: 300,
        observedAt: Date.now() - 2 * HOUR,
      },
    ],
  },
};

/** @type {StoryObj<typeof UsageWindows>} */
export const NoneReported = { args: { windows: [] } };

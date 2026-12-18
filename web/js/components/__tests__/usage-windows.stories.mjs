import { expect, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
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

/** @type {StoryObj<typeof UsageWindows>} */
export const LiveSession = {
  args: { compact: true },
  render: args =>
    html`<${UsageWindows}
      ...${args}
      windows=${[{ kind: 'session', windowMinutes: 60, observedAt: Date.now(), resetsAt: Date.now() + 1500, usedPercent: 87 }]}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const meter = canvas.getByRole('progressbar', { name: '1h' });
    await expect(meter).toHaveAttribute('value', '87');
    await waitFor(() => expect(meter).toHaveAttribute('value', '0'), {
      timeout: 4000,
    });
    await expect(canvas.getByText(/reset .* ago/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof UsageWindows>} */
export const UnknownReading = {
  args: {
    compact: true,
    windows: [
      {
        kind: 'session',
        windowMinutes: null,
        observedAt: Date.now(),
        resetsAt: null,
        usedPercent: null,
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const meter = within(canvasElement).getByRole('progressbar', {
      name: 'Session',
    });
    await expect(meter).toHaveAttribute('aria-valuetext', 'unknown');
    await expect(meter).not.toHaveAttribute('value');
  },
};

import { expect, userEvent, waitFor, within } from 'storybook/test';

import { status } from '../../lib/status.mjs';
import { HeldJobs } from '../held-jobs.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof HeldJobs>} */
export default {
  title: 'Feedback/HeldJobs',
  component: HeldJobs,
  args: { held: { total: 3, reasons: { 'review autopilot is paused': 3 } } },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const Owner = {
  args: { admin: true },
  play: async ({ canvasElement }) => {
    const original = globalThis.fetch;
    const previous = status.value;
    const calls = /** @type {unknown[][]} */ ([]);
    globalThis.fetch = async (input, init) => {
      calls.push([String(input), init?.method, init?.body]);
      return Response.json({});
    };
    try {
      await userEvent.click(
        within(canvasElement).getByRole('button', { name: 'Resume' })
      );
      await waitFor(() => expect(calls).toHaveLength(2));
      await expect(calls[0]).toEqual([
        '/api/v1/settings/swarm',
        'PATCH',
        JSON.stringify({ review: { paused: false } }),
      ]);
      await expect(calls[1][0]).toBe('/api/v1/status');
    } finally {
      globalThis.fetch = original;
      status.value = previous;
    }
  },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const UsageLimit = {
  args: {
    admin: false,
    held: {
      total: 2,
      reasons: { 'usage limit': 2 },
      until: Date.UTC(2026, 11, 24, 15),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('2 jobs held: usage limit')).toBeVisible();
    await expect(
      canvas.getByText(/The first limit resets .*2026/)
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const Reader = {
  args: { admin: false },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('3 jobs held: review autopilot is paused')
    ).toBeVisible();
    await expect(canvas.queryByRole('button')).toBeNull();
  },
};

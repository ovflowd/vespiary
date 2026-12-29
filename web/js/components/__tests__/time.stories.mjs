import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Time } from '../ui/time.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/** @type {Meta<typeof Time>} */
export default {
  title: 'Data/Time',
  component: Time,
};

/** @type {StoryObj<typeof Time>} */
export const Recent = { args: { at: Date.now() - 5 * MINUTE } };

/** @type {StoryObj<typeof Time>} */
export const LongAgo = { args: { at: Date.now() - 90 * 24 * 60 * MINUTE } };

/** @type {StoryObj<typeof Time>} */
export const Future = { args: { at: Date.now() + 3 * 60 * MINUTE } };

/** @type {StoryObj<typeof Time>} */
export const Never = { args: { at: null } };

/**
 * Git accepts author dates that JavaScript cannot hold.
 *
 * @type {StoryObj<typeof Time>}
 */
export const OutOfRange = {
  args: { at: 1e20 },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('unknown date')).toBeVisible();
  },
};

/** @type {StoryObj<typeof Time>} */
export const InText = {
  render: () =>
    html`<p>Last seen <${Time} at=${Date.now() - 2 * MINUTE} />.</p>`,
};

/** @type {StoryObj<typeof Time>} */
export const Epoch = {
  args: { at: 0 },
  play: async ({ canvasElement }) => {
    const time = canvasElement.querySelector('time');
    await expect(time).toHaveAttribute('datetime', '1970-01-01T00:00:00.000Z');
    await expect(time).toHaveTextContent(/ago/);
  },
};

/** @type {StoryObj<typeof Time>} */
export const StateChange = {
  args: {
    at: Date.now() - 28 * 60 * MINUTE,
    event: 'Failed',
    detail: 'Reviewed · Dec 26, 2026, 12:00:00 PM UTC',
  },
  play: async ({ canvas }) => {
    const clock = canvas.getByText('1d ago');
    clock.focus();
    await expect(clock).toHaveFocus();
    const tooltip = await canvas.findByRole('tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveTextContent(/Failed · .+Reviewed · /);
  },
};

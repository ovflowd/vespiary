import { html } from '../../lib/html.mjs';
import { Time } from '../ui.mjs';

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

/** @type {StoryObj<typeof Time>} */
export const InText = {
  render: () =>
    html`<p>Last seen <${Time} at=${Date.now() - 2 * MINUTE} />.</p>`,
};

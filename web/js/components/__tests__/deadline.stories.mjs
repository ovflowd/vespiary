import { html } from '../../lib/html.mjs';
import { Deadline } from '../deadline.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/** @type {Meta<typeof Deadline>} */
export default {
  title: 'Data/Deadline',
  component: Deadline,
};

/** @type {StoryObj<typeof Deadline>} */
export const FarAway = { args: { at: Date.now() + 22 * 60 * MINUTE } };

/** @type {StoryObj<typeof Deadline>} */
export const WithinTheHour = { args: { at: Date.now() + 40 * MINUTE } };

/** @type {StoryObj<typeof Deadline>} */
export const Urgent = { args: { at: Date.now() + 9 * MINUTE } };

/** @type {StoryObj<typeof Deadline>} */
export const Passed = { args: { at: Date.now() - 3 * MINUTE } };

/** @type {StoryObj<typeof Deadline>} */
export const OtherWords = {
  args: {
    at: Date.now() + 64 * 24 * 60 * MINUTE,
    label: 'Token expires',
    past: 'Token expired',
  },
};

/** @type {StoryObj<typeof Deadline>} */
export const InARow = {
  render: () =>
    html`<div class="row">
      ${[22 * 60, 40, 9, -3].map(
        minutes => html`<${Deadline} at=${Date.now() + minutes * MINUTE} />`
      )}
    </div>`,
};

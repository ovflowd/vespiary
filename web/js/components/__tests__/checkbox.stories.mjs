import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * Every state of the dashboard's checkbox, side by side, as the tables and
 * forms use it.
 *
 * @param {{ disabled?: boolean }} props - Whether every box is disabled
 * @returns {any} The checkboxes
 */
const States = ({ disabled = false }) =>
  html`<div class="row">
    <label class="check">
      <input type="checkbox" disabled=${disabled} />
      <span>Unchecked</span>
    </label>
    <label class="check">
      <input type="checkbox" checked=${true} disabled=${disabled} />
      <span>Checked</span>
    </label>
    <label class="check">
      <input type="checkbox" indeterminate=${true} disabled=${disabled} />
      <span>Some picked</span>
    </label>
  </div>`;

/** @type {Meta<typeof States>} */
export default {
  title: 'Forms/Checkbox',
  component: States,
};

/** @type {StoryObj<typeof States>} */
export const Enabled = {};

/** @type {StoryObj<typeof States>} */
export const Disabled = { args: { disabled: true } };

/**
 * The focus ring a keyboard user sees.
 *
 * @type {StoryObj<typeof States>}
 */
export const Focused = {
  play: async ({ canvasElement }) => {
    const checked = canvasElement.querySelectorAll('input')[1];

    await userEvent.tab();
    await userEvent.tab();
    await expect(checked).toHaveFocus();
  },
};

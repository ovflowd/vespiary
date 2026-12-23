import { expect, spyOn, userEvent } from 'storybook/test';

import { dateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { Ago, CopyTime } from '../exact-time.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const at = Date.now() - 180_000;

/** @type {Meta<typeof Ago>} */
export default {
  title: 'Data/ExactTime',
  component: Ago,
  subcomponents: { CopyTime },
  args: { at },
};

/** @type {StoryObj<typeof Ago>} */
export const InARow = {
  play: async ({ canvas }) => {
    const time = canvas.getByText('3 minutes ago');
    await expect(time).not.toHaveAttribute('tabindex');
  },
};

/** @type {StoryObj<typeof Ago>} */
export const InDetails = {
  render: () =>
    html`<p class="time-line">${dateTime(at)} <${CopyTime} at=${at} /></p>`,
  play: async ({ canvas }) => {
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: /Copy the time/ })
      );
      await expect(copy).toHaveBeenCalledWith(new Date(at).toISOString());
    } finally {
      copy.mockRestore();
    }
  },
};

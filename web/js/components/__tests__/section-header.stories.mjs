import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { SectionHeader } from '../ui/section-header.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The right edge of an element.
 *
 * @param {Element | null} element - The element
 * @returns {number} Its right edge in pixels
 */
const rightOf = element => element?.getBoundingClientRect().right ?? 0;

/** @type {Meta<typeof SectionHeader>} */
export default {
  title: 'Layout/SectionHeader',
  component: SectionHeader,
  render: args =>
    html`<${SectionHeader} ...${args}>
      <button type="button" class="primary">
        <${Icon} name="plus" />Add remote
      </button>
    <//>`,
};

/**
 * What the section is for on the left, its action on the right.
 *
 * @type {StoryObj<typeof SectionHeader>}
 */
export const WithDescription = {
  args: {
    description:
      'SFTP servers, SCP servers and Samba shares to import folders from.',
  },
  play: async ({ canvasElement }) => {
    const header = canvasElement.querySelector('.section-header');
    const button = canvasElement.querySelector('button');
    await expect(Math.round(rightOf(button))).toBe(Math.round(rightOf(header)));
  },
};

/**
 * Without a description the action still sits on the right.
 *
 * @type {StoryObj<typeof SectionHeader>}
 */
export const ActionOnly = {
  play: async ({ canvasElement }) => {
    const header = canvasElement.querySelector('.section-header');
    const button = canvasElement.querySelector('button');
    await expect(Math.round(rightOf(button))).toBe(Math.round(rightOf(header)));
  },
};

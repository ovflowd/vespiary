import { html } from '../../lib/html.mjs';
import { PageHeader } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof PageHeader>} */
export default {
  title: 'Layout/PageHeader',
  component: PageHeader,
  args: { title: 'Queue' },
};

/** @type {StoryObj<typeof PageHeader>} */
export const TitleOnly = {};

/** @type {StoryObj<typeof PageHeader>} */
export const WithDescription = {
  args: {
    description: 'Jobs waiting for a node, the ones running, and the history.',
  },
};

/** @type {StoryObj<typeof PageHeader>} */
export const WithActions = {
  render: args =>
    html`<${PageHeader} ...${args}>
      <button type="button">Refresh</button>
      <button type="button" class="primary">Queue a job</button>
    <//>`,
  args: { description: 'Jobs waiting for a node.' },
};

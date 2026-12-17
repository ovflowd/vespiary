import { html } from '../../lib/html.mjs';
import { Card, Empty } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Empty>} */
export default {
  title: 'Feedback/Empty',
  component: Empty,
  args: { title: 'No requests yet' },
};

/** @type {StoryObj<typeof Empty>} */
export const TitleOnly = {};

/** @type {StoryObj<typeof Empty>} */
export const WithExplanation = {
  render: args =>
    html`<${Empty} ...${args}>
      <p>Requests appear when someone asks the orchestrator from chat.</p>
    <//>`,
};

/** @type {StoryObj<typeof Empty>} */
export const InACard = {
  render: args => html`<${Card} title="Requests"><${Empty} ...${args} /><//>`,
};

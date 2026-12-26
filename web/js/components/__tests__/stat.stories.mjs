import { html } from '../../lib/html.mjs';
import { StatGrid } from '../stat-grid.mjs';
import { Stat } from '../ui/stat.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Stat>} */
export default {
  title: 'Data/Stat',
  component: Stat,
  subcomponents: { StatGrid },
  args: { label: 'Queued', value: 12 },
};

/** @type {StoryObj<typeof Stat>} */
export const Plain = {};

/** @type {StoryObj<typeof Stat>} */
export const Linked = { args: { label: 'Failed', value: 3, href: '#/queue' } };

/** @type {StoryObj<typeof Stat>} */
export const WithHint = {
  args: { label: 'Tokens today', value: '1.2M', hint: '$4.10' },
};

/** @type {StoryObj<typeof Stat>} */
export const Grid = {
  render: () =>
    html`<${StatGrid}>
      <${Stat} label="Running" value=${4} href="#/queue?state=running" />
      <${Stat} label="Queued" value=${12} href="#/queue" />
      <${Stat} label="Parked" value=${0} href="#/queue?state=parked" />
      <${Stat} label="Tokens" value="3.4M" hint="$12.80" />
    <//>`,
};

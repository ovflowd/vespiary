import { html } from '../../lib/html.mjs';
import { Meter } from '../ui/meter.mjs';
import { ShareBar } from '../ui/share-bar.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Meter>} */
export default {
  title: 'Data/Meter',
  component: Meter,
  subcomponents: { ShareBar },
  args: { label: 'CPU (8 cores)', value: 42 },
};

/** @type {StoryObj<typeof Meter>} */
export const Normal = {};

/** @type {StoryObj<typeof Meter>} */
export const High = { args: { label: 'Disk (/)', value: 96 } };

/** @type {StoryObj<typeof Meter>} */
export const Unknown = { args: { label: 'Temperature', value: null } };

/** @type {StoryObj<typeof Meter>} */
export const WithDetail = {
  args: { label: 'Memory', value: 61, detail: '9.8 of 16 GiB' },
};

/** @type {StoryObj<typeof Meter>} */
export const Shares = {
  render: () =>
    html`<div class="stack">
      <${ShareBar} label="Share of claude-opus" value=${72} />
      <${ShareBar} label="Share of gpt-codex" value=${100} />
      <${ShareBar} label="Share of local models" value=${0} />
    </div>`,
};

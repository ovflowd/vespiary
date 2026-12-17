import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { TabPanel, Tabs } from '../tabs.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const TABS = [
  { id: 'output', label: 'Output' },
  { id: 'stderr', label: 'Stderr' },
  { id: 'result', label: 'Result' },
];

/**
 * Tabs that switch their panel.
 *
 * @param {{ value: string }} props - The tab selected at first
 * @returns {any} The tabs and the panel
 */
const Switching = ({ value }) => {
  const [tab, setTab] = useState(value);

  return html`<${Tabs}
      label="Job files"
      tabs=${TABS}
      value=${tab}
      onChange=${setTab}
    />
    <${TabPanel} id=${tab}><p>The ${tab} of the job.</p><//>`;
};

/** @type {Meta<typeof Tabs>} */
export default {
  title: 'Navigation/Tabs',
  component: Tabs,
  subcomponents: { TabPanel },
  args: { value: 'output' },
  render: args => html`<${Switching} value=${args.value} />`,
};

/** @type {StoryObj<typeof Tabs>} */
export const FirstSelected = {};

/** @type {StoryObj<typeof Tabs>} */
export const LastSelected = { args: { value: 'result' } };

/** @type {StoryObj<typeof Tabs>} */
export const KeyboardMoves = {
  play: async ({ canvasElement }) => {
    const selected = /** @type {HTMLElement | null} */ (
      canvasElement.querySelector('[role="tab"][aria-selected="true"]')
    );
    selected?.focus();
    selected?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
    );
  },
};

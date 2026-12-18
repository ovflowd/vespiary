import { useState } from 'preact/hooks';
import { expect, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { TabBar, TabLabel } from '../tab-bar.mjs';
import { TabPanel } from '../tabs.mjs';
import { Badge, StateBadge } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** Orchestrators in each state their tab can name. */
const FLEET = [
  { id: 'main', badge: html`<${StateBadge} state="working" />` },
  { id: 'east', badge: html`<${Badge} tone="warn">usage limit<//>` },
  { id: 'night', badge: html`<${StateBadge} state="stopped" />` },
  { id: 'west', badge: html`<${StateBadge} state="needs_login" />` },
  { id: 'north', badge: html`<${StateBadge} state="needs_setup" />` },
  { id: 'south', badge: html`<${Badge} tone="warn">disabled<//>` },
  { id: 'failing-one', badge: html`<${StateBadge} state="failed" />` },
];

/**
 * Tabs named with a state, the action at the end of their row, and the
 * panel of the selected one.
 *
 * @param {{ value: string, count: number }} props - The tab selected at
 * first, and how many tabs there are
 * @returns {any} The tab bar and the panel
 */
const Fleet = ({ value, count }) => {
  const [tab, setTab] = useState(value);
  const tabs = FLEET.slice(0, count).map(item => ({
    id: item.id,
    label: html`<${TabLabel} name=${item.id}>${item.badge}<//>`,
  }));

  return html`<${TabBar}
      label="Orchestrators"
      tabs=${tabs}
      value=${tab}
      onChange=${setTab}
      action=${{ label: 'Add orchestrator', icon: 'plus', onClick: () => {} }}
    />
    <${TabPanel} id=${tab}><p>Everything about ${tab}.</p><//>`;
};

/** @type {Meta<typeof TabBar>} */
export default {
  title: 'Navigation/TabBar',
  component: TabBar,
  subcomponents: { TabLabel },
  args: { value: 'east' },
  render: args => html`<${Fleet} value=${args.value} count=${3} />`,
};

/** @type {StoryObj<typeof TabBar>} */
export const WithStates = {};

/** @type {StoryObj<typeof TabBar>} */
export const OneTab = {
  args: { value: 'main' },
  render: args => html`<${Fleet} value=${args.value} count=${1} />`,
};

/**
 * More tabs than fit, the last one selected: the row scrolls it into view
 * and the action stays at the end.
 *
 * @type {StoryObj<typeof TabBar>}
 */
export const SelectedOutOfView = {
  args: { value: 'failing-one' },
  render: args =>
    html`<div style="max-width: 22rem">
      <${Fleet} value=${args.value} count=${FLEET.length} />
    </div>`,
  play: async ({ canvasElement }) => {
    const list = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tablist"]')
    );
    const selected = /** @type {HTMLElement} */ (
      list.querySelector('[aria-selected="true"]')
    );
    await waitFor(() => {
      expect(list.scrollLeft).toBeGreaterThan(0);
      const shown = list.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      expect(tab.left).toBeGreaterThanOrEqual(shown.left - 1);
      // Whole when it fits; a tab wider than the row shows from its start.
      if (tab.width <= shown.width) {
        expect(tab.right).toBeLessThanOrEqual(shown.right + 1);
      }
    });
  },
};

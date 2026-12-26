import { useState } from 'preact/hooks';
import { expect, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { TabBar, TabLabel } from '../tab-bar.mjs';
import { TabPanel } from '../tabs.mjs';
import { Badge } from '../ui/badge.mjs';
import { Card } from '../ui/card.mjs';
import { StateBadge } from '../ui/state-badge.mjs';
import layout from './story-layout.module.css';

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
    html`<div class=${layout.tabBarFrame}>
      <${Fleet} value=${args.value} count=${FLEET.length} />
    </div>`,
  play: async ({ canvasElement }) => {
    const list = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tablist"]')
    );
    const selected = /** @type {HTMLElement} */ (
      list.querySelector('[aria-selected="true"]')
    );
    const fade =
      2 *
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    await waitFor(() => {
      expect(list.scrollLeft).toBeGreaterThan(0);
      // Scrolled past the first tabs: that end fades out.
      expect(list.dataset.more).toMatch(/\bstart\b/);
      const more = list.dataset.more ?? '';
      const shown = list.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      // Clear of a faded end, so its name and underline stay whole.
      const left = shown.left + (more.includes('start') ? fade : 0);
      const right = shown.right - (more.includes('end') ? fade : 0);
      expect(tab.left).toBeGreaterThanOrEqual(left - 1);
      // Whole when it fits; a tab wider than the row shows from its start.
      if (tab.width <= right - left) {
        expect(tab.right).toBeLessThanOrEqual(right + 1);
      }
    });
  },
};

/**
 * A tab in the middle of a row that scrolls both ways: it stays clear of
 * both faded ends.
 *
 * @type {StoryObj<typeof TabBar>}
 */
export const SelectedMidRow = {
  ...SelectedOutOfView,
  args: { value: 'west' },
  play: async context => {
    const list = /** @type {HTMLElement} */ (
      context.canvasElement.querySelector('[role="tablist"]')
    );
    await waitFor(() => expect(list.dataset.more).toBe('start end'));
    await SelectedOutOfView.play?.(context);
  },
};

/**
 * Settings → Providers: tabs in a card, all of them fitting on a desktop.
 * No end fades then, and when the row does scroll the fade is a mask, so
 * the card's surface shows through instead of bands of the page colour.
 *
 * @type {StoryObj<typeof TabBar>}
 */
export const InCard = {
  args: { value: 'main' },
  render: args =>
    html`<${Card} title="Providers">
      <${Fleet} value=${args.value} count=${FLEET.length} />
    <//>`,
  play: async ({ canvasElement }) => {
    const list = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tablist"]')
    );
    await expect(getComputedStyle(list).backgroundImage).toBe('none');
    await waitFor(() => {
      const scrolls = list.scrollWidth > list.clientWidth + 1;
      expect(list.dataset.more).toBe(scrolls ? 'end' : undefined);
    });
  },
};

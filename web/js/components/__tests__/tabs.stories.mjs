import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { queueViews } from '../../lib/merge-queue.mjs';
import { integrationTabs } from '../../pages/integrations/navigation.mjs';
import { SECTIONS } from '../../pages/integrations/sections.mjs';
import { TabPanel, Tabs } from '../tabs.mjs';
import layout from './story-layout.module.css';

/** @import { VNode } from 'preact' */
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

/**
 * The selected tab, focused from the keyboard: its ring is drawn inside it,
 * whole, where the sideways-scrolling list cannot clip it to two bars.
 *
 * @type {StoryObj<typeof Tabs>}
 */
export const FocusedFromKeyboard = {
  args: { value: 'stderr' },
  play: async ({ canvasElement }) => {
    await userEvent.tab();
    const selected = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tab"][aria-selected="true"]')
    );
    await expect(selected).toHaveFocus();
    await expect(selected.matches(':focus-visible')).toBe(true);
    const style = getComputedStyle(selected);
    await expect(style.boxShadow).toMatch(/inset/);
    await expect(Number.parseFloat(style.outlineOffset)).toBeLessThan(0);
  },
};

/**
 * The default scrollable variant with a long list of sections.
 *
 * @type {StoryObj<typeof Tabs>}
 */
export const IntegrationsSections = {
  render: () =>
    html`<${Tabs}
        label="Integrations"
        tabs=${SECTIONS}
        value="runners"
        onChange=${() => {}}
      />
      <${TabPanel} id="runners"><p>The runner pools.</p><//>`,
  play: async ({ canvasElement }) => {
    const list = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tablist"]')
    );
    await expect(
      list.querySelector('[role="tab"][aria-selected="true"]')
    ).toHaveTextContent('Runners');
    await expect(list.querySelectorAll('[role="tab"]')).toHaveLength(
      SECTIONS.length
    );
    await expect(getComputedStyle(list).overflowX).toBe('auto');
    await expect(list.getBoundingClientRect().height).toBeLessThan(60);
  },
};

/**
 * Tabs that fit have no fade at either end; tabs that do not fade out only
 * at the end they scroll past, into whatever is behind them.
 *
 * @type {StoryObj<typeof Tabs>}
 */
export const FadesOnlyWhenScrolling = {
  render: () =>
    html`<${Switching} value="output" />
      <div class=${layout.tabsFrame}>
        <${Tabs}
          label="Integrations"
          tabs=${SECTIONS}
          value=${SECTIONS[0].id}
          onChange=${() => {}}
        />
      </div>
      <${TabPanel} id=${SECTIONS[0].id}><p>The first section.</p><//>`,
  play: async ({ canvasElement }) => {
    const [fits, scrolls] = /** @type {HTMLElement[]} */ ([
      ...canvasElement.querySelectorAll('[role="tablist"]'),
    ]);
    await waitFor(() => expect(scrolls?.dataset.more).toBe('end'));
    await expect(fits?.dataset.more).toBeUndefined();
    await expect(
      getComputedStyle(/** @type {HTMLElement} */ (fits)).maskImage
    ).toBe('none');
    await expect(
      getComputedStyle(/** @type {HTMLElement} */ (scrolls)).maskImage
    ).toMatch(/gradient/);

    /** @type {HTMLElement} */ (scrolls).scrollLeft = 10_000;
    await waitFor(() => expect(scrolls?.dataset.more).toBe('start'));
  },
};

/**
 * Integrations navigation with live selection and status badges.
 * @returns {VNode} Markup for “Integrations”.
 */
function IntegrationNavigation() {
  const [tab, select] = useState('agents');
  return html`<${Tabs}
      primary
      label="Integrations"
      value=${tab}
      tabs=${integrationTabs({ agent: 3, git: 1, chat: 2 }, true)}
      onChange=${select}
    />
    <${TabPanel} id=${tab}
      >${SECTIONS.find(section => section.id === tab)?.label}<//
    >`;
}

/** @type {StoryObj<typeof Tabs>} */
export const AttentionBadges = {
  render: () => html`<${IntegrationNavigation} />`,
  play: async ({ canvas }) => {
    const selected = canvas.getByRole('tab', { selected: true });
    await expect(selected).toHaveTextContent('Agents3');
    selected.focus();
    await userEvent.keyboard('{End}');
    await waitFor(() =>
      expect(canvas.getByRole('tab', { selected: true })).toHaveFocus()
    );
    await expect(canvas.getByRole('tabpanel')).toHaveTextContent('Marketplace');
  },
};

/** @type {StoryObj<typeof Tabs>} */
export const NarrowNavigation = {
  render: () =>
    html`<div class="row filters">
      <div class="field"><${IntegrationNavigation} /></div>
    </div>`,
  play: async ({ canvas }) => {
    const more = await canvas.findByRole('combobox', {
      name: 'More Integrations',
    });
    await userEvent.selectOptions(more, 'chat');
    await waitFor(() =>
      expect(canvas.getByRole('tab', { selected: true })).toHaveTextContent(
        'Chat2'
      )
    );
    await expect(canvas.getByRole('tabpanel')).toHaveTextContent('Chat');
  },
};

/**
 * Queue views with their icons and counts.
 * @returns {VNode} Markup for “Queue views”.
 */
const QueueViews = () => {
  const [value, select] = useState('active');
  const lanes = [{ entries: [{ state: 'waiting' }] }];
  return html`<${Tabs}
      label="Queue views"
      value=${value}
      tabs=${queueViews({ queued: 12, running: 4 }, lanes, true)}
      onChange=${select}
    />
    <${TabPanel} id=${value}>${value}<//>`;
};

/** @type {StoryObj<typeof Tabs>} */
export const IconsAndCounts = {
  render: () => html`<${QueueViews} />`,
  play: async ({ canvas }) => {
    const merge = canvas.getByRole('tab', { name: /Merge queue/ });
    await expect(merge).toHaveTextContent('Merge queue1');
    await expect(merge.querySelector('svg.icon path')).toBeInTheDocument();
    const { width } = merge.getBoundingClientRect();
    await userEvent.click(merge);
    await expect(merge).toHaveAttribute('aria-selected', 'true');
    await expect(merge.getBoundingClientRect().width).toBe(width);
  },
};

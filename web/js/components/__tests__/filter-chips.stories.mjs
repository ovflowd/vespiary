import { useState } from 'preact/hooks';
import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { FilterChips } from '../filter-chips.mjs';
import { IntegrationIcon } from '../integration-icon.mjs';
import { Spinner } from '../ui/spinner.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { FilterChip } from '../filter-chips.mjs' */

/**
 * A count after a chip's name.
 *
 * @param {number} value - The count
 * @returns {any} The detail
 */
const count = value => html`<span class="chip-count">${value}</span>`;

/** Fictional accounts: one listed, one still listing, one that failed. */
const SOURCES = /** @type {FilterChip[]} */ ([
  { value: 'all', label: 'All', detail: count(12) },
  {
    value: 'acme',
    label: 'acme',
    icon: html`<${IntegrationIcon} kind="github" />`,
    detail: count(9),
  },
  {
    value: 'ops',
    label: 'ops',
    icon: html`<${IntegrationIcon} kind="gitlab" />`,
    detail: html`<${Spinner} /><span class="sr-only">, loading</span>`,
  },
  {
    value: 'home',
    label: 'home',
    icon: html`<${IntegrationIcon} kind="gitea" />`,
    detail: html`<span class="sr-only">, failed</span>`,
    danger: true,
  },
  { value: 'remotes', label: 'File remotes', detail: count(3) },
]);

/**
 * Chips that switch as they are pressed.
 *
 * @param {{ value: string, chips: FilterChip[] }} props - The chip pressed at
 * first, and the chips
 * @returns {any} The chips
 */
const Switching = ({ value, chips }) => {
  const [chip, setChip] = useState(value);

  return html`<${FilterChips}
    label="Sources"
    value=${chip}
    onChange=${setChip}
    chips=${chips}
  />`;
};

/** @type {Meta<typeof FilterChips>} */
export default {
  title: 'Navigation/FilterChips',
  component: FilterChips,
  args: {
    value: 'all',
    chips: [
      { value: 'all', label: 'All' },
      { value: 'open', label: 'Open' },
      { value: 'closed', label: 'Closed' },
    ],
  },
  render: args =>
    html`<${Switching} value=${args.value} chips=${args.chips} />`,
};

/** @type {StoryObj<typeof FilterChips>} */
export const Plain = {};

/**
 * Sources with their icons and counts, one still loading and one failed.
 *
 * @type {StoryObj<typeof FilterChips>}
 */
export const Sources = { args: { chips: SOURCES, value: 'acme' } };

/** @type {StoryObj<typeof FilterChips>} */
export const PressingSwitches = {
  args: { chips: SOURCES },
  play: async ({ canvasElement }) => {
    const chips = [...canvasElement.querySelectorAll('button')];
    await userEvent.click(/** @type {HTMLElement} */ (chips[4]));
    await expect(chips[4]?.getAttribute('aria-pressed')).toBe('true');
    await expect(chips[0]?.getAttribute('aria-pressed')).toBe('false');
  },
};

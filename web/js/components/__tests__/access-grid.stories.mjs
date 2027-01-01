import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { AccessGrid } from '../access-grid.mjs';
import { switchesFor } from './access-fixtures.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The grid with a state of its own.
 *
 * @param {{ role: string, start?: string[] }} props - Whose switches there
 * are, and those on at first
 * @returns {unknown} The grid
 */
const Grid = ({ role, start }) => {
  const { rows, held, owner, defaults } = switchesFor(role);
  const [value, setValue] = useState(start ?? defaults);

  return html`<${AccessGrid}
    rows=${rows}
    offered=${held}
    value=${value}
    owner=${owner}
    onChange=${setValue}
  />`;
};

/**
 * @param {HTMLElement} root - The story
 * @param {string} name - A switch, such as `Jobs: Read`
 * @returns {HTMLElement} It
 */
const toggle = (root, name) => within(root).getByRole('switch', { name });

/** @type {Meta<typeof AccessGrid>} */
export default {
  title: 'Security/AccessGrid',
  component: AccessGrid,
};

/** @type {StoryObj<typeof AccessGrid>} */
export const NewToken = {
  render: () => html`<${Grid} role="owner" />`,
  play: async ({ canvasElement: root }) => {
    await expect(toggle(root, 'Jobs: Read')).toBeChecked();
    await expect(toggle(root, 'Jobs: Write')).not.toBeChecked();
    await expect(toggle(root, 'Audit log: Read')).not.toBeChecked();
    await expect(toggle(root, 'Audit log: Read')).toHaveAccessibleDescription(
      'Who did what · every project'
    );
    await expect(
      within(root).queryByRole('switch', { name: 'Activity: Write' })
    ).toBeNull();
    await expect(root).toHaveTextContent(
      'Owner-only pages need the first switch.'
    );
  },
};

/** @type {StoryObj<typeof AccessGrid>} */
export const WhatComesWithASwitch = {
  render: () => html`<${Grid} role="owner" />`,
  play: async ({ canvasElement: root }) => {
    await userEvent.click(toggle(root, 'Landings: Write'));
    for (const name of ['Approvals', 'Jobs']) {
      await expect(toggle(root, `${name}: Write`)).toBeChecked();
      await expect(toggle(root, `${name}: Read`)).toBeDisabled();
    }
    await expect(toggle(root, 'Merge queue: Read')).toBeChecked();
    await expect(toggle(root, 'Merge queue: Read')).toBeDisabled();

    // What needs the one turned off goes with it.
    await userEvent.click(toggle(root, 'Approvals: Write'));
    await expect(toggle(root, 'Landings: Write')).not.toBeChecked();
    await expect(toggle(root, 'Approvals: Read')).toBeEnabled();
    await expect(toggle(root, 'Jobs: Write')).toBeChecked();

    // A read stays once nothing holds it on, and can then be turned off.
    await userEvent.click(toggle(root, 'Jobs: Write'));
    await expect(toggle(root, 'Merge queue: Read')).toBeEnabled();
    await userEvent.click(toggle(root, 'Merge queue: Read'));
    await expect(toggle(root, 'Merge queue: Read')).not.toBeChecked();
  },
};

/** @type {StoryObj<typeof AccessGrid>} */
export const EverythingAnOwnerCanDo = {
  render: () => html`<${Grid} role="owner" />`,
  play: async ({ canvasElement: root }) => {
    const owner = toggle(root, 'Everything an owner can do');
    await userEvent.click(toggle(root, 'Queue: Write'));
    await userEvent.click(owner);
    const others = within(root)
      .getAllByRole('switch')
      .filter(item => item !== owner);
    for (const item of others) {
      await expect(item).toBeChecked();
      await expect(item).toBeDisabled();
    }
    await userEvent.click(owner);
    await expect(toggle(root, 'Queue: Write')).toBeChecked();
    await expect(toggle(root, 'Delete projects: Write')).not.toBeChecked();
    await userEvent.click(owner);
  },
};

/**
 * Rows a person cannot use are not there.
 *
 * @type {StoryObj<typeof AccessGrid>}
 */
export const OneWhoOnlyLooks = {
  render: () => html`<${Grid} role="read" />`,
  play: async ({ canvasElement: root }) => {
    await expect(
      within(root).queryByRole('switch', {
        name: 'Everything an owner can do',
      })
    ).toBeNull();
    await expect(
      within(root).queryByRole('switch', { name: /: Write$/ })
    ).toBeNull();
    await expect(within(root).queryByText('Careful')).toBeNull();
    await expect(within(root).queryByText('Write')).toBeNull();
  },
};

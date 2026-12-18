import { expect, userEvent, within } from 'storybook/test';

import { Disclosure } from '../disclosure.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Disclosure>} */
export default {
  title: 'Actions/Disclosure',
  component: Disclosure,
  args: {
    label: 'Raw details',
    icon: 'info',
    children: 'Requested by a project owner.',
  },
};

/** @type {StoryObj<typeof Disclosure>} */
export const Closed = {};

/** @type {StoryObj<typeof Disclosure>} */
export const Open = { args: { open: true } };

/** @type {StoryObj<typeof Disclosure>} */
export const KeyboardFocus = {
  play: async ({ canvasElement }) => {
    const summary = canvasElement.querySelector('summary');
    await userEvent.tab();
    await expect(summary).toHaveFocus();
    await expect(summary?.matches(':focus-visible')).toBe(true);
  },
};

/** @type {StoryObj<typeof Disclosure>} */
export const Command = {
  args: {
    label: 'Run the login command by hand instead',
    icon: 'terminal',
    command: 'codex login',
    open: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('codex login', { selector: '.disclosure-body > code' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy command' })
    ).toBeVisible();
  },
};

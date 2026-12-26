import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Disclosure } from '../disclosure.mjs';
import layout from './story-layout.module.css';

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

/** @type {StoryObj<typeof Disclosure>} */
export const ShortLabelClosed = {
  args: {
    card: true,
    class: 'break-anywhere',
    icon: undefined,
    label: 'Prompt',
    preview: 'LongUnbrokenPrompt'.repeat(100),
  },
  play: async ({ canvasElement, args }) => {
    const summary = canvasElement.querySelector('summary');
    const label = canvasElement.querySelector('.disclosure-label');
    const preview = canvasElement.querySelector('.disclosure-preview');
    const card = canvasElement.querySelector('details');
    if (!summary || !label || !preview || !card) {
      throw new Error('Expected a disclosure card with a preview');
    }

    const range = document.createRange();
    range.selectNodeContents(label);
    const lines = range.getClientRects();
    if (args.label === 'Prompt') {
      await expect(lines).toHaveLength(1);
    } else {
      await expect(lines.length).toBeGreaterThan(1);
    }
    for (const element of [label, summary, card]) {
      await expect(element.scrollWidth).toBeLessThanOrEqual(
        element.clientWidth
      );
    }
    if (args.open) {
      await expect(preview).not.toBeVisible();
    } else {
      await expect(getComputedStyle(preview).whiteSpace).toBe('nowrap');
      await expect(getComputedStyle(preview).textOverflow).toBe('ellipsis');
      await expect(preview.scrollWidth).toBeGreaterThan(preview.clientWidth);
    }
  },
};

/** @type {StoryObj<typeof Disclosure>} */
export const ShortLabelOpen = {
  ...ShortLabelClosed,
  args: { ...ShortLabelClosed.args, open: true },
};

/** @type {StoryObj<typeof Disclosure>} */
export const LongLabelClosed = {
  ...ShortLabelClosed,
  args: {
    ...ShortLabelClosed.args,
    label: 'Review the project prompt and its full instructions '
      .repeat(8)
      .trim(),
  },
};

/** @type {StoryObj<typeof Disclosure>} */
export const LongLabelOpen = {
  ...LongLabelClosed,
  args: { ...LongLabelClosed.args, open: true },
};

/** @type {StoryObj<typeof Disclosure>} */
export const LongPathLabel = {
  args: {
    icon: undefined,
    label:
      'web/js/components/__tests__/a-very-long-story-file-name.stories.mjs:54',
  },
  decorators: [
    story => html`<div class=${layout.disclosureFrame}>${story()}</div>`,
  ],
  play: async ({ canvasElement }) => {
    const box = /** @type {HTMLElement} */ (
      canvasElement.querySelector('details')
    );
    await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
  },
};

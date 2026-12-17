import { expect, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ConfirmHost, confirmAction } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ConfirmOptions } from '../../types.d.ts' */

/**
 * Opens a confirmation as the story renders; the next story's request answers
 * it.
 *
 * @param {ConfirmOptions} options - What to ask
 * @returns {void}
 */
const ask = options => {
  void confirmAction(options);
};

/**
 * Waits for the modal to open: it opens in an effect after the render, and
 * axe would otherwise check a closed, hidden dialog.
 *
 * @param {{ canvasElement: HTMLElement }} context - The story's root
 * @returns {Promise<void>} Settles once the dialog is open
 */
const opened = async ({ canvasElement }) => {
  await waitFor(() =>
    expect(canvasElement.querySelector('dialog')?.open).toBe(true)
  );
};

/** @type {Meta<typeof ConfirmHost>} */
export default {
  title: 'Overlays/ConfirmHost',
  component: ConfirmHost,
  render: () => html`<${ConfirmHost} />`,
  play: opened,
};

/** @type {StoryObj<typeof ConfirmHost>} */
export const Confirm = {
  beforeEach: () =>
    ask({
      title: 'Park this job?',
      body: 'It stays in the queue but no node picks it up.',
      confirmLabel: 'Park',
    }),
};

/** @type {StoryObj<typeof ConfirmHost>} */
export const Danger = {
  beforeEach: () =>
    ask({
      title: 'Remove the passkey laptop?',
      body: 'Its sessions end now.',
      confirmLabel: 'Remove',
      danger: true,
    }),
};

/** @type {StoryObj<typeof ConfirmHost>} */
export const Typed = {
  beforeEach: () =>
    ask({
      title: 'Delete 340 finished jobs?',
      body: 'Their logs and results go too.',
      confirmLabel: 'Delete',
      danger: true,
      typed: 'delete 340',
    }),
};

import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ConfirmPopover } from '../confirm-popover.mjs';
import { ConfirmHost, confirmAction } from '../dialog.mjs';
import { opened } from './opened.mjs';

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

/** @type {Meta<typeof ConfirmHost>} */
export default {
  title: 'Overlays/ConfirmHost',
  component: ConfirmHost,
  subcomponents: { ConfirmPopover },
  render: () => html`<${ConfirmHost} />`,
  play: opened,
};

/** @type {StoryObj<typeof ConfirmHost>} */
export const Confirm = {
  render: () =>
    html`<button
        type="button"
        onClick=${() => ask({ title: 'Restart this orchestrator?', confirmLabel: 'Restart' })}
      >
        Restart orchestrator</button
      ><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole('button', {
      name: 'Restart orchestrator',
    });
    await userEvent.click(trigger);
    const question = await canvas.findByRole('dialog', {
      name: 'Restart this orchestrator?',
    });
    await expect(question.matches(':popover-open')).toBe(true);
    await expect(canvas.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await expect(trigger).toHaveFocus();
    await userEvent.click(trigger);
  },
};

/** @type {StoryObj<typeof ConfirmHost>} */
export const Danger = {
  play: async context => {
    await opened(context);
    const dialog = await context.canvas.findByRole('alertdialog', {
      name: 'Remove the passkey laptop?',
    });
    await expect(dialog).toHaveAccessibleDescription('Its sessions end now.');
    await expect(
      context.canvas.getByRole('button', { name: 'Cancel' })
    ).toHaveFocus();
  },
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
  play: async context => {
    await opened(context);
    await expect(context.canvas.getByRole('textbox')).toHaveFocus();
  },
  beforeEach: () =>
    ask({
      title: 'Delete 340 finished jobs?',
      body: 'Their logs and results go too.',
      confirmLabel: 'Delete',
      danger: true,
      typed: 'delete 340',
    }),
};

/**
 * A request that replaces one half typed starts with its field empty.
 *
 * @type {StoryObj<typeof ConfirmHost>}
 */
export const TypedReplaced = {
  beforeEach: () =>
    ask({
      title: 'Delete 340 finished jobs?',
      confirmLabel: 'Delete',
      danger: true,
      typed: 'delete 340',
    }),
  play: async context => {
    await opened(context);
    const field = () =>
      /** @type {HTMLInputElement} */ (
        context.canvasElement.querySelector('dialog input')
      );
    await userEvent.type(field(), 'delete 340');
    ask({
      title: 'Delete 12 finished jobs?',
      confirmLabel: 'Delete',
      danger: true,
      typed: 'delete 12',
    });
    await waitFor(() =>
      expect(
        context.canvasElement.querySelector('dialog h2')?.textContent
      ).toBe('Delete 12 finished jobs?')
    );
    await expect(field().value).toBe('');
  },
};

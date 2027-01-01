import { expect, fn, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import {
  ConfirmHost,
  confirmAction,
  DialogActions,
  Modal,
} from '../dialog.mjs';
import { Toasts } from '../toasts.mjs';
import { notificationCanvas } from './notification-canvas.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { Toast } from '../../types.d.ts' */

/**
 * Puts toasts on screen for a story, and takes them off after it.
 *
 * @param {Toast[]} list - The toasts
 * @returns {() => void} Clears them
 */
const show = list => {
  toasts.value = list;

  return () => {
    toasts.value = [];
  };
};

/** @type {Meta<typeof Toasts>} */
export default {
  beforeEach: notificationCanvas,
  title: 'Feedback/Toasts',
  component: Toasts,
  parameters: { layout: 'fullscreen' },
};

/** @type {StoryObj<typeof Toasts>} */
export const Kinds = {
  beforeEach: () =>
    show([
      { id: 1, kind: 'info', text: 'Checking for updates…' },
      { id: 2, kind: 'ok', text: 'Job queued again.' },
      { id: 3, kind: 'danger', text: 'The daemon did not answer.' },
    ]),
};

/** @type {StoryObj<typeof Toasts>} */
export const Short = {
  beforeEach: () => show([{ id: 1, kind: 'ok', text: 'Saved.' }]),
};

/** @type {StoryObj<typeof Toasts>} */
export const Wrapping = {
  beforeEach: () =>
    show([
      {
        id: 1,
        kind: 'ok',
        text: 'Alex added. Send them a link code so they can prove their chat account is theirs.',
      },
      {
        id: 2,
        kind: 'danger',
        text: 'Could not read /srv/vespiary/projects/billing-api/.vespiary/write-backs/2026-12-18T09-41-07Z.json: permission denied for the daemon user.',
      },
    ]),
};

/** @type {StoryObj<typeof Toasts>} */
export const None = { beforeEach: () => show([]) };

const undo = fn();

/** A dialog covers the page, so its toasts show and take clicks on top of it.
 * @type {StoryObj<typeof Toasts>} */
export const OverDialog = {
  beforeEach: () =>
    show([{ id: 1, kind: 'ok', text: '3 notifications marked read.', undo }]),
  render: () =>
    html`<${Modal} open title="Notifications" onClose=${() => {}}
        ><p>Nothing needs your attention.</p><//
      ><${Toasts} /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', { name: 'Undo' });
    /**
     * Whether a click at the button reaches it.
     * @returns {boolean} Whether a click at the button reaches it.
     */
    const reachable = () => {
      const { x, y, width, height } = button.getBoundingClientRect();
      const top = document.elementFromPoint(x + width / 2, y + height / 2);
      return top === button;
    };
    await waitFor(() => expect(reachable()).toBe(true));

    void confirmAction({ title: 'Discard?' });
    await canvas.findByRole('dialog', { name: 'Discard?' });
    await waitFor(() => expect(reachable()).toBe(true));
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(reachable()).toBe(true));
    await userEvent.click(button);
    await expect(undo).toHaveBeenCalledOnce();
  },
};

/** A toast leaves the buttons of a dialog that fills a phone free.
 * @type {StoryObj<typeof Toasts>} */
export const OverAFullDialog = {
  beforeEach: () => show([{ id: 1, kind: 'ok', text: 'Token removed.' }]),
  render: () =>
    html`<${Modal} open title="Edit web" onClose=${() => {}}
        ><div style="height: 100vh">The project's settings.</div>
        <${DialogActions} onCancel=${() => {}} label="Save" /><//
      ><${Toasts} />`,
  play: async ({ canvas }) => {
    const save = canvas.getByRole('button', { name: 'Save' });
    save.scrollIntoView({ block: 'end' });
    const message = canvas.getByRole('listitem');
    await waitFor(() => expect(message.closest('dialog')).not.toBeNull());
    for (const name of ['Cancel', 'Save']) {
      const button = canvas.getByRole('button', { name });
      const box = button.getBoundingClientRect();
      // Inside the rounded corners.
      for (const x of [box.left + 8, box.right - 8]) {
        for (const y of [box.top + 8, box.bottom - 8]) {
          await expect(document.elementFromPoint(x, y)).toBe(button);
        }
      }
    }
  },
};

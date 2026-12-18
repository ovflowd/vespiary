import { toasts } from '../../lib/toast.mjs';
import { Toasts } from '../toasts.mjs';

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

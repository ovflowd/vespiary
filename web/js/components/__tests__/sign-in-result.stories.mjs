import { expect, fn, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { DeviceSignInLayout } from '../device-sign-in-layout.mjs';
import { Modal } from '../dialog.mjs';
import { SignInResult } from '../sign-in-result.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const onClose = fn();
const onRetry = fn();

/**
 * How every sign-in dialog ends: agents, the setup wizard, Git hosts and Codex
 * runners.
 *
 * @type {Meta<typeof SignInResult>}
 */
export default {
  title: 'Accounts/SignInResult',
  component: SignInResult,
  args: {
    session: { state: 'done', detail: 'logged in' },
    done: 'Claude Code is signed in as Personal',
    onClose,
    onRetry,
  },
  render: args =>
    html`<${Modal}
      open=${true}
      title="Sign in to Personal"
      onClose=${args.onClose}
      focusTitle=${true}
      ><${DeviceSignInLayout}><${SignInResult} ...${args} /><//
    ><//>`,
  beforeEach: () => {
    onClose.mockClear();
    onRetry.mockClear();
  },
};

/**
 * @param {HTMLElement} canvasElement - The story
 * @returns {{ dialog: ReturnType<typeof within>, said: string[] }} The dialog
 * and its paragraphs
 */
const resultOf = canvasElement => {
  const dialog = within(canvasElement).getByRole('dialog');

  return {
    dialog: within(dialog),
    said: Array.from(dialog.querySelectorAll('p'), line => line.innerText),
  };
};

/** @type {StoryObj<typeof SignInResult>} */
export const Done = {
  play: async ({ canvasElement }) => {
    const { dialog, said } = resultOf(canvasElement);
    await expect(said).toEqual(['Claude Code is signed in as Personal']);
    const done = dialog.getByRole('button', { name: 'Done' });
    await userEvent.click(done);
    await expect(onClose).toHaveBeenCalledOnce();
  },
};

/** @type {StoryObj<typeof SignInResult>} */
export const Failed = {
  args: {
    session: {
      state: 'failed',
      detail: 'the CLI exited with code 1 before the sign-in finished',
    },
  },
  play: async ({ canvasElement }) => {
    const { dialog, said } = resultOf(canvasElement);
    await expect(said).toEqual([
      'The sign-in failed',
      'The CLI exited with code 1 before the sign-in finished.',
    ]);
    await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
    await expect(onRetry).toHaveBeenCalledOnce();
    await expect(onClose).not.toHaveBeenCalled();
  },
};

/**
 * A Git host words the reason in its own way, which adds nothing.
 * @type {StoryObj<typeof SignInResult>}
 */
export const Expired = {
  args: {
    session: {
      state: 'expired',
      detail: 'the code expired before it was entered',
    },
  },
  play: async ({ canvasElement }) => {
    const { said } = resultOf(canvasElement);
    await expect(said).toEqual(['The sign-in timed out']);
  },
};

/** @type {StoryObj<typeof SignInResult>} */
export const Cancelled = {
  args: { session: { state: 'cancelled', detail: 'cancelled' } },
  play: async ({ canvasElement }) => {
    const { said } = resultOf(canvasElement);
    await expect(said).toEqual(['The sign-in was cancelled']);
  },
};

/**
 * Someone started another one for the same account.
 * @type {StoryObj<typeof SignInResult>}
 */
export const Replaced = {
  args: {
    session: { state: 'cancelled', detail: 'replaced by a new sign-in' },
  },
  play: async ({ canvasElement }) => {
    const { said } = resultOf(canvasElement);
    await expect(said).toEqual([
      'The sign-in was cancelled',
      'Replaced by a new sign-in.',
    ]);
  },
};

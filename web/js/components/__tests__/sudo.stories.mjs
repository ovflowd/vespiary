import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { askConfirmation, settleConfirmation } from '../../lib/sudo.mjs';
import { SudoDialog, SudoHost } from '../sudo.mjs';
import { opened } from './opened.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof SudoDialog>} */
export default {
  title: 'Overlays/SudoDialog',
  component: SudoDialog,
  subcomponents: { SudoHost },
  args: {
    sentences: ['Make Bob an owner'],
    minutes: 10,
    confirm: fn(async () => {}),
    problem: null,
    settle: fn(),
  },
  play: opened,
};

/**
 * One confirmation, answered with the button that has the focus.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const Short = {
  play: async context => {
    await opened(context);
    const { args, canvasElement } = context;
    await expect(
      within(canvasElement).getByText(/does not ask again for 10 minutes/)
    ).toBeVisible();
    const button = within(canvasElement).getByRole('button', {
      name: 'Use passkey',
    });
    await waitFor(() => expect(button).toHaveFocus());
    await userEvent.click(button);
    await waitFor(() => expect(args.settle).toHaveBeenCalledWith(true));
  },
};

/**
 * Somebody new, with what each of their groups allows and where.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const Groups = {
  args: {
    sentences: [
      'Add Frank, who may talk to the orchestrator in every project (group “Read”) and decide approvals in web and api (group “Reviewers”)',
    ],
  },
};

/**
 * The longest there is: an agent's command, cut, with how much is missing.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const Long = {
  args: {
    sentences: [
      'Let an agent go ahead with “vespiary projects add website --source https://git.internal.example.com/platform-operations/customer-website.git --default-branch main --setup "npm ci --ignore-scripts && npm run build --workspace=packages/customer-website" --label production --label customer-website --model claude/opus --revi…” (and 118 more characters: read the details first)',
    ],
  },
};

/**
 * Requests refused together are confirmed together, so each is named.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const Several = {
  args: {
    sentences: [
      'Land “Fix the login on small screens” on main of web',
      'Land “Update the dependencies” on main of web',
      'Let reviewed jobs land on release of api for 8 hours without asking again',
    ],
  },
};

/**
 * A passkey that fails leaves the prompt open to try again.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const Failed = {
  args: {
    confirm: async () => {
      throw new Error(
        'this passkey belongs to somebody else: confirm with one of yours'
      );
    },
  },
  play: async context => {
    await opened(context);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Use passkey' }));
    await canvas.findByText(/belongs to somebody else/);
    await expect(context.args.settle).not.toHaveBeenCalled();
    await expect(
      canvas.getByRole('button', { name: 'Use passkey' })
    ).toBeEnabled();
  },
};

/**
 * An owner's own window is the one named.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const LongerWindow = {
  args: { minutes: 45 },
  play: async context => {
    await opened(context);
    await expect(
      within(context.canvasElement).getByText(
        /does not ask again for 45 minutes/
      )
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SudoDialog>} */
export const NoPasskeysHere = {
  args: { problem: 'This browser does not support passkeys (WebAuthn).' },
};

/**
 * The host shows whatever waits, and Cancel changes nothing.
 *
 * @type {StoryObj<typeof SudoDialog>}
 */
export const Host = {
  render: () => html`<${SudoHost} />`,
  play: async context => {
    settleConfirmation(false);
    const answer = askConfirmation('Make a token for “script” that only reads');
    await opened(context);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    const confirmed = await answer;
    await expect(confirmed).toBe(false);
    await waitFor(() =>
      expect(context.canvasElement.querySelector('dialog')).toBeNull()
    );
  },
};

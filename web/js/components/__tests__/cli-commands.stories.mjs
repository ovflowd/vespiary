import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CliCommands } from '../cli-commands.mjs';
import { Modal } from '../dialog.mjs';
import { Toggletip } from '../tooltip.mjs';
import { Card } from '../ui/card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof CliCommands>} */
export default {
  title: 'Feedback/CliCommands',
  component: CliCommands,
  subcomponents: { Toggletip },
  args: { commands: ['vespiary auth sessions', 'vespiary auth logout-all'] },
};

/**
 * Closed until pressed. The keyboard tabs on from the button into the list
 * and its copy buttons; Escape closes it and focus goes back to the button.
 *
 * @type {StoryObj<typeof CliCommands>}
 */
export const Default = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = canvas.queryByRole('button', { name: 'CLI commands' });
    if (!button) {
      // A phone has no terminal to type them in.
      await expect(matchMedia('(max-width: 600px)').matches).toBe(true);
      return;
    }
    const panel = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.toggletip')
    );
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(panel).not.toBeVisible();

    button.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(panel).toBeVisible());
    await expect(button).toHaveAttribute('aria-expanded', 'true');

    await userEvent.tab();
    await expect(document.activeElement).toBe(
      canvas.getByRole('button', { name: 'Copy vespiary auth sessions' })
    );

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(panel).not.toBeVisible());
    await expect(document.activeElement).toBe(button);
  },
};

/** In a card header, where pages put it. */
export const InACard = {
  render: () =>
    html`<${Card}
      title="Commit signer"
      actions=${html`<${CliCommands} commands=${['vespiary signer status']} />`}
    >
      <p>The signer holds the key.</p>
    <//>`,
};

/** Beside the title of a dialog. */
export const InADialog = {
  render: () =>
    html`<${Modal}
      open=${true}
      title="Housekeeping on node-2"
      onClose=${() => {}}
      actions=${html`<${CliCommands}
        commands=${['vespiary janitor run --node n_1a2b3c']}
      />`}
    >
      <p>Last pass freed 2 GB.</p>
    <//>`,
};

import { expect, fn, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ActionMenu } from '../action-menu.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { Icon } from '../icons.mjs';
import layout from './story-layout.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const again = fn();
const disconnect = fn();

/** @type {Meta<typeof ActionMenu>} */
export default {
  title: 'Actions/ActionMenu',
  component: ActionMenu,
  args: { label: 'Manage Personal', icon: 'settings' },
  render: args =>
    html`<div class="row control-row" data-size="small">
      <${ActionMenu} ...${args}>
        <a class="button small ghost" href="#/integrations/git"
          ><${Icon} name="git" />Open Git hosts</a
        >
        <${ActionButton} class="small ghost" onClick=${again}
          ><${Icon} name="login" />Sign in again<//
        >
        <${ActionButton} class="small ghost danger" onClick=${disconnect}
          ><${Icon} name="trash" />Disconnect<//
        >
      <//>
    </div>`,
};

/**
 * The arrow keys go round the entries, Escape and a click elsewhere close
 * the menu, and focus returns to its button.
 *
 * @type {StoryObj<typeof ActionMenu>}
 */
export const Default = {
  play: async ({ canvas, canvasElement }) => {
    again.mockClear();
    disconnect.mockClear();
    const button = canvas.getByRole('button', { name: 'Manage Personal' });
    await userEvent.click(button);
    const open = canvas.getByRole('link', { name: 'Open Git hosts' });
    const remove = canvas.getByRole('button', { name: 'Disconnect' });
    await userEvent.keyboard('{ArrowDown}');
    await expect(open).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await expect(remove).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect(open).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect(open).not.toBeVisible();
    await expect(button).toHaveFocus();
    await expect(disconnect).not.toHaveBeenCalled();

    await userEvent.click(button);
    await userEvent.click(canvasElement.ownerDocument.body);
    await expect(open).not.toBeVisible();

    await userEvent.click(button);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Sign in again' })
    );
    await expect(again).toHaveBeenCalledOnce();
    await expect(open).not.toBeVisible();
    await expect(button).toHaveFocus();
  },
};

/** @type {StoryObj<typeof ActionMenu>} */
export const Open = {
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Manage Personal' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Disconnect' })
    ).toBeVisible();
  },
};

/**
 * At the start of a card the menu opens over the card, not over what is beside
 * it, such as the sidebar.
 *
 * @type {StoryObj<typeof ActionMenu>}
 */
export const AtTheStartOfACard = {
  render: args =>
    html`<div class=${layout.actionMenuRow}>
      <div class=${layout.actionMenuNeighbor}>Beside</div>
      <div class=${`card ${layout.actionMenuCard}`}>
        <div class="row between control-row" data-size="small">
          ${['Manage Personal', 'Manage Team'].map(
            label =>
              html`<${ActionMenu} ...${args} label=${label}
                ><button type="button">
                  <${Icon} name="login" />Sign in again to ${label}
                </button><//
              >`
          )}
        </div>
      </div>
    </div>`,
  play: async ({ canvas }) => {
    for (const [label, edge] of /** @type {const} */ ([
      ['Manage Personal', 'left'],
      ['Manage Team', 'right'],
    ])) {
      const button = canvas.getByRole('button', { name: label });
      await userEvent.click(button);
      const menu = canvas.getByRole('group', { name: label });
      const box = menu.getBoundingClientRect();
      // On a phone it can need the whole width.
      if (box.left > 8 && box.right < window.innerWidth - 9) {
        await expect(
          Math.abs(box[edge] - button.getBoundingClientRect()[edge])
        ).toBeLessThan(1);
      }
      await userEvent.keyboard('{Escape}');
    }
  },
};

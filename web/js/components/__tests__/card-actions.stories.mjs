import { expect, fn, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { CardAction, CardActions } from '../card-actions.mjs';
import { Icon } from '../icons.mjs';
import styles from './card-actions.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof CardActions>} */
export default {
  title: 'Actions/CardActions',
  component: CardActions,
  subcomponents: { CardAction },
  parameters: { layout: 'fullscreen', a11y: { test: 'error' } },
};

const actions = [
  ['Info', 'info'],
  ['Models', 'sparkles'],
  ['Updates', 'updates'],
  ['Drain', 'pause'],
  ['Housekeeping', 'wrench'],
  ['Files', 'download'],
  ['Tunnel', 'network'],
  ['Settings', 'settings'],
];

/**
 * Render both card widths at either viewport and in either theme.
 * @param {number} count - Total action count, including Remove
 * @returns {StoryObj<typeof CardActions>} Layout and overflow regression
 */
const layout = count => ({
  render: () =>
    html`<main>
      ${['narrow', 'wide'].map(
        width =>
          html`<div
            key=${width}
            class=${styles[width]}
            role="group"
            aria-label=${width}
          >
            <${CardActions}
              remove=${html`<${ActionButton} class="small danger" onClick=${fn()}><${Icon} name="trash" />Remove<//>`}
            >
              ${actions
                .slice(0, count - 1)
                .map(
                  ([label, icon]) =>
                    html`<${CardAction}
                      key=${label}
                      label=${label}
                      icon=${icon}
                      count=${label === 'Updates' ? 3 : undefined}
                      onClick=${fn()}
                    />`
                )}
            <//>
          </div>`
      )}
    </main>`,
  play: async ({ canvas }) => {
    for (const width of ['narrow', 'wide']) {
      const fixture = canvas.getByRole('group', { name: width });
      const row = /** @type {HTMLElement} */ (
        fixture.querySelector('.card-actions')
      );
      const card = within(fixture);
      const buttons = card.getAllByRole('button');
      const remove = card.getByRole('button', { name: 'Remove' });
      await expect(buttons.at(-1)).toBe(remove);
      const { top, width: square } = buttons[0].getBoundingClientRect();
      for (const button of buttons) {
        const bounds = button.getBoundingClientRect();
        await expect(bounds.top).toBe(top);
        if (button !== remove) {
          await expect(bounds.width).toBe(square);
          await expect(bounds.width).toBeCloseTo(bounds.height, 1);
          // Its name is in its text: the tooltip shows it and adds nothing.
          await expect(button).not.toHaveAttribute('aria-describedby');
        }
      }
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);

      if (width === 'wide' || count === 3) {
        await expect(buttons).toHaveLength(count);
        await expect(card.queryByRole('button', { name: 'More' })).toBeNull();
      } else {
        const more = card.getByRole('button', { name: 'More' });
        await expect(card.getByRole('button', { name: 'Info' })).toBeVisible();
        await expect(
          card.getByRole('button', { name: 'Models' })
        ).toBeVisible();
        await userEvent.click(more);
        const menu = card.getByRole('group', { name: 'More' });
        const overflow = within(menu).getAllByRole('button');
        await expect(buttons.length - 1 + overflow.length).toBe(count);
        await expect(overflow.at(-1)).toHaveAccessibleName(
          actions[count - 2][0]
        );
        const [first, second] = overflow.map(entry =>
          entry.getBoundingClientRect()
        );
        if (second) {
          await expect(second.top).toBeGreaterThanOrEqual(first.bottom);
          await expect(second.left).toBe(first.left);
        }
        await expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
        for (const button of overflow) {
          const label = /** @type {HTMLElement} */ (
            button.querySelector('.card-action-label')
          );
          await expect(label.offsetWidth).toBeGreaterThan(1);
          await expect(getComputedStyle(label).clip).toBe('auto');
        }
        overflow[0].focus();
        await userEvent.keyboard('{ArrowUp}');
        await expect(overflow.at(-1)).toHaveFocus();
        await userEvent.keyboard('{Escape}');
        await expect(more).toHaveFocus();
        await expect(menu).not.toBeVisible();
        await userEvent.click(more);
      }
    }
  },
});

/** Three actions fit at both card widths. */
export const ThreeActions = layout(3);

/** Seven actions overflow only on the narrow card. */
export const SevenActions = layout(7);

/** Nine actions overflow only on the narrow card. */
export const NineActions = layout(9);

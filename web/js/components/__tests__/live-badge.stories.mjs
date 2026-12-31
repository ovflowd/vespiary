import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { LiveBadge } from '../live-badge.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof LiveBadge>} */
export default {
  title: 'Feedback/LiveBadge',
  component: LiveBadge,
  args: { state: 'open' },
};

/**
 * The stream is open: the dot pulses gently, and stands still when the
 * system asks for reduced motion. It looks like every other badge, and is
 * text: the keyboard has nothing to do there.
 *
 * @type {StoryObj<typeof LiveBadge>}
 */
export const Live = {
  play: async ({ canvasElement }) => {
    const badge = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.badge')
    );
    await expect(badge.tagName).toBe('SPAN');
    await expect(badge.tabIndex).toBe(-1);
    await expect(getComputedStyle(badge).textDecorationLine).toBe('none');
    await expect(badge).toHaveTextContent(/^Live\. .+appear as they happen/);
  },
};

/** @type {StoryObj<typeof LiveBadge>} */
export const Reconnecting = { args: { state: 'connecting' } };

/**
 * The browser gave up on the stream until its next retry: a hollow dot, and
 * the sidebar's word for it. A pointer or a tap shows what that means.
 *
 * @type {StoryObj<typeof LiveBadge>}
 */
export const Offline = {
  args: { state: 'offline' },
  play: async ({ canvasElement }) => {
    const badge = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.badge')
    );
    await expect(badge).toHaveTextContent(/^Offline/);
    await userEvent.hover(badge);
    const tip = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tooltip"]')
    );
    await waitFor(() => expect(tip).toBeVisible());
    await expect(tip).toHaveTextContent(/until the event stream is back/);
  },
};

/**
 * A toggle's tooltip says what its accessible name says, the state included.
 *
 * @type {StoryObj<typeof LiveBadge>}
 */
export const Toggle = {
  args: { paused: false, toggle: () => {} },
  play: async ({ canvas, canvasElement }) => {
    const button = canvas.getByRole('button', {
      name: 'Live – pause live updates',
    });
    await userEvent.hover(button);
    const tip = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tooltip"]')
    );
    await waitFor(() => expect(tip).toBeVisible());
    await expect(tip).toHaveTextContent('Live – pause live updates');
  },
};

/** @type {StoryObj<typeof LiveBadge>} */
export const BesideATitle = {
  render: args =>
    html`<h2 class="row">Live activity <${LiveBadge} ...${args} /></h2>`,
};

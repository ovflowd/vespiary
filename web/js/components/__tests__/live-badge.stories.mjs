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
 * system asks for reduced motion. It reads as a plain label, not underlined
 * like a link, and still names its tooltip as its description.
 *
 * @type {StoryObj<typeof LiveBadge>}
 */
export const Live = {
  play: async ({ canvasElement }) => {
    const indicator = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.live-indicator')
    );
    await expect(getComputedStyle(indicator).textDecorationLine).toBe('none');
    await expect(getComputedStyle(indicator).textTransform).not.toBe(
      'uppercase'
    );
    await expect(indicator).toHaveTextContent('Live');
    const tip = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tooltip"]')
    );
    await expect(indicator).toHaveAttribute('aria-describedby', tip.id);
    await expect(indicator).toHaveAccessibleDescription(
      /appear as they happen/
    );
  },
};

/** @type {StoryObj<typeof LiveBadge>} */
export const Reconnecting = { args: { state: 'connecting' } };

/**
 * The browser gave up on the stream until its next retry: a hollow dot, and
 * the sidebar's word for it. The keyboard reaches what that means.
 *
 * @type {StoryObj<typeof LiveBadge>}
 */
export const Offline = {
  args: { state: 'offline' },
  play: async ({ canvasElement }) => {
    const indicator = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.live-indicator')
    );
    await expect(indicator).toHaveTextContent('Offline');
    await userEvent.tab();
    await expect(indicator).toHaveFocus();
    const tip = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tooltip"]')
    );
    await waitFor(() => expect(tip).toBeVisible());
    await expect(tip).toHaveTextContent(/retries in a few seconds/);
  },
};

/** @type {StoryObj<typeof LiveBadge>} */
export const BesideATitle = {
  render: args =>
    html`<h2 class="row">Live activity <${LiveBadge} ...${args} /></h2>`,
};

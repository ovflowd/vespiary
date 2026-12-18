import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { LiveIndicator } from '../live-indicator.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof LiveIndicator>} */
export default {
  title: 'Feedback/LiveIndicator',
  component: LiveIndicator,
  args: { state: 'open' },
};

/**
 * The stream is open: the dot pulses gently, and stands still when the
 * system asks for reduced motion. It reads as a plain label, not underlined
 * like a link, and still names its tooltip as its description.
 *
 * @type {StoryObj<typeof LiveIndicator>}
 */
export const Live = {
  play: async ({ canvasElement }) => {
    const indicator = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.live-indicator')
    );
    await expect(getComputedStyle(indicator).textDecorationLine).toBe('none');
    const tip = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tooltip"]')
    );
    await expect(indicator).toHaveAttribute('aria-describedby', tip.id);
    await expect(indicator).toHaveAccessibleDescription(
      /appear as they happen/
    );
  },
};

/** @type {StoryObj<typeof LiveIndicator>} */
export const Reconnecting = { args: { state: 'connecting' } };

/**
 * The browser gave up on the stream until its next retry: a hollow dot, and
 * the sidebar's word for it. The keyboard reaches what that means.
 *
 * @type {StoryObj<typeof LiveIndicator>}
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

/** @type {StoryObj<typeof LiveIndicator>} */
export const BesideATitle = {
  render: args =>
    html`<h2 class="row">Live activity <${LiveIndicator} ...${args} /></h2>`,
};

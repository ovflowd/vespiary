import { html } from '../../lib/html.mjs';
import { ActionButton, IconActionButton } from '../buttons.mjs';
import { Icon } from '../icons.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * An action that takes a moment, like a request to the daemon.
 *
 * @returns {Promise<void>} Settles after a second
 */
const slow = () => new Promise(resolve => setTimeout(resolve, 1000));

/** @type {Meta<typeof ActionButton>} */
export default {
  title: 'Actions/ActionButton',
  component: ActionButton,
  subcomponents: { IconActionButton },
  args: { onClick: slow, children: 'Retry' },
};

/** @type {StoryObj<typeof ActionButton>} */
export const Default = {};

/** @type {StoryObj<typeof ActionButton>} */
export const Kinds = {
  render: () =>
    html`<div class="row">
      <${IconActionButton} icon="pause" label="Pause" onClick=${slow} />
      <${ActionButton} onClick=${slow}>Default<//>
      <${ActionButton} class="primary" onClick=${slow}>Approve<//>
      <${ActionButton} class="danger" onClick=${slow}>Deny<//>
      <${ActionButton} class="ghost" onClick=${slow}>Withdraw<//>
      <${ActionButton} class="small" onClick=${slow}>Small<//>
    </div>`,
};

/** @type {StoryObj<typeof ActionButton>} */
export const IconOnly = {
  args: {
    class: 'small icon danger',
    label: 'Remove passkey laptop',
    children: html`<${Icon} name="trash" />`,
  },
};

/** @type {StoryObj<typeof ActionButton>} */
export const Disabled = { args: { disabled: true } };

/** @type {StoryObj<typeof ActionButton>} */
export const Busy = {
  args: { onClick: () => new Promise(() => {}) },
  play: async ({ canvasElement }) => {
    canvasElement.querySelector('button')?.click();
  },
};

/**
 * An action the signed-in person's roles don't allow: it stays focusable, and
 * its tooltip says why.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const Denied = {
  args: {
    class: 'primary',
    children: 'Approve',
    denied:
      'Your roles don’t let you decide approvals. An owner can make you an approver on the People page.',
  },
};

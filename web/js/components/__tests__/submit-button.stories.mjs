import { html } from '../../lib/html.mjs';
import { SubmitButton } from '../buttons/submit-button.mjs';
import { Icon } from '../icons.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof SubmitButton>} */
export default {
  title: 'Forms/SubmitButton',
  component: SubmitButton,
  args: { busy: false, children: 'Save' },
  render: args =>
    html`<form
      onSubmit=${(/** @type {Event} */ event) => event.preventDefault()}
    >
      <${SubmitButton} ...${args} />
    </form>`,
};

/** @type {StoryObj<typeof SubmitButton>} */
export const Idle = {};

/** @type {StoryObj<typeof SubmitButton>} */
export const WithIcon = {
  args: { icon: html`<${Icon} name="plus" />`, children: 'Add project' },
};

/** @type {StoryObj<typeof SubmitButton>} */
export const Busy = { args: { busy: true } };

/** @type {StoryObj<typeof SubmitButton>} */
export const Disabled = { args: { disabled: true } };

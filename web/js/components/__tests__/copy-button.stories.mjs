import { html } from '../../lib/html.mjs';
import { CopyButton, CopyValue, SecretOnce } from '../buttons.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof CopyButton>} */
export default {
  title: 'Actions/CopyButton',
  component: CopyButton,
  subcomponents: { CopyValue, SecretOnce },
  args: { text: 'vespiary status' },
};

/** @type {StoryObj<typeof CopyButton>} */
export const Default = {};

/** @type {StoryObj<typeof CopyButton>} */
export const WithLabel = { args: { label: 'Copy public key' } };

/** @type {StoryObj<typeof CopyButton>} */
export const Value = {
  render: () =>
    html`<${CopyValue} value="claude auth login" label="Copy command" />`,
};

/** @type {StoryObj<typeof CopyButton>} */
export const Link = {
  render: () =>
    html`<${CopyValue}
      value="https://example.com/device"
      label="Copy link"
      link=${true}
    />`,
};

/** @type {StoryObj<typeof CopyButton>} */
export const ShownOnce = {
  render: () => html`<${SecretOnce} value="example-value-shown-once" />`,
};

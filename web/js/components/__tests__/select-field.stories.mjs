import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { SelectField } from '../fields/select-field.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A select that keeps what is picked.
 *
 * @param {any} props - The field's props; `value` is the start
 * @returns {any} The field
 */
const Controlled = props => {
  const [value, setValue] = useState(props.value);

  return html`<${SelectField}
    ...${props}
    value=${value}
    onChange=${setValue}
  />`;
};

/** @type {Meta<typeof SelectField>} */
export default {
  title: 'Forms/SelectField',
  component: SelectField,
  args: {
    label: 'Provider',
    value: 'claude',
    onChange: () => {},
    options: [
      { value: 'claude', label: 'Claude Code' },
      { value: 'codex', label: 'Codex' },
      { value: 'opencode', label: 'OpenCode' },
    ],
  },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof SelectField>} */
export const Default = {};

/** @type {StoryObj<typeof SelectField>} */
export const PlainOptions = {
  args: { label: 'State', value: '', options: ['', 'queued', 'running'] },
};

/** @type {StoryObj<typeof SelectField>} */
export const WithHintAndError = {
  args: {
    hint: 'The agent that plans the work.',
    error: 'No account is signed in for this provider.',
  },
};

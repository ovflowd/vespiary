import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { CheckField } from '../fields.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A checkbox that keeps its state.
 *
 * @param {any} props - The field's props; `checked` is the start
 * @returns {any} The field
 */
const Controlled = props => {
  const [checked, setChecked] = useState(props.checked);

  return html`<${CheckField}
    ...${props}
    checked=${checked}
    onChange=${setChecked}
  />`;
};

/** @type {Meta<typeof CheckField>} */
export default {
  title: 'Forms/CheckField',
  component: CheckField,
  args: {
    label: 'Keep scrolled to the end',
    checked: true,
    onChange: () => {},
  },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof CheckField>} */
export const Checked = {};

/** @type {StoryObj<typeof CheckField>} */
export const Unchecked = { args: { checked: false } };

/** @type {StoryObj<typeof CheckField>} */
export const WithHint = {
  args: {
    label: 'Prefers direct messages',
    hint: 'The orchestrator writes to them in private, not in the group.',
  },
};

/** @type {StoryObj<typeof CheckField>} */
export const Disabled = {
  args: {
    label: 'Give jobs gh or glab',
    checked: false,
    disabled: true,
    hint: html`pat is a personal access token, which would give jobs all of its
      access. Connect a GitHub App or a GitLab token in
      <a href="#/integrations/git">Integrations → Git</a>.`,
  },
};

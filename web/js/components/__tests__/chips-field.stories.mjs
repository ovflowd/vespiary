import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { ChipsField } from '../chips-field.mjs';
import { saveWithoutEnter } from './pending-chip.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A chips field that keeps its values.
 *
 * @param {any} props - The field's props; `values` is the start
 * @returns {any} The field
 */
const Controlled = props => {
  const [values, setValues] = useState(props.values);

  return html`<${ChipsField}
    ...${props}
    values=${values}
    onChange=${setValues}
  />`;
};

/** @type {Meta<typeof ChipsField>} */
export default {
  title: 'Forms/ChipsField',
  component: ChipsField,
  args: {
    label: 'Labels',
    values: ['gpu', 'arm64'],
    onChange: () => {},
    placeholder: 'label',
  },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof ChipsField>} */
export const WithValues = {};

/** @type {StoryObj<typeof ChipsField>} */
export const Empty = { args: { values: [], hint: 'Empty: every project.' } };

/** @type {StoryObj<typeof ChipsField>} */
export const RemoveOnly = {
  args: {
    label: 'Discord (no channel)',
    values: ['80351110224678912'],
    canAdd: false,
    hint: 'No Discord channel is set up, so Vespiary neither hears nor reaches these ids. Remove them, or set up a Discord channel to keep them.',
  },
};

/** @type {StoryObj<typeof ChipsField>} */
export const PendingLocalLabel = {
  render: args =>
    html`<form
      onSubmit=${(/** @type {Event} */ event) => event.preventDefault()}
    >
      <${Controlled} ...${args} />
      <button type="submit">Save</button>
    </form>`,
  play: async ({ canvasElement }) => {
    await saveWithoutEnter(canvasElement, 'Labels', 'linux', { local: true });
  },
};

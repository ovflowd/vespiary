import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { SearchField } from '../fields/search-field.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { SearchFieldProps } from '../fields/types.d.ts' */

/**
 * A search field with what it applied shown below it.
 *
 * @param {SearchFieldProps} props - The field's props; `value` is the start
 * @returns {any} The field and the applied search
 */
const Controlled = props => {
  const [value, setValue] = useState(props.value);

  return html`<div class="stack">
    <${SearchField} ...${props} value=${value} onChange=${setValue} />
    <p class="muted small">Applied: <output>${value || 'nothing'}</output></p>
  </div>`;
};

/** @type {Meta<typeof SearchField>} */
export default {
  title: 'Forms/SearchField',
  component: SearchField,
  args: {
    label: 'Search jobs',
    value: '',
    placeholder: 'Title, prompt, id or branch',
    onChange: () => {},
  },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof SearchField>} */
export const Empty = {};

/** @type {StoryObj<typeof SearchField>} */
export const WithSearch = { args: { value: 'deploy' } };

/**
 * Applies once typing pauses, trimmed; the clear button empties it at once
 * and hands focus back to the input.
 *
 * @type {StoryObj<typeof SearchField>}
 */
export const AppliesAfterAPause = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole('searchbox', { name: 'Search jobs' });
    const output = /** @type {HTMLOutputElement} */ (
      canvasElement.querySelector('output')
    );

    await userEvent.type(input, ' deploy ');
    await expect(output.textContent).toBe('nothing');
    await waitFor(() => expect(output.textContent).toBe('deploy'));

    await userEvent.click(
      canvas.getByRole('button', { name: 'Clear the search' })
    );
    await waitFor(() => expect(input).toHaveValue(''));
    await expect(output.textContent).toBe('nothing');
    await expect(input).toHaveFocus();
  },
};

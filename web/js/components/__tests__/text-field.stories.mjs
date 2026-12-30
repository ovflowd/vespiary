import { useState } from 'preact/hooks';
import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Field } from '../fields/field.mjs';
import { TextField } from '../fields/text-field.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { FieldWiring, TextFieldProps } from '../fields/types.d.ts' */

/**
 * A text field that keeps what is typed.
 *
 * @param {TextFieldProps} props - The field's props; `value` is the start
 * @returns {any} The field
 */
const Controlled = props => {
  const [value, setValue] = useState(props.value);

  return html`<${TextField} ...${props} value=${value} onInput=${setValue} />`;
};

/** @type {Meta<typeof TextField>} */
export default {
  title: 'Forms/TextField',
  component: TextField,
  subcomponents: { Field },
  args: { label: 'Name', value: '', onInput: () => {} },
  render: args => html`<${Controlled} ...${args} />`,
};

/** @type {StoryObj<typeof TextField>} */
export const Default = {};

/** @type {StoryObj<typeof TextField>} */
export const WithHint = {
  args: {
    label: 'Repository',
    placeholder: 'git@github.com:owner/repo.git',
    hint: 'SSH or HTTPS; the node clones it once.',
  },
};

/** @type {StoryObj<typeof TextField>} */
export const Required = {
  args: {
    label: 'Project name',
    name: 'project',
    required: true,
    maxLength: 80,
  },
  play: async ({ canvas }) => {
    const field = canvas.getByRole('textbox', { name: 'Project name' });
    await expect(field).toBeRequired();
    await expect(field).toHaveAttribute('name', 'project');
    await expect(field).toHaveAttribute('maxlength', '80');
  },
};

/** @type {StoryObj<typeof TextField>} */
export const WithError = {
  args: {
    label: 'Project name',
    value: 'API',
    error: 'Use lowercase letters, digits and dashes.',
  },
};

/** @type {StoryObj<typeof TextField>} */
export const Multiline = {
  args: { label: 'Prompt', multiline: true, rows: 4 },
};

/** @type {StoryObj<typeof TextField>} */
export const Numeric = {
  args: { label: 'Jobs at once', type: 'number', min: 0, max: 256, value: '4' },
};

/** @type {StoryObj<typeof TextField>} */
export const Monospace = {
  args: { label: 'Group id', mono: true, value: '-1001234567890' },
};

/** @type {StoryObj<typeof TextField>} */
export const MatchingHeights = {
  render: () =>
    html`<div class="form-grid">
      <${Controlled}
        label="Default branch"
        value="main"
        placeholder="repository default"
      />
      <${Controlled} label="Setup command" value="" mono=${true} />
      <${Controlled} label="Repository" value="" placeholder="owner/repo" />
    </div>`,
  play: async ({ canvas }) => {
    const branch = canvas.getByRole('textbox', { name: 'Default branch' });
    const setup = canvas.getByRole('textbox', { name: 'Setup command' });
    const repository = canvas.getByRole('textbox', { name: 'Repository' });
    const height = branch.getBoundingClientRect().height;

    await expect(setup.getBoundingClientRect().height).toBe(height);
    await expect(repository.getBoundingClientRect().height).toBe(height);
    await userEvent.type(setup, 'npm ci');
    await expect(setup).toHaveValue('npm ci');
    await expect(setup.getBoundingClientRect().height).toBe(height);
    await userEvent.clear(branch);
    await expect(branch).toHaveValue('');
    await expect(branch.getBoundingClientRect().height).toBe(height);
  },
};

/** @type {StoryObj<typeof TextField>} */
export const CustomControl = {
  render: () =>
    html`<${Field} label="Priority" hint="Larger numbers run first.">
      ${(/** @type {FieldWiring} */ wiring) =>
        html`<input ...${wiring} type="range" min="0" max="10" value="5" />`}
    <//>`,
};

import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ArgumentsField, EnvironmentField } from '../launch-fields.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

const longName = 'DEMO_SERVICE_CONFIGURATION_DIRECTORY_FOR_LOCAL_DEVELOPMENT';

/** @param {{empty?:boolean}} props - Initial state
 * @returns {any} Controlled fields
 */
const Fields = ({ empty }) => {
  const [args, setArgs] = useState(empty ? [] : ['--profile', 'Demo project']);
  const [env, setEnv] = useState(
    empty ? {} : { MODE: 'dev', [longName]: '/workspace', LINES: 'one\ntwo' }
  );
  return html`<div class="card form">
    <${ArgumentsField}
      label="Extra arguments"
      value=${args}
      onChange=${setArgs}
      trim
    />
    <${EnvironmentField}
      label="Environment variables"
      value=${env}
      onChange=${setEnv}
    />
  </div>`;
};

export default {
  title: 'Forms/LaunchFields',
  component: Fields,
  subcomponents: { ArgumentsField, EnvironmentField },
};

/** @type {StoryObj<typeof Fields>} */
export const Empty = { args: { empty: true } };

/** @type {StoryObj<typeof Fields>} */
export const Ordered = {
  play: async ({ canvas }) => {
    const input = canvas.getByLabelText('New argument');
    await userEvent.type(input, '--profile{Enter}');
    await expect(canvas.getByLabelText('Argument 3')).toHaveValue('--profile');
    await expect(canvas.getByLabelText('New argument')).toHaveFocus();
    const second = canvas.getByLabelText('Argument 2');
    await userEvent.clear(second);
    await userEvent.type(second, 'Other project');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Remove argument 1' })
    );
    await expect(canvas.getByLabelText('Argument 1')).toHaveFocus();
    await expect(canvas.getByLabelText('Argument 1')).toHaveValue(
      'Other project'
    );
    await expect(canvas.getByLabelText('Argument 2')).toHaveValue('--profile');
  },
};

/** @type {StoryObj<typeof Fields>} */
export const Paste = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByLabelText('New variable name'));
    await userEvent.paste('A= a=b \r\nMODE=again\n1BAD=wrong\nEMPTY=\n');
    await expect(canvas.getByLabelText('Value 4')).toHaveValue(' a=b ');
    await expect(canvas.getByLabelText('Value 1')).toHaveValue('dev');
    await expect(canvas.getByLabelText('Variable name 5')).toBeInvalid();
    await expect(canvas.getByLabelText('Variable name 6')).toBeInvalid();
    await expect(canvas.getByLabelText('Value 7')).toHaveValue('');
    await userEvent.click(canvas.getByRole('button', { name: 'Remove 1BAD' }));
    await expect(canvas.getByLabelText('Variable name 6')).toHaveFocus();
    await userEvent.type(canvas.getByLabelText('Variable name 5'), '_2');
    await expect(canvas.getByLabelText('Variable name 5')).toBeValid();
    await expect(canvas.getByLabelText('Value 5')).toHaveValue('again');
    const value = canvas.getByLabelText('Value 1');
    await expect(value).toHaveAttribute('rows', '1');
    await userEvent.type(value, '{Shift>}{Enter}{/Shift}two');
    await expect(value).toHaveAttribute('rows', '2');
    await userEvent.clear(value);
    await expect(value).toHaveAttribute('rows', '1');
  },
};

/** @type {StoryObj<typeof Fields>} */
export const LongName = {
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', { name: `Remove ${longName}` });
    await expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
      document.documentElement.clientWidth
    );
    await userEvent.hover(button);
    await waitFor(() => {
      const tip = canvas.getByRole('tooltip');
      const box = tip.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(
        document.documentElement.clientWidth
      );
      expect(tip.scrollWidth).toBeLessThanOrEqual(tip.clientWidth);
    });
  },
};

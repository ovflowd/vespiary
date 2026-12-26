import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { SubmitForm } from '../forms/submit-form.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A form whose save settles when its Finish button is pressed.
 * @returns {VNode} Markup for “Name”.
 */
const Form = () => {
  const [gate] = useState(() => Promise.withResolvers());
  const form = useSubmit(() => gate.promise);
  return html`<${SubmitForm} submission=${form}>
      <${TextField} label="Name" value="api" onInput=${() => {}} />
      <${FormFooter}
        busy=${form.busy}
        label="Save"
        onCancel=${() => {}}
        error=${form.error}
      />
    <//>
    <button type="button" onClick=${() => gate.resolve(undefined)}>
      Finish saving
    </button>`;
};

/** @type {Meta<typeof SubmitForm>} */
export default {
  title: 'Forms/SubmitForm',
  component: SubmitForm,
  render: () => html`<${Form} />`,
};

/** @type {StoryObj<typeof SubmitForm>} */
export const Idle = {};

/** @type {StoryObj<typeof SubmitForm>} */
export const LocksUntilSaved = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await expect(canvas.getByLabelText('Name')).toBeDisabled();
    await expect(canvas.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Finish saving' })
    );
    const name = await canvas.findByLabelText('Name');
    await expect(name).toBeEnabled();
    await expect(canvas.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  },
};

import { useState } from 'preact/hooks';
import { expect, within, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  ModelPicker,
  JobModelButton,
  PreferredModels,
} from '../model-picker.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof ModelPicker>} */
export default {
  title: 'Forms/ModelPicker',
  component: ModelPicker,
  subcomponents: { JobModelButton, PreferredModels },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const LocalModel = {
  render: () => {
    const [model, setModel] = useState('qwen3:8b');
    return html`<${ModelPicker}
      provider="ollama"
      value=${model}
      onInput=${setModel}
    />`;
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ChangeQueuedJob = {
  render: () =>
    html`<${JobModelButton}
      job=${{ title: 'Fix checkout', provider: 'codex', model: 'gpt-5.5' }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Model of Fix checkout' })
    );
    const dialog = await within(document.body).findByRole('dialog', {
      name: 'Job provider and model',
    });
    const form = within(dialog);
    await expect(form.getByLabelText('Model')).toHaveValue('gpt-5.5');
    await userEvent.selectOptions(form.getByLabelText('Provider'), 'claude');
    await expect(form.getByLabelText('Model')).toHaveValue('');
    await userEvent.click(form.getByRole('button', { name: 'Cancel' }));
  },
};

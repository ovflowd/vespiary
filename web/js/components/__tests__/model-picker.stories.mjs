import { useState } from 'preact/hooks';
import { expect, within, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { OrchestratorTarget } from '../../pages/orchestrator/target.mjs';
import {
  ModelPicker,
  JobModelButton,
  PreferredModels,
  TargetFields,
  ModelPreferences,
  NodeModels,
} from '../model-picker.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof ModelPicker>} */
export default {
  title: 'Forms/ModelPicker',
  component: ModelPicker,
  subcomponents: {
    JobModelButton,
    PreferredModels,
    TargetFields,
    ModelPreferences,
    NodeModels,
  },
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
    await expect(form.getByLabelText('Model')).toBeVisible();
    await userEvent.selectOptions(form.getByLabelText('Provider'), 'claude');
    await expect(form.getByLabelText('Model')).toHaveValue('');
    await userEvent.click(form.getByRole('button', { name: 'Cancel' }));
  },
};

const catalogue = {
  efforts: ['low', 'medium', 'high'],
  models: [
    {
      name: 'gpt-5.5',
      label: 'GPT 5.5',
      context: 1050000,
      efforts: ['low', 'medium', 'high'],
    },
    { name: 'gpt-4.1', label: 'GPT 4.1', efforts: [] },
    {
      name: 'restricted',
      label: 'Restricted',
      disabledReason: 'Unavailable on this plan',
    },
  ],
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Listing = {
  render: () => {
    const [model, select] = useState('');
    const [effort, setEffort] = useState('');
    return html`<${ModelPicker}
      provider="codex"
      catalogue=${catalogue}
      value=${model}
      onInput=${select}
      effort=${effort}
      onEffort=${setEffort}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('option', { name: /Restricted/ })
    ).toBeDisabled();
    await userEvent.selectOptions(canvas.getByLabelText('Effort'), 'high');
    await expect(canvas.getByLabelText('Effort')).toHaveValue('high');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const SearchAndHiddenEffort = {
  render: Listing.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByLabelText('Search models'), '4.1');
    await expect(canvas.queryByRole('option', { name: /GPT 5/ })).toBeNull();
    await userEvent.selectOptions(canvas.getByLabelText('Model'), 'gpt-4.1');
    await expect(canvas.queryByLabelText('Effort')).toBeNull();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Other = {
  render: Listing.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(
      canvas.getByLabelText('Model'),
      canvas.getByRole('option', { name: 'Other…' })
    );
    const input = canvas.getByLabelText(/Custom model ID/);
    await userEvent.type(input, 'custom:latest');
    await expect(input).toHaveValue('custom:latest');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const OrchestratorAccount = {
  beforeEach: () => {
    const real = globalThis.fetch;
    const accounts = [
      {
        id: 'work',
        provider: 'claude',
        label: 'Work',
        enabled: true,
        weight: 0,
      },
      {
        id: 'home',
        provider: 'codex',
        label: 'Home',
        enabled: true,
        weight: 1,
      },
    ];
    globalThis.fetch = async (input, init) =>
      String(input).endsWith('/accounts')
        ? Response.json({ accounts })
        : real(input, init);
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () => {
    const [target, setTarget] = useState({
      provider: 'claude',
      account: 'work',
    });
    return html`<${OrchestratorTarget}
      target=${target}
      onChange=${setTarget}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const account = canvas.getByLabelText('Account');
    await canvas.findByRole('option', { name: 'Pinned · Work' });
    await expect(account).toHaveValue('work');
    await userEvent.selectOptions(canvas.getByLabelText('Provider'), 'codex');
    await expect(account).toHaveDisplayValue('Auto (by weight)');
    await userEvent.selectOptions(account, 'home');
    await expect(account).toHaveDisplayValue('Pinned · Home');
  },
};

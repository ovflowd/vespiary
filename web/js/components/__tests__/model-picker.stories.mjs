import { useState } from 'preact/hooks';
import { expect, within, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ReviewSettings } from '../../pages/projects/review-settings.mjs';
import { AgentsStep } from '../../pages/setup/agents-step.mjs';
import { JobActions } from '../job-actions.mjs';
import {
  ModelPicker,
  JobModelDialog,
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
    JobModelDialog,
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
    html`<${JobActions}
      job=${{ id: 'j_1', state: 'queued', title: 'Fix checkout', provider: 'codex', model: 'gpt-5.5' }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const menu = canvas.queryByRole('button', {
      name: 'Actions for Fix checkout',
    });
    if (menu) {
      await userEvent.click(menu);
    }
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
export const ReviewTargetsKeepSupportedEffort = {
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) =>
      input === '/api/v1/providers/codex/models'
        ? Response.json({
            ...catalogue,
            models: [
              ...catalogue.models,
              {
                name: 'gpt-5.4',
                label: 'GPT 5.4',
                efforts: ['medium', 'high'],
              },
            ],
          })
        : fetch(input, init);
    return () => {
      globalThis.fetch = fetch;
    };
  },
  render: () => {
    const [values, setValues] = useState({});
    return html`<${ReviewSettings} values=${values} onChange=${setValues} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText('Review', { exact: true }));
    for (const role of ['Reviewer', 'Fix provider and model']) {
      const target = within(canvas.getByRole('group', { name: role }));
      await userEvent.selectOptions(target.getByLabelText('Provider'), 'codex');
      const model = target.getByLabelText('Model');
      const initial = await target.findByRole('option', { name: /GPT 5\.5/ });
      await userEvent.selectOptions(model, initial);
      await userEvent.selectOptions(target.getByLabelText('Effort'), 'high');
      await userEvent.selectOptions(model, 'gpt-5.4');
      await expect(target.getByLabelText('Effort')).toHaveValue('high');
      await userEvent.selectOptions(model, 'gpt-4.1');
      await expect(target.queryByLabelText('Effort')).toBeNull();
      await userEvent.selectOptions(model, 'gpt-5.5');
      await expect(target.getByLabelText('Effort')).toHaveValue('');
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const SetupKeepsSelections = {
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (
        input === '/api/v1/settings/orchestrator' ||
        input === '/api/v1/settings/swarm'
      ) {
        return Response.json({
          value: { provider: 'claude', mode: 'headless', maxConcurrentJobs: 2 },
        });
      }
      if (input === '/api/v1/providers/codex/models') {
        return Response.json(catalogue);
      }
      return fetch(input, init);
    };
    return () => {
      globalThis.fetch = fetch;
    };
  },
  render: () => html`<${AgentsStep} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of ['Orchestrator', 'Swarm']) {
      const fieldset = await canvas.findByRole('group', { name });
      const group = within(fieldset);
      const provider = group.getByLabelText('Provider');
      await userEvent.selectOptions(provider, 'codex');
      await expect(provider).toHaveValue('codex');
      const option = await group.findByRole('option', { name: /GPT 5\.5/ });
      const model = group.getByLabelText('Model');
      await userEvent.selectOptions(model, option);
      await expect(model).toHaveValue('gpt-5.5');
    }
  },
};

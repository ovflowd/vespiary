import { useState } from 'preact/hooks';
import { expect, within, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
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
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect(
      canvas.getByRole('button', { name: 'Model of Fix checkout' })
    ).toHaveFocus();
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
    await userEvent.click(canvas.getByRole('button'));
    const range = canvas.getByRole('slider');
    range.focus();
    await userEvent.keyboard('{End}');
    await expect(range).toHaveAttribute('aria-valuetext', 'High');
    await userEvent.keyboard('{Home}{ArrowRight}');
    await expect(range).toHaveAttribute('aria-valuetext', 'Low');
    await userEvent.click(canvas.getByRole('button', { name: /Reset/ }));
    await expect(range).toHaveAttribute('aria-valuetext', 'Default');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const SearchAndHiddenEffort = {
  render: Listing.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.click(
      canvas.getByRole('button', { name: 'Provider default' })
    );
    await expect(
      canvas.getByRole('button', { name: /Restricted/ })
    ).toBeDisabled();
    await userEvent.type(canvas.getByLabelText('Search models'), '4.1');
    await expect(canvas.queryByRole('button', { name: /GPT 5/ })).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: /GPT 4/ }));
    await expect(canvas.queryByRole('slider')).toBeNull();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Other = {
  render: Listing.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.click(
      canvas.getByRole('button', { name: 'Provider default' })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Other model id…' })
    );
    await userEvent.type(
      canvas.getByLabelText('Custom model ID'),
      'custom:latest{Enter}'
    );
    await expect(
      canvas.getByRole('button', { name: 'custom:latest' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Claude = {
  render: () => {
    const [effort, set] = useState('xhigh');
    return html`<${ModelPicker}
      provider="claude"
      value="opus"
      catalogue=${{ efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [{ name: 'opus', label: ['Claude Opus', 'Long'.repeat(22)].join(' ') }] }}
      effort=${effort}
      onEffort=${set}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    const range = canvas.getByRole('slider');
    range.focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect(range).toHaveAttribute('aria-valuetext', 'Max');
    const dialog = canvas.getByRole('dialog');
    await expect(dialog.scrollWidth).toBe(dialog.clientWidth);
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const WithoutEffort = {
  render: () =>
    html`<div class="actions">
      ${['ollama', 'mlx', 'opencode', 'grok', 'copilot', 'perplexity'].map(provider => html`<${ModelPicker} provider=${provider} label=${provider} value="" catalogue=${{ models: [], efforts: [] }} onEffort=${() => {}} />`)}
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const button of canvas.getAllByRole('button')) {
      await userEvent.click(button);
      await expect(canvas.getByRole('dialog')).toBeVisible();
      await expect(canvas.queryByRole('slider')).toBeNull();
      await userEvent.click(canvasElement);
      await expect(canvas.queryByRole('dialog')).toBeNull();
      await expect(button).toHaveFocus();
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Scopes = {
  render: () =>
    html`<${JobModelButton}
      job=${{ id: 'one', projectId: 'demo', provider: 'codex', title: 'Scoped job', model: 'gpt-5.5' }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const writes = /** @type {any[]} */ ([]);
    const project = {
      providerOverrides: { claude: 'opus', codex: { model: 'gpt-4.1' } },
    };
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (init?.body) {
        writes.push([path, JSON.parse(String(init.body))]);
      }
      if (path.endsWith('/projects/demo')) {
        return Response.json(project);
      }
      return Response.json(
        path.endsWith('/models') ? catalogue : { nodes: [] }
      );
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      const range = await canvas.findByRole('slider');
      range.focus();
      await userEvent.keyboard('{End}');
      await expect(writes[0]).toEqual([
        '/api/v1/jobs/one/model',
        { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
      ]);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Project default' })
      );
      const model = await canvas.findByRole('button', { name: 'GPT 4.1' });
      await expect(model).toBeVisible();
      await userEvent.click(canvas.getByRole('button', { name: /Reset/ }));
      await expect(writes[1]).toEqual([
        '/api/v1/projects/demo',
        {
          providerOverrides: {
            claude: 'opus',
            codex: { model: null, effort: null },
          },
        },
      ]);
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const NodeDefault = {
  render: () => html`<${NodeModels} node=${{ id: 'one', name: 'First' }} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const other = { nodeId: 'two', provider: 'codex', model: 'gpt-5.5' };
    const selected = {
      nodeId: 'one',
      provider: 'claude',
      model: 'opus',
      effort: 'low',
    };
    let rows = [other, selected];
    const versions = /** @type {(string|null)[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/settings/swarm')) {
        if (init?.body) {
          versions.push(new Headers(init.headers).get('if-match'));
          rows = JSON.parse(String(init.body)).nodeModels;
        }
        return Response.json({
          value: { nodeModels: rows },
          version: 7 + versions.length,
        });
      }
      return Response.json(
        path.endsWith('/models')
          ? { models: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
          : { nodes: [] }
      );
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      const range = await canvas.findByRole('slider');
      await expect(range).toHaveAttribute('aria-valuetext', 'Low');
      range.focus();
      await userEvent.keyboard('{End}');
      await expect(rows).toEqual([other, { ...selected, effort: 'max' }]);
      await userEvent.click(canvas.getByRole('button', { name: /Reset/ }));
      await expect(rows).toEqual([other]);
      await expect(versions).toEqual(['"7"', '"8"']);
    } finally {
      globalThis.fetch = real;
    }
  },
};

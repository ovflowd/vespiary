import { useState } from 'preact/hooks';
import { expect, waitFor, within, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ModelMenu } from '../model-menu.mjs';
import { ModelPicker } from '../model-picker.mjs';
import { catalogue } from './model-fixtures.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof ModelMenu>} */
export default {
  title: 'Forms/ModelMenu',
  component: ModelMenu,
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
    await expect(
      canvas.getByText(
        'OpenAI Codex chooses the level. The default level is unknown.'
      )
    ).toBeVisible();
    // The trigger, the popover's model button and the effort chip.
    await expect(canvas.getAllByText('OpenAI Codex default')).toHaveLength(3);
    await expect(range).toHaveAttribute('aria-valuetext', 'Default');
    const medium = canvas.getByRole('button', { name: 'medium' });
    await expect(medium).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(canvas.getByRole('button', { name: 'low' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Use default' }));
    await expect(range).toHaveAttribute('aria-valuetext', 'Default');
    range.focus();
    await userEvent.keyboard('{End}');
    await expect(range).toHaveAttribute('aria-valuetext', 'High');
    await userEvent.keyboard('{Home}');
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
    const panel = canvas.getByRole('dialog');
    const { width, height } = panel.getBoundingClientRect();
    await userEvent.click(
      canvas.getByRole('button', { name: 'OpenAI Codex default' })
    );
    const bounds = panel.getBoundingClientRect();
    await expect(bounds.width).toBe(width);
    await expect(bounds.height).toBe(height);
    await expect(bounds.left).toBeGreaterThanOrEqual(0);
    await expect(bounds.right).toBeLessThanOrEqual(window.innerWidth);
    await expect(
      canvas.getByRole('option', { name: /Restricted/ })
    ).toBeDisabled();
    await userEvent.type(canvas.getByLabelText('Search models'), '4.1');
    await expect(canvas.queryByRole('option', { name: /GPT 5/ })).toBeNull();
    await userEvent.click(canvas.getByRole('option', { name: /GPT 4/ }));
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
      canvas.getByRole('button', { name: 'OpenAI Codex default' })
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

const longCatalogue = {
  ...catalogue,
  models: [
    { ...catalogue.models[0], description: 'For complex coding tasks' },
    catalogue.models[2],
    { name: 'compact', label: 'Compact', efforts: ['low', 'medium'] },
    ...Array.from({ length: 20 }, (_, i) => ({
      name: `release-${20 - i}`,
      label: `Release ${20 - i}`,
      context: 128000,
    })),
    catalogue.models[1],
  ],
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ManyModels = {
  render: () => {
    const [model, select] = useState('gpt-5.5');
    const [effort, setEffort] = useState('high');
    const [provider, setProvider] = useState('codex');
    return html`<${ModelPicker}
      provider=${provider}
      onProvider=${setProvider}
      value=${model}
      onInput=${select}
      effort=${effort}
      onEffort=${setEffort}
      catalogue=${longCatalogue}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    const panel = canvas.getByRole('dialog');
    const before = panel.getBoundingClientRect().toJSON();
    await userEvent.keyboard('{Enter}');
    const input = canvas.getByRole('combobox');
    await expect(input).toHaveFocus();
    await expect(panel.getBoundingClientRect().toJSON()).toEqual(before);
    const options = canvas.getAllByRole('option');
    await userEvent.keyboard('{End}');
    await expect(input).toHaveAttribute(
      'aria-activedescendant',
      options.at(-1)?.id
    );
    const results = panel.querySelector('.model-results');
    await expect(results?.scrollTop).toBeGreaterThan(0);
    await expect(panel.getBoundingClientRect().toJSON()).toEqual(before);
    await userEvent.keyboard('{Home}');
    await expect(input).toHaveAttribute('aria-activedescendant', options[0].id);
    const latest = within(canvas.getByRole('group', { name: 'Latest' }));
    const current = latest.getByRole('option', { selected: true });
    await expect(current).toHaveTextContent('1.05M');
    await expect(current).toHaveTextContent('For complex coding tasks');
    await expect(current).not.toHaveTextContent('low/medium/high');
    await expect(canvas.getByRole('group', { name: 'Older' })).toBeVisible();
    const dialog = canvas.getByRole('dialog');
    await expect(dialog.scrollWidth).toBe(dialog.clientWidth);
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const DropdownClosed = {
  render: ManyModels.render,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button'));
    const button = document.activeElement;
    await userEvent.keyboard('{ArrowDown}');
    await expect(canvas.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect(button).toHaveFocus();
    await expect(canvas.queryByRole('listbox')).toBeNull();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(canvas.getByText('Model'));
    await expect(canvas.queryByRole('listbox')).toBeNull();
    await expect(canvas.getByRole('dialog')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const FewModels = {
  render: Listing.render,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.keyboard('{Enter}');
    await expect(canvas.getByRole('listbox')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Filter = {
  render: ManyModels.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.keyboard('Release 12');
    await expect(canvas.getByRole('combobox')).toHaveValue('Release 12');
    await expect(canvas.getAllByRole('option')).toHaveLength(2);
    await expect(canvas.queryByRole('group', { name: 'Latest' })).toBeNull();
    await expect(canvas.getByRole('group', { name: 'Older' })).toBeVisible();
    await userEvent.keyboard('{ArrowDown}');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const NoMatch = {
  render: ManyModels.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.keyboard('nothing here{Enter}');
    await expect(canvas.getByText('No matching models')).toBeVisible();
    await expect(canvas.getByRole('option')).toHaveTextContent(
      'OpenAI Codex default'
    );
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const UnsupportedEffort = {
  render: ManyModels.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.keyboard(
      '{Enter}{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}'
    );
    const row = canvas.getByRole('option', { name: 'Compact' });
    await expect(canvas.getByRole('combobox')).toHaveAttribute(
      'aria-activedescendant',
      row.id
    );
    await userEvent.keyboard('{Enter}');
    await expect(canvas.getByRole('button', { name: 'Compact' })).toHaveFocus();
    await expect(canvas.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Medium'
    );
    await expect(canvas.getByText(/High effort is unavailable/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ProviderGrid = {
  render: () => {
    const [provider, select] = useState('claude');
    return html`<${ModelPicker}
      summary
      provider=${provider}
      value="claude-sonnet-5-5"
      catalogue=${catalogue}
      onProvider=${select}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ nodes: [] });
    try {
      await userEvent.click(canvas.getByRole('button'));
      const first = canvas.getByRole('button', { name: 'Claude Code' });
      await waitFor(() =>
        expect(first).toHaveAttribute('aria-disabled', 'false')
      );
      first.focus();
      await userEvent.keyboard('{ArrowRight}');
      await expect(
        canvas.getByRole('button', { name: 'OpenAI Codex' })
      ).toHaveFocus();
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const Triggers = {
  render: () =>
    html`<div class="form-grid">
      ${['claude', 'codex', 'opencode', 'grok', 'copilot', 'perplexity', 'ollama', 'mlx'].map(provider => html`<${ModelPicker} summary provider=${provider} value=${provider === 'claude' ? 'claude-sonnet-5-5-long-custom-fine-tuned-model' : 'qwen3:8b'} effort=${provider === 'claude' ? 'medium' : null} />`)}
    </div>`,
};

/** @type {StoryObj<typeof ModelPicker>} */
export const LimitedEffort = {
  render: () => {
    const [effort, set] = useState('');
    return html`<${ModelPicker}
      provider="claude"
      value="opus"
      effort=${effort}
      onEffort=${set}
      catalogue=${{ efforts: ['low', 'medium', 'high'], models: [{ name: 'opus', disabledEfforts: { medium: 'Unavailable on this plan' } }] }}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    const range = canvas.getByRole('slider');
    await expect(range).toHaveAttribute('aria-valuetext', 'Default');
    await expect(
      canvas.getByRole('button', { name: 'medium' })
    ).toHaveAccessibleDescription('Unavailable on this plan');
    range.focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect(range).toHaveAttribute('aria-valuetext', 'High');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ResolvedAliases = {
  render: () =>
    html`<${ModelPicker}
      provider="claude"
      value="opus[1m]"
      catalogue=${{
        efforts: [],
        defaults: { cliModel: 'claude-sonnet-5' },
        models: [
          { name: 'opus', resolvedModel: 'claude-opus-5-5' },
          { name: 'opus[1m]', resolvedModel: 'claude-opus-5-5' },
          {
            name: 'claude-opus-5-5',
            label: 'Claude Opus 5.5',
            context: 1000000,
          },
          { name: 'claude-opus-5', label: 'Claude Opus 5', context: 1000000 },
          {
            name: 'claude-sonnet-5',
            label: 'Claude Sonnet 5',
            context: 1000000,
          },
          {
            name: 'claude-sonnet-4-6',
            label: 'Claude Sonnet 4.6',
            context: 200000,
          },
          { name: 'sonnet[1m]', resolvedModel: 'claude-sonnet-4-6' },
          { name: 'haiku' },
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button'));
    await userEvent.keyboard('{Enter}');
    await expect(canvas.getAllByRole('option')).toHaveLength(6);
    await expect(
      canvas.getByRole('option', {
        name: 'Claude Code default (Claude Sonnet 5) 1M',
      })
    ).toBeVisible();
    await expect(
      canvas.getByRole('option', { selected: true })
    ).toHaveAccessibleName('Claude Opus 5.5 1M');
    await expect(
      canvas.getByRole('option', { name: 'Claude Sonnet 4.6 200k' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('option', { name: 'Claude Sonnet 4.6 1M' })
    ).toBeVisible();
  },
};

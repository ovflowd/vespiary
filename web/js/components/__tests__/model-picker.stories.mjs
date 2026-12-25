import { useState } from 'preact/hooks';
import { expect, spyOn, waitFor, within, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { queueDefaults } from '../../lib/default-model.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { forgetProviderModels } from '../../lib/provider-models.mjs';
import { loadSection } from '../../lib/settings.mjs';
import { SwitchForm } from '../../pages/orchestrator/switch-form.mjs';
import { EditProject } from '../../pages/projects/edit-project.mjs';
import { useProjectGit } from '../../pages/projects/project-git.mjs';
import { ReviewSettings } from '../../pages/projects/review-settings.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { SectionEditor } from '../../pages/settings/section-editor.mjs';
import { AgentsStep } from '../../pages/setup/agents-step.mjs';
import { EffortScale } from '../effort-scale.mjs';
import { AccountForm } from '../forms/account-form.mjs';
import { EnqueueForm } from '../forms/enqueue-form.mjs';
import { ModelControl, ModelMenu } from '../model-menu.mjs';
import {
  ModelPicker,
  JobModelButton,
  ProviderListSetting,
  PreferenceList,
  TargetFields,
  ModelPreferences,
  NodeModels,
} from '../model-picker.mjs';
import { ProviderChips } from '../provider-chips.mjs';
import { ProviderDefault } from '../provider-default.mjs';
import { SchemaForm } from '../schema-form.mjs';
import { policySettings } from './policy-settings.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof ModelPicker>} */
export default {
  title: 'Forms/ModelPicker',
  component: ModelPicker,
  subcomponents: {
    EffortScale,
    ModelControl,
    ModelMenu,
    ProviderChips,
    ProviderDefault,
    JobModelButton,
    ProviderListSetting,
    PreferenceList,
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
        job=${{ state: 'queued', title: 'Fix checkout', provider: 'codex', model: 'gpt-5.5' }}
        reload=${() => {}}
      /><input aria-label="Job title" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const menu = canvas.queryByRole('button', {
      name: 'Actions for Fix checkout',
    });
    if (menu) {
      await userEvent.click(menu);
    }
    await userEvent.click(
      canvas.getByRole('button', { name: /^Model of Fix checkout/ })
    );
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect(
      canvas.getByRole('button', { name: /^Model of Fix checkout/ })
    ).toHaveFocus();
    await userEvent.click(canvas.getByRole('button'));
    const title = canvas.getByRole('textbox');
    await userEvent.click(title);
    await expect(canvas.queryByRole('dialog')).toBeNull();
    await expect(title).toHaveFocus();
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

/**
 * Nobody chose a model, so the picker names the one the CLI chose last, on
 * the chosen account when it ran there.
 *
 * @type {StoryObj<typeof ModelPicker>}
 */
export const DefaultOfTheLastRun = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      models: [{ name: 'claude-opus-5-6' }, { name: 'claude-sonnet-5-6' }],
      defaults: {
        lastRuns: [
          { accountId: 'ac_work', model: 'claude-opus-5-6' },
          { accountId: 'ac_home', model: 'claude-sonnet-5-6' },
          // An old run on the CLI's own login, which has no account either.
          { accountId: null, model: 'claude-sonnet-4-5-20250929' },
        ],
      },
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<div class="stack">
      ${[null, 'ac_home'].map(
        accountId =>
          html`<${ModelPicker}
            summary
            label=${accountId ?? 'any account'}
            provider="claude"
            accountId=${accountId}
            value=""
            effort=""
            onInput=${() => {}}
            onEffort=${() => {}}
          />`
      )}
    </div>`,
  play: async ({ canvas }) => {
    await canvas.findByRole('button', {
      name: 'ac_home Claude Code default (Sonnet 5.6)',
    });
    const trigger = canvas.getByRole('button', {
      name: 'any account Claude Code default (Opus 5.6)',
    });
    await expect(trigger).toHaveAccessibleDescription('As in its last run');
    await userEvent.click(trigger);
    const panel = within(canvas.getByRole('dialog'));
    await expect(
      panel.getByRole('button', { name: 'Claude Code default (Opus 5.6)' })
    ).toBeVisible();
    await expect(panel.getByText('As in its last run')).toBeVisible();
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
      job=${{ state: 'queued', id: 'one', projectId: 'demo', provider: 'codex', title: 'Scoped job', model: 'gpt-5.5' }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const writes = /** @type {any[]} */ ([]);
    const project = {
      id: 'demo',
      version: 'a'.repeat(64),
      providerOverrides: { claude: 'opus', codex: { model: 'gpt-4.1' } },
    };
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (init?.body) {
        writes.push([path, JSON.parse(String(init.body))]);
      }
      if (path.endsWith('/jobs/one/model')) {
        const body = JSON.parse(String(init?.body));
        return Response.json({ ...body, model: body.model ?? 'gpt-4.1' });
      }
      if (path.endsWith('/projects/demo')) {
        if (init?.body) {
          project.providerOverrides = JSON.parse(
            String(init.body)
          ).providerOverrides;
        }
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
      await expect(writes).toEqual([]);
      await userEvent.click(canvas.getByRole('button', { name: 'Apply' }));
      await userEvent.click(
        canvas.getByRole('button', { name: /^Model of Scoped job/ })
      );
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
          expectedVersion: project.version,
          providerOverrides: {
            claude: 'opus',
            codex: { model: null, effort: null },
          },
        },
      ]);
      const reset = await canvas.findByRole('button', {
        name: 'OpenAI Codex default',
      });
      await expect(reset).toBeVisible();
      await userEvent.click(
        canvas.getByRole('button', { name: 'This job only' })
      );
      await userEvent.click(canvas.getByRole('button', { name: /Reset/ }));
      await userEvent.click(canvas.getByRole('button', { name: 'Apply' }));
      await userEvent.click(
        canvas.getByRole('button', { name: /^Model of Scoped job/ })
      );
      const inherited = await canvas.findByRole('button', { name: 'GPT 4.1' });
      await expect(inherited).toBeVisible();
      await expect(canvas.queryByRole('slider')).toBeNull();
      await userEvent.click(
        canvas.getByRole('button', { name: 'Claude Code' })
      );
      await userEvent.click(canvas.getByRole('button', { name: 'Apply' }));
      await expect(writes[3]).toEqual([
        '/api/v1/jobs/one/model',
        { provider: 'claude', model: null },
      ]);
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const JobDraftSurvivesScopeClicks = {
  render: Scopes.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const writes = /** @type {any[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        writes.push([path, body.model]);
        return Response.json(body);
      }
      if (path.endsWith('/projects/demo')) {
        return Response.json({ providerOverrides: { codex: 'gpt-4.1' } });
      }
      return Response.json(
        path.endsWith('/models') ? catalogue : { nodes: [] }
      );
    };
    try {
      for (const { model, scopes } of [
        { model: 'my-manual-model:alpha', scopes: ['This job only'] },
        {
          model: 'my-manual-model:beta',
          scopes: ['Project default', 'This job only'],
        },
      ]) {
        await userEvent.click(canvas.getByRole('button'));
        const dialog = within(canvas.getByRole('dialog'));
        const current = await dialog.findByRole('button', {
          name: /GPT 5\.5|my-manual-model:alpha/,
        });
        await userEvent.click(current);
        await userEvent.click(
          canvas.getByRole('button', { name: /Other model id/ })
        );
        await userEvent.type(canvas.getByLabelText('Custom model ID'), model);
        await userEvent.click(
          canvas.getByRole('button', { name: 'Use model ID' })
        );
        for (const name of scopes) {
          await userEvent.click(canvas.getByRole('button', { name }));
        }
        await userEvent.click(canvas.getByRole('button', { name: 'Apply' }));
      }
      await expect(writes).toEqual([
        ['/api/v1/jobs/one/model', 'my-manual-model:alpha'],
        ['/api/v1/jobs/one/model', 'my-manual-model:beta'],
      ]);
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ProjectPickerUsesSavedVersion = {
  render: Scopes.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const versions = /** @type {string[]} */ ([]);
    let version = 'a'.repeat(64);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (!path.endsWith('/projects/demo')) {
        return Response.json(
          path.endsWith('/models') ? catalogue : { nodes: [] }
        );
      }
      if (!init?.body) {
        return versions.length
          ? Response.json(
              { error: { message: 'Project refresh unavailable' } },
              { status: 503 }
            )
          : Response.json({
              id: 'demo',
              version,
              providerOverrides: { codex: 'gpt-4.1' },
            });
      }
      const { expectedVersion, providerOverrides } = JSON.parse(
        String(init.body)
      );
      versions.push(expectedVersion);
      if (expectedVersion !== version) {
        return Response.json(
          { error: { message: 'Project changed' } },
          { status: 409 }
        );
      }
      version = 'b'.repeat(64);
      return Response.json({ id: 'demo', version, providerOverrides });
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      await userEvent.click(
        canvas.getByRole('button', { name: 'Project default' })
      );
      const model = await canvas.findByRole('button', { name: 'GPT 4.1' });
      await expect(model).toBeVisible();
      await userEvent.click(canvas.getByRole('button', { name: /Reset/ }));
      const reset = await canvas.findByRole('button', {
        name: 'OpenAI Codex default',
      });
      await userEvent.click(reset);
      const gpt = await canvas.findByRole('option', { name: /GPT 5.5/ });
      await userEvent.click(gpt);
      await expect(versions).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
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

/** @type {StoryObj<typeof ModelPicker>} */
export const ReviewTargetsKeepSupportedEffort = {
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async input =>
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
        : Response.json({ nodes: [] });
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
      const trigger = target.getByRole('button', { name: /Model and effort/ });
      /** @param {RegExp} name - Model label */
      const pick = async name => {
        await userEvent.click(
          within(target.getByRole('dialog')).getByRole('button', {
            name: /OpenAI Codex default|GPT|gpt-/,
          })
        );
        const option = await target.findByRole('option', { name });
        await userEvent.click(option);
      };
      await userEvent.click(trigger);
      const provider = target.getByRole('button', { name: 'OpenAI Codex' });
      await waitFor(() =>
        expect(provider).toHaveAttribute('aria-disabled', 'false')
      );
      await userEvent.click(provider);
      await pick(/GPT 5\.5/);
      target.getByRole('slider').focus();
      await userEvent.keyboard('{End}');
      await pick(/GPT 5\.4/);
      await expect(target.getByRole('slider')).toHaveAttribute(
        'aria-valuetext',
        'High'
      );
      await pick(/GPT 4\.1/);
      await expect(target.queryByRole('slider')).toBeNull();
      await pick(/GPT 5\.5/);
      await expect(target.getByRole('slider')).toHaveAttribute(
        'aria-valuetext',
        'Default'
      );
      await userEvent.keyboard('{Escape}');
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const SetupKeepsSelections = {
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async input => {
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
      return Response.json({ nodes: [] });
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
      await userEvent.click(
        group.getByRole('button', { name: /Model and effort/ })
      );
      const panel = within(group.getByRole('dialog'));
      const codex = panel.getByRole('button', { name: /Codex/ });
      await waitFor(() =>
        expect(codex).toHaveAttribute('aria-disabled', 'false')
      );
      await userEvent.click(codex);
      await expect(codex).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(
        panel.getByRole('button', { name: 'OpenAI Codex default' })
      );
      const option = await group.findByRole('option', { name: /GPT 5\.5/ });
      await userEvent.click(option);
      await expect(
        panel.getByRole('button', { name: /GPT 5\.5/ })
      ).toBeVisible();
      await expect(codex).toHaveAttribute('aria-pressed', 'true');
      await userEvent.keyboard('{Escape}');
    }
  },
};

const demo = {
  id: 'demo',
  version: 'a'.repeat(64),
  sourceKind: 'path',
  source: '/srv/demo',
  labels: [],
  createdAt: 1,
  providerOverrides: { claude: 'opus' },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ProjectDraft = {
  render: () => {
    const [editing, edit] = useState(false);
    const close = () => edit(false);
    return editing
      ? html`<${EditProject}
          project=${demo}
          icon="path"
          git=${{ accounts: [], rows: new Map(), remotes: new Map(), accountReady: true }}
          onCancel=${close}
          onDone=${close}
        />`
      : html`<button onClick=${() => edit(true)}>Edit Project</button>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const writes = /** @type {any[]} */ ([]);
    let project = demo;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      const policy = policySettings(path);
      if (policy) {
        return policy;
      }
      if (path.endsWith('/projects/demo')) {
        if (init?.body) {
          const patch = JSON.parse(String(init.body));
          writes.push(patch);
          project = { ...project, ...patch };
        }
        return Response.json(project);
      }
      return Response.json(
        path.endsWith('/models')
          ? { models: [{ name: 'opus' }, { name: 'sonnet' }] }
          : { nodes: [] }
      );
    };
    /** @param {string|RegExp} name - Button label */
    const click = async name => {
      const button = await canvas.findByRole('button', { name });
      await userEvent.click(button);
    };
    try {
      await click('Edit Project');
      await click(/^Model and effort/);
      await click('opus');
      await userEvent.click(canvas.getByRole('option', { name: 'sonnet' }));
      await userEvent.keyboard('{Escape}');
      await click('Cancel');
      await click('Edit Project');
      await userEvent.type(canvas.getByLabelText('Setup command'), 'npm ci');
      await click('Save');
      await expect(writes).toHaveLength(1);
      await expect(writes[0].setupCommand).toBe('npm ci');
      await expect(writes[0].providerOverrides).toBeUndefined();
      await expect(project.providerOverrides.claude).toBe('opus');

      await click('Edit Project');
      await click(/^Model and effort/);
      await click('opus');
      await userEvent.click(canvas.getByRole('option', { name: 'sonnet' }));
      await userEvent.keyboard('{Escape}');
      await expect(writes).toHaveLength(1);
      await click('Save');
      await expect(writes[1]).toMatchObject({
        expectedVersion: demo.version,
        providerOverrides: { claude: { model: 'sonnet', effort: null } },
      });
    } finally {
      globalThis.fetch = real;
    }
  },
};

const gitDemo = {
  ...demo,
  sourceKind: 'git',
  source: 'https://github.com/org/demo.git',
};

/**
 * Exercises the same project edit with either Git resource arriving last.
 * @param {'accounts' | 'mappings'} delayed - The request held after opening
 * @param {boolean} [fails] - Whether the delayed request fails
 * @returns {StoryObj<typeof ModelPicker>} The project edit story
 */
const preserveProjectAccount = (delayed, fails = false) => ({
  render: () => {
    const [closed, close] = useState(false);
    const git = useProjectGit();
    return closed
      ? html`<p>Finished editing</p>`
      : html`<${EditProject}
            project=${gitDemo}
            icon="github"
            git=${git}
            onCancel=${() => close(true)}
            onDone=${() => close(true)}
          />
          <p>
            ${git.rows.has('demo') && git.accounts.length ? 'Git data loaded' : 'Loading Git data'}
          </p>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const gate = Promise.withResolvers();
    const writes = /** @type {any[]} */ ([]);
    let unavailable = fails;
    const mapping = {
      projectId: 'demo',
      accountFrom: 'mapping',
      accountId: 'ga_work',
    };
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      const policy = policySettings(path);
      if (policy) {
        return policy;
      }
      if (path.endsWith(`/git/${delayed}`)) {
        await gate.promise;
        if (unavailable) {
          unavailable = false;
          return Response.json(
            { error: { message: 'Git unavailable' } },
            { status: 503 }
          );
        }
      }
      if (path.endsWith('/git/accounts')) {
        return Response.json({
          accounts: [{ id: 'ga_work', host: 'github.com', label: 'Work' }],
        });
      }
      if (path.endsWith('/git/mappings')) {
        return Response.json({ projects: [mapping] });
      }
      if (init?.body) {
        writes.push({ path, ...JSON.parse(String(init.body)) });
      }
      return Response.json(
        path.endsWith('/projects/demo') ? gitDemo : { nodes: [] }
      );
    };
    try {
      await userEvent.type(canvas.getByLabelText('Setup command'), 'npm ci');
      const source = canvas.getByLabelText('Repository URL');
      const save = canvas.getByRole('button', { name: 'Save' });
      await userEvent.clear(source);
      await userEvent.type(source, 'https://other.example/org/demo.git');
      if (fails) {
        gate.resolve(undefined);
        await canvas.findByText('Could not load Git accounts or mappings');
        await expect(canvas.queryByLabelText('Git account')).toBeNull();
        await expect(
          canvas.getByRole('button', { name: 'Try again' })
        ).toBeVisible();
      }
      await userEvent.click(save);
      await canvas.findByText(/Load Git accounts and mappings before changing/);
      await expect(writes).toEqual([]);
      await userEvent.clear(source);
      await userEvent.type(source, gitDemo.source);
      if (fails) {
        await userEvent.click(
          canvas.getByRole('button', { name: 'Try again' })
        );
        const account = await canvas.findByLabelText('Git account');
        await expect(account).toHaveValue('ga_work');
        await userEvent.selectOptions(account, '');
      }
      await userEvent.click(save);
      await canvas.findByText('Finished editing');
      await expect(writes).toEqual([
        expect.objectContaining({
          path: expect.stringMatching(/\/projects\/demo$/),
          setupCommand: 'npm ci',
        }),
        ...(fails
          ? [
              expect.objectContaining({
                path: expect.stringMatching(/\/git\/mappings\/demo$/),
                account: null,
              }),
            ]
          : []),
      ]);
    } finally {
      gate.resolve(undefined);
      globalThis.fetch = real;
    }
  },
});

export const PreserveAccountWhileAccountsLoad =
  preserveProjectAccount('accounts');
export const PreserveAccountWhileMappingsLoad =
  preserveProjectAccount('mappings');
export const PreserveAccountWhenAccountsFail = preserveProjectAccount(
  'accounts',
  true
);
export const PreserveAccountWhenMappingsFail = preserveProjectAccount(
  'mappings',
  true
);

/** @type {StoryObj<typeof ModelPicker>} */
export const RetryProjectMapping = {
  render: () => {
    const [closed, close] = useState(false);
    return closed
      ? html`<p>Finished editing</p>`
      : html`<${EditProject}
          project=${gitDemo}
          icon="github"
          git=${{
            accounts: [{ id: 'ga_work', host: 'github.com', label: 'Work' }],
            rows: new Map(),
            remotes: new Map(),
            accountReady: true,
          }}
          onCancel=${() => close(true)}
          onDone=${() => close(true)}
        />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const methods = /** @type {string[]} */ ([]);
    let version = gitDemo.version;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      const policy = policySettings(path);
      if (policy) {
        return policy;
      }
      if (path.endsWith('/projects/demo') && init?.method === 'PATCH') {
        methods.push('PATCH');
        const patch = JSON.parse(String(init.body));
        if (patch.expectedVersion !== version) {
          return Response.json(
            { error: { message: 'Project changed' } },
            { status: 409 }
          );
        }
        version = 'b'.repeat(64);
        return Response.json({ ...gitDemo, ...patch, version });
      }
      if (path.endsWith('/git/mappings/demo') && init?.method === 'PUT') {
        methods.push('PUT');
        if (methods.length === 2) {
          return Response.json(
            { error: { message: 'Git mapping temporarily unavailable' } },
            { status: 503 }
          );
        }
        return Response.json(JSON.parse(String(init.body)));
      }
      return Response.json({ nodes: [] });
    };
    try {
      const setup = canvas.getByLabelText('Setup command');
      const account = canvas.getByLabelText('Git account');
      const save = canvas.getByRole('button', { name: 'Save' });
      await userEvent.type(setup, 'npm ci');
      await userEvent.selectOptions(account, 'ga_work');
      await userEvent.click(save);
      const error = await canvas.findByText(
        'Git mapping temporarily unavailable'
      );
      await expect(error).toBeVisible();
      await expect(setup).toHaveValue('npm ci');
      await expect(account).toHaveValue('ga_work');
      await userEvent.click(save);
      await expect(methods).toEqual(['PATCH', 'PUT', 'PUT']);
      const finished = await canvas.findByText('Finished editing');
      await expect(finished).toBeVisible();
    } finally {
      globalThis.fetch = real;
    }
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
    await expect(current).toHaveTextContent('1M');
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
export const UnavailableProvider = {
  render: () => {
    const [target, set] = useState({
      provider: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
    });
    return html`<${TargetFields} target=${target} onChange=${set} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const reason = 'Unavailable for swarm jobs';
    globalThis.fetch = async input => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/providers')) {
        return Response.json({
          providers: [
            { id: 'codex' },
            { id: 'claude' },
            { id: 'grok', roles: { swarm: reason } },
            { id: 'copilot', enabled: false },
          ],
        });
      }
      return Response.json(
        path.endsWith('/models') ? catalogue : { nodes: [] }
      );
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      const blocked = await canvas.findByText(reason);
      const grok = canvas.getByRole('button', { name: /Grok/ });
      await expect(grok).toHaveAttribute('aria-disabled', 'true');
      await expect(
        canvas.queryByRole('button', { name: /Copilot/ })
      ).toBeNull();
      await userEvent.click(grok);
      await expect(blocked).toBeVisible();
      await expect(
        canvas.getByRole('button', { name: 'OpenAI Codex' })
      ).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(
        canvas.getByRole('button', { name: 'Claude Code' })
      );
      await expect(
        canvas.getByRole('button', { name: 'Claude Code default' })
      ).toBeVisible();
      await expect(canvas.getByRole('slider')).toHaveAttribute(
        'aria-valuetext',
        'Default'
      );
      await userEvent.hover(grok);
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const DelayedPinnedNode = {
  render: () =>
    html`<${JobModelButton}
      job=${{ state: 'queued', id: 'one', title: 'Pinned', provider: 'ollama', nodeAffinity: 'mac' }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const nodes = Promise.withResolvers();
    const writes = /** @type {unknown[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/nodes')) {
        return nodes.promise;
      }
      if (path.endsWith('/providers')) {
        return Response.json({
          providers: [
            { id: 'ollama' },
            { id: 'claude' },
            { id: 'grok', roles: { swarm: 'Unavailable for jobs' } },
          ],
        });
      }
      if (init?.body) {
        writes.push(init.body);
      }
      return Response.json({ models: [] });
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      await canvas.findByText('Unavailable for jobs');
      const claude = canvas.getByRole('button', { name: 'Claude Code' });
      await userEvent.click(claude);
      await expect(writes).toHaveLength(0);
      await expect(claude).toHaveAttribute('aria-disabled', 'true');
      nodes.resolve(
        Response.json({
          nodes: [
            { id: 'mac', name: 'Mac', platform: 'darwin' },
            { id: 'linux', name: 'Linux', platform: 'linux' },
          ],
        })
      );
      await canvas.findAllByText('This node cannot run this provider');
      await expect(
        canvas.getByRole('button', { name: 'Claude Code' })
      ).toHaveAttribute('aria-disabled', 'true');
      await expect(
        canvas.getByRole('button', { name: 'Ollama (local)' })
      ).toHaveAttribute('aria-disabled', 'false');
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const ReorderedQueue = {
  render: () => {
    const job = { state: 'queued', projectId: 'demo', createdAt: Date.now() };
    const [list, setList] = useState([
      { ...job, id: 'a', title: 'A', provider: 'codex' },
      { ...job, id: 'b', title: 'B', provider: 'claude' },
    ]);
    return html`<div onrefresh=${() => setList(list.toReversed())}>
      <${JobsTable} active list=${list} projects=${[]} reload=${() => {}} />
    </div>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const writes = /** @type {unknown[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        writes.push([path, body]);
        return Response.json(body);
      }
      return Response.json(
        path.endsWith('/models')
          ? { models: [{ name: 'gpt-5.4' }] }
          : { nodes: [] }
      );
    };
    try {
      const menu = canvas.queryByRole('button', { name: 'Actions for A' });
      if (menu) {
        await userEvent.click(menu);
      }
      const trigger = canvas.getByRole('button', { name: /^Model of A/ });
      await userEvent.click(trigger);
      await userEvent.click(
        canvas.getByRole('button', { name: 'OpenAI Codex default' })
      );
      await canvas.findByRole('option', { name: 'gpt-5.4' });
      trigger.dispatchEvent(new Event('refresh', { bubbles: true }));
      await waitFor(() =>
        expect(canvas.getAllByRole('link')[0]).toHaveTextContent('B')
      );
      await userEvent.click(canvas.getByRole('option', { name: 'gpt-5.4' }));
      await expect(writes).toEqual([]);
      await userEvent.click(canvas.getByRole('button', { name: 'Apply' }));
      await expect(writes).toEqual([
        ['/api/v1/jobs/a/model', { provider: 'codex', model: 'gpt-5.4' }],
      ]);
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const EnqueueNodes = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        nodes: [
          {
            id: 'files',
            name: 'Files',
            platform: 'linux',
            capabilities: ['files'],
          },
          {
            id: 'worker',
            name: 'Worker',
            platform: 'linux',
            capabilities: ['agents'],
          },
          { id: 'legacy', name: 'Legacy' },
        ],
      });
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () =>
    html`<${EnqueueForm} projects=${[{ name: 'demo' }]} onDone=${() => {}} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const select = await canvas.findByRole('combobox', { name: 'Node' });
    const options = within(select).getAllByRole('option');
    await expect(options.map(option => option.textContent)).toEqual([
      'Any eligible node',
      'Worker',
      'Legacy',
    ]);
  },
};

/** @param {boolean} pinned - Existing account policy */
function orchestratorDraft(pinned) {
  const [status, refresh] = useState({
    provider: 'codex',
    ...(pinned && { account: 'work', accountFailover: true }),
    model: '',
    mode: 'tmux',
    enabled: false,
  });
  return html`<${SwitchForm}
    id="main"
    status=${status}
    onSaved=${async () => {
      const saved = await api.get('/orchestrators/main');
      refresh({ ...status, ...saved });
    }}
  />`;
}

/** @type {StoryObj<typeof ModelPicker>} */
export const OrchestratorDraft = {
  render: () => orchestratorDraft(false),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const writes = /** @type {unknown[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/orchestrators/main')) {
        if (init?.method === 'PATCH') {
          writes.push(JSON.parse(String(init.body)));
        }
        return Response.json(writes.at(-1));
      }
      return Response.json({ models: [{ name: 'gpt-5.4' }] });
    };
    try {
      const mode = await canvas.findByRole('combobox', { name: 'Mode' });
      const trigger = canvas.getByLabelText('Model');
      const box = trigger.getBoundingClientRect();
      const select = mode.getBoundingClientRect();
      await expect(box.height).toBeCloseTo(select.height, 1);
      await expect(
        box.left === select.left
          ? box.bottom < select.top
          : Math.abs(box.top - select.top) < 0.1
      ).toBe(true);
      await userEvent.selectOptions(mode, 'headless');
      await userEvent.click(
        canvas.getByRole('button', { name: /^Model and effort/ })
      );
      await userEvent.click(
        canvas.getByRole('button', { name: 'OpenAI Codex default' })
      );
      const model = await canvas.findByRole('option', { name: 'gpt-5.4' });
      await userEvent.click(model);
      await userEvent.keyboard('{Escape}');
      await expect(mode).toHaveValue('headless');
      await expect(writes).toHaveLength(0);
      await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
      await expect(writes).toEqual([
        {
          provider: 'codex',
          model: 'gpt-5.4',
          effort: null,
          mode: 'headless',
          enabled: false,
        },
      ]);
    } finally {
      globalThis.fetch = real;
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const OrchestratorPinnedDraft = {
  render: () => orchestratorDraft(true),
  play: OrchestratorDraft.play,
};

/** @type {StoryObj<typeof ModelPicker>} */
export const FallbackEffort = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        version: 1,
        value: {
          fallbacks: ['claude'],
          fallbackEfforts: { claude: 'high' },
        },
      });
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () => {
    const schema = { properties: { model: {}, fallbacks: {} } };
    const entry = useResource(() => loadSection('swarm'), []);
    return html`<${SectionEditor}
      section="swarm"
      tabs=${{ path: 'swarm', target: { schema } }}
      entry=${entry}
    />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const add = await canvas.findByRole('button', { name: 'Add fallback' });
    const real = globalThis.fetch;
    const writes = /** @type {unknown[]} */ ([]);
    globalThis.fetch = async (_, init) => {
      if (init?.method === 'PATCH') {
        writes.push(JSON.parse(String(init.body)));
      }
      return Response.json({ nodes: [], value: writes[0] });
    };
    const rows = () =>
      canvas.getAllByRole('button', { name: /^Model and effort/ });
    try {
      await userEvent.click(add);
      await userEvent.click(rows()[1]);
      const codex = canvas.getByRole('button', { name: 'OpenAI Codex' });
      await waitFor(() =>
        expect(codex).toHaveAttribute('aria-disabled', 'false')
      );
      await userEvent.click(codex);
      await userEvent.keyboard('{Escape}');
      await userEvent.hover(rows()[1]);
      await waitFor(() =>
        expect(canvas.getByRole('tooltip')).toHaveTextContent('OpenAI Codex')
      );
      await userEvent.unhover(rows()[1]);
      await expect(rows()[0]).toHaveTextContent(/High/);
      await userEvent.click(add);
      const save = canvas.getAllByRole('button', { name: 'Save' })[0];
      await userEvent.click(save);
      await expect(
        canvas.getByText(/claude is already in the list/)
      ).toBeVisible();
      await expect(writes).toHaveLength(0);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Remove fallback 3' })
      );
      await expect(rows()[0]).toHaveTextContent(/High/);
      await userEvent.click(save);
      await expect(writes).toEqual([
        {
          fallbacks: ['claude', 'codex'],
          fallbackEfforts: { claude: 'high', codex: null },
        },
      ]);
    } finally {
      globalThis.fetch = real;
    }
  },
};

let changeElsewhere = () => {};
/** @type {StoryObj<typeof ModelPicker>} */
export const FallbacksChangedElsewhere = {
  beforeEach: () => {
    const saved = { version: 1, fallbacks: ['codex'] };
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path !== '/settings/swarm') {
        return { nodes: [], providers: [] };
      }
      const { version, fallbacks } = saved;
      return { version, value: { fallbacks, fallbackEfforts: {} } };
    });
    changeElsewhere = () =>
      Object.assign(saved, { version: 2, fallbacks: ['codex', 'grok'] });
    const patch = spyOn(api, 'patch').mockImplementation(async (_, body) => ({
      version: 3,
      value: body,
    }));
    return () => {
      get.mockRestore();
      patch.mockRestore();
    };
  },
  render: () => {
    const schema = { properties: { model: {}, fallbacks: {} } };
    const entry = useResource(() => loadSection('swarm'), []);
    return html`<${SectionEditor}
        section="swarm"
        tabs=${{ path: 'swarm', target: { schema } }}
        entry=${entry}
      /><button onClick=${entry.reload}>Reload</button>`;
  },
  play: async ({ canvas }) => {
    const add = await canvas.findByRole('button', { name: 'Add fallback' });
    await userEvent.click(add);
    changeElsewhere();
    await userEvent.click(canvas.getByRole('button', { name: 'Reload' }));
    const theirs = await canvas.findByRole('button', { name: 'Use theirs' });
    await expect(
      canvas.getByText(/^Fallbacks changed elsewhere/)
    ).toBeVisible();
    const save = canvas.getAllByRole('button', { name: 'Save' })[0];
    await userEvent.click(save);
    await expect(api.patch).not.toHaveBeenCalled();
    await userEvent.click(theirs);
    const rows = canvas.getAllByRole('button', { name: /^Model and effort/ });
    await expect(rows).toHaveLength(2);
    await userEvent.click(add);
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(
        '/settings/swarm',
        expect.objectContaining({ fallbacks: ['codex', 'grok', 'claude'] }),
        expect.anything()
      )
    );
    await waitFor(() => expect(save).toBeDisabled());
  },
};

const placementNodes = [
  {
    id: 'plain',
    name: 'Plain',
    labels: [],
    platform: 'linux',
    capabilities: ['agents'],
  },
  {
    id: 'gpu',
    name: 'Accelerated',
    labels: ['gpu'],
    platform: 'linux',
    capabilities: ['agents'],
  },
];

/** @type {StoryObj<typeof ModelPicker>} */
export const EnqueueLabels = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ nodes: placementNodes });
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () =>
    html`<${EnqueueForm}
      projects=${[{ name: 'demo' }, { name: 'train', labels: ['gpu'] }]}
      onDone=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const node = await canvas.findByRole('combobox', { name: 'Node' });
    const project = canvas.getByRole('combobox', { name: 'Project' });
    const gpu = canvas.getByRole('checkbox', { name: /GPU/ });
    const submit = canvas.getByRole('button', { name: 'Queue job' });
    await userEvent.selectOptions(node, 'plain');
    await userEvent.selectOptions(project, 'train');
    await expect(node).toHaveValue('plain');
    await expect(submit).toBeDisabled();
    await userEvent.selectOptions(project, 'demo');
    await expect(node).toHaveValue('plain');
    await expect(submit).toBeEnabled();

    await userEvent.click(gpu);
    await expect(node).toHaveValue('plain');
    await expect(submit).toBeDisabled();
    await userEvent.click(gpu);
    await expect(node).toHaveValue('plain');
    await expect(submit).toBeEnabled();

    await userEvent.type(canvas.getByLabelText('Labels'), 'gpu{Enter}');
    await expect(node).toHaveValue('plain');
    await expect(submit).toBeDisabled();
    await userEvent.selectOptions(node, 'gpu');
    await expect(submit).toBeEnabled();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const EnqueueInheritsEffort = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/settings/swarm'
        ? {
            version: 1,
            value: { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
          }
        : { nodes: [], providers: [], ...catalogue }
    );
    return () => get.mockRestore();
  },
  render: EnqueueNodes.render,
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole('button', {
      name: /Job model and effort/,
    });
    await userEvent.click(trigger);
    await canvas.findByText('Swarm default (high)');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Swarm default (GPT 5.5)' })
    );
    // A model of the job's own keeps the swarm's level.
    const model = await canvas.findByRole('option', { name: /^GPT 5.5/ });
    await userEvent.click(model);
    await expect(canvas.getByText('Swarm default (high)')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const EnqueueKeepsPin = {
  beforeEach: EnqueueLabels.beforeEach,
  render: EnqueueLabels.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const node = await canvas.findByRole('combobox', { name: 'Node' });
    const gpu = canvas.getByRole('checkbox', { name: /GPU/ });
    const submit = canvas.getByRole('button', { name: 'Queue job' });
    const real = globalThis.fetch;
    const jobs = /** @type {unknown[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/queue') && init?.method === 'POST') {
        const job = JSON.parse(String(init.body));
        jobs.push(job);
        return Response.json(job);
      }
      return real(input, init);
    };
    try {
      await userEvent.type(
        canvas.getByRole('textbox', { name: 'Prompt' }),
        'Keep the pin'
      );
      await userEvent.selectOptions(node, 'plain');
      await userEvent.click(gpu);
      await userEvent.click(submit);
      await expect(jobs).toHaveLength(0);
      await expect(node).toHaveAccessibleDescription(/requires gpu/);
      await userEvent.click(gpu);
      await userEvent.click(submit);
      await expect(jobs).toEqual([
        expect.objectContaining({ nodeAffinity: 'plain' }),
      ]);
    } finally {
      globalThis.fetch = real;
    }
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
export const AccountWeight = {
  render: () => html`<${AccountForm} onDone=${() => {}} />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Provider/ }));
    await expect(canvas.getByRole('group', { name: 'Provider' })).toBeVisible();
    await expect(canvas.queryByRole('slider')).toBeNull();
  },
};

/** @param {string} section - Settings path
 * @param {Record<string,unknown>} initial - Fields to render
 * @param {RegExp} name - Picker trigger
 * @returns {StoryObj<typeof ModelPicker>} Open settings picker
 */
const settingsPicker = (section, initial, name) => ({
  render: () => {
    const [value, edit] = useState(initial);
    const properties = Object.fromEntries(
      Object.keys(initial).map(key => [key, {}])
    );
    return html`<${SchemaForm}
      section=${section}
      schema=${{ properties }}
      value=${value}
      onChange=${edit}
    />`;
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name }));
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await expect(
      within(canvas.getByRole('dialog')).queryByRole('combobox')
    ).toBeNull();
  },
});

export const MemorySuggestions = settingsPicker(
  'swarm',
  { memorySuggestionModels: { demo: 'qwen3:8b' } },
  /^demo/
);
export const MemoryEmbedding = settingsPicker(
  'swarm',
  { memoryEmbeddingModel: 'nomic-embed-text' },
  /^Memory embedding/
);
export const AgentSettings = settingsPicker(
  'swarm',
  { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
  /^Model and effort/
);
export const ReviewProvider = settingsPicker(
  'swarm.review',
  { provider: null },
  /^Review provider/
);
export const ProviderSettings = settingsPicker(
  'providers.ollama',
  { model: 'qwen3:8b' },
  /^Default model/
);
export const ProviderPreferences = settingsPicker(
  'providers.codex',
  { preferredModels: ['gpt-5.5'] },
  /^Preference 1/
);
export const OrchestratorSettings = settingsPicker(
  'orchestrator',
  { provider: 'claude', model: 'opus', effort: 'high' },
  /^Model and effort/
);

/** @type {StoryObj<typeof ModelPicker>} */
export const EnqueueRequiresModel = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        nodes: [],
        models: [{ name: 'anthropic/claude-sonnet-5' }],
        defaultMode: 'ro',
        providers: ['ollama', 'perplexity'].map(id => ({
          id,
          remoteRoles: {
            swarm: 'Needs a model',
            research: id === 'ollama' ? 'Needs a model' : null,
          },
          remotePickerRoles: { swarm: null, research: null },
        })),
      });
    return () => {
      globalThis.fetch = real;
    };
  },
  render: EnqueueNodes.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const submit = canvas.getByRole('button', { name: 'Queue job' });
    const mode = canvas.getByRole('combobox', { name: 'Mode' });
    await userEvent.selectOptions(mode, 'rw');
    const trigger = canvas.getByRole('button', {
      name: /Job model and effort/,
    });
    await userEvent.click(trigger);
    for (const name of [/^Ollama/, /^Perplexity/]) {
      const choice = await canvas.findByRole('button', { name });
      await waitFor(() =>
        expect(choice).toHaveAttribute('aria-disabled', 'false')
      );
      await userEvent.click(choice);
      await expect(submit).toBeDisabled();
    }
    await userEvent.click(trigger);
    await userEvent.selectOptions(mode, '');
    await expect(submit).toBeEnabled();
    await userEvent.selectOptions(mode, 'rw');
    await expect(submit).toBeDisabled();
    await userEvent.click(trigger);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Perplexity default' })
    );
    const model = await canvas.findByRole('option', {
      name: 'anthropic/claude-sonnet-5',
    });
    await userEvent.click(model);
    await expect(submit).toBeEnabled();
  },
};

const claudeLevels = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * A daemon that keeps one provider's defaults, for pickers that save them.
 *
 * @param {Record<string, any>} [saved] - What is saved at first
 * @param {string} [own] - The level the CLI runs the model at by itself
 * @param {Record<string, unknown>} [more] - Other defaults it reports
 */
const providerDaemon = (saved = {}, own = 'medium', more = {}) => {
  const section = { preferredModels: [], defaultEffort: null, ...saved };
  const get = spyOn(api, 'get').mockImplementation(async path =>
    path === '/settings/providers'
      ? { value: { claude: { ...section } }, version: 1 }
      : {
          provider: 'claude',
          efforts: claudeLevels,
          preferredModels: [...section.preferredModels],
          models: [
            {
              name: 'sonnet',
              label: 'Sonnet',
              efforts: claudeLevels,
              ...(own && { defaultEffort: own }),
            },
            {
              name: 'claude-opus-5-5',
              label: 'Claude Opus 5.5',
              efforts: claudeLevels,
              ...(own && { defaultEffort: own }),
            },
            {
              name: 'claude-sonnet-5-6',
              label: 'Claude Sonnet 5.6',
              efforts: claudeLevels,
              ...(own && { defaultEffort: own }),
            },
          ],
          defaults: {
            effort: section.defaultEffort,
            lastRuns: [{ accountId: null, model: 'claude-opus-5-5' }],
            ...more,
          },
        }
  );
  const patch = spyOn(api, 'patch').mockImplementation(async (_path, body) => {
    Object.assign(section, /** @type {any} */ (body).claude);
    return { value: { claude: section }, version: 2 };
  });
  return () => {
    get.mockRestore();
    patch.mockRestore();
    forgetProviderModels();
  };
};

/** A job's picker, as a form holds it. */
const DraftedDefaults = ({ effort: first = '', model: firstModel = '' }) => {
  const [model, setModel] = useState(firstModel);
  const [effort, setEffort] = useState(first);
  return html`<${ModelPicker}
    provider="claude"
    defaults=${queueDefaults}
    value=${model}
    onInput=${setModel}
    effort=${effort}
    onEffort=${setEffort}
  />`;
};

/**
 * @param {Parameters<NonNullable<StoryObj['play']>>[0]} context - Story
 * @returns The open popover
 */
const openPicker = async ({ canvas }) => {
  const trigger = await canvas.findByRole('button', {
    name: /Claude Code default/,
  });
  await userEvent.click(trigger);
  const panel = within(canvas.getByRole('dialog'));
  await panel.findByRole('slider');
  return panel;
};

/**
 * The CLI's own level is marked on the line without being chosen.
 *
 * @type {StoryObj<typeof ModelPicker>}
 */
export const EffortDefaultKnown = {
  beforeEach: () => providerDaemon(),
  render: () => html`<${DraftedDefaults} />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(panel.getByText('Claude Code default (medium)')).toBeVisible();
    await expect(panel.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Default, medium'
    );
    const medium = panel.getByRole('button', { name: 'medium' });
    await expect(medium).toHaveAttribute('aria-pressed', 'false');
    await expect(medium).toHaveAccessibleDescription('Default');
    await expect(panel.getByText(/The standard for Opus 5\.5/)).toBeVisible();
    await expect(
      panel.queryByRole('button', {
        name: /^(Make provider default|Let .* choose)$/,
      })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const EffortDefaultUnknown = {
  beforeEach: () => providerDaemon({}, ''),
  render: () => html`<${DraftedDefaults} />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(
      panel.getByText(
        'Claude Code chooses the level. The default level is unknown.'
      )
    ).toBeVisible();
    await expect(panel.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Default'
    );
    for (const level of claudeLevels) {
      await expect(
        panel.getByRole('button', { name: level })
      ).not.toHaveAttribute('aria-description');
    }
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const EffortLevelChosen = {
  beforeEach: () => providerDaemon(),
  render: () => html`<${DraftedDefaults} effort="xhigh" />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(panel.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Xhigh'
    );
    await expect(panel.getByRole('button', { name: 'xhigh' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(
      panel.getByRole('button', { name: 'medium' })
    ).toHaveAccessibleDescription('Default');
    await expect(
      panel.getByRole('button', { name: 'Make provider default' })
    ).toBeVisible();
  },
};

const ownDefault = {
  preferredModels: ['claude-opus-5-5', 'claude-sonnet-5-6'],
  defaultEffort: 'high',
};

/** @type {StoryObj<typeof ModelPicker>} */
export const OwnProviderDefault = {
  beforeEach: () => providerDaemon(ownDefault),
  render: () => html`<${DraftedDefaults} />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(panel.getByText('Provider default (high)')).toBeVisible();
    await expect(panel.getAllByText('Set in Settings')).toHaveLength(1);
    await expect(
      panel.getByRole('button', { name: 'Let Claude Code choose' })
    ).toHaveAccessibleDescription('This also empties the preferred models.');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const SaveAndClearProviderDefault = {
  beforeEach: () => providerDaemon(),
  render: () => html`<${DraftedDefaults} />`,
  play: async context => {
    const panel = await openPicker(context);
    await userEvent.click(panel.getByRole('button', { name: 'high' }));
    await userEvent.click(
      panel.getByRole('button', { name: 'Make provider default' })
    );
    await panel.findByText('Saved as the Claude Code default.');
    const chip = await panel.findByText('Provider default (high)');
    await expect(chip).toBeVisible();
    await expect(
      panel.queryByRole('button', { name: 'Make provider default' })
    ).toBeNull();
    await expect(api.patch).toHaveBeenLastCalledWith(
      '/settings/providers',
      { claude: { defaultEffort: 'high' } },
      { headers: { 'if-match': '"1"' } }
    );
    await userEvent.click(panel.getByRole('button', { name: 'Use default' }));
    const back = await panel.findByRole('button', {
      name: 'Let Claude Code choose',
    });
    await userEvent.click(back);
    await panel.findByText('Claude Code default (medium)');
    await expect(
      panel.queryByRole('button', { name: 'Let Claude Code choose' })
    ).toBeNull();
  },
};

/**
 * Only an admin can save or take back a provider's default.
 *
 * @type {StoryObj<typeof ModelPicker>}
 */
export const ProviderDefaultForOthers = {
  parameters: {
    rights: { admin: false, actions: ['queue'], projects: null },
  },
  beforeEach: () => providerDaemon(ownDefault),
  render: () => html`<${DraftedDefaults} effort="low" />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(panel.getByText('Provider default (high)')).toBeVisible();
    await expect(
      panel.queryByRole('button', {
        name: /^(Make provider default|Let .* choose)$/,
      })
    ).toBeNull();
  },
};

const queuedJob = {
  id: 'j1',
  state: 'queued',
  title: 'Fix checkout',
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: null,
};

/**
 * A queued job keeps what it was queued with, whatever was saved since. A level
 * it goes back to is left for the daemon to resolve.
 *
 * @type {StoryObj<typeof ModelPicker>}
 */
export const QueuedJobKeepsItsDefaults = {
  beforeEach: () => {
    const restore = providerDaemon({ defaultEffort: 'max' });
    const post = spyOn(api, 'post').mockResolvedValue(queuedJob);
    return () => {
      post.mockRestore();
      restore();
    };
  },
  render: () => html`<${JobModelButton} job=${queuedJob} />`,
  play: async ({ canvas }) => {
    const open = () =>
      userEvent.click(canvas.getByRole('button', { name: /Fix checkout/ }));
    await open();
    const panel = within(canvas.getByRole('dialog'));
    const chip = await panel.findByText('Claude Code default (medium)');
    await expect(chip).toBeVisible();
    await expect(panel.queryByText('Set in Settings')).toBeNull();
    await userEvent.click(panel.getByRole('button', { name: 'Apply' }));
    await expect(api.post).not.toHaveBeenCalled();
    await open();
    const again = within(canvas.getByRole('dialog'));
    const high = await again.findByRole('button', { name: 'high' });
    await userEvent.click(high);
    await userEvent.click(again.getByRole('button', { name: 'Use default' }));
    await expect(again.getByText('Provider default (max)')).toBeVisible();
    await userEvent.click(again.getByRole('button', { name: 'Apply' }));
    await expect(api.post).toHaveBeenCalledWith('/jobs/j1/model', {
      provider: 'claude',
      model: 'claude-opus-5-5',
    });
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const SwarmLevelComesFirst = {
  beforeEach: () =>
    providerDaemon({ defaultEffort: 'high' }, 'medium', {
      swarm: { model: null, effort: 'low' },
    }),
  render: () => html`<${DraftedDefaults} effort="max" />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(
      panel.getByText('Swarm settings set low, which comes first.')
    ).toBeVisible();
    await userEvent.click(panel.getByRole('button', { name: 'Use default' }));
    await expect(panel.getByText('Swarm default (low)')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const EffortSetByProviderEnvironment = {
  beforeEach: () =>
    providerDaemon({ defaultEffort: 'high' }, '', { effortOverride: true }),
  render: () => html`<${DraftedDefaults} />`,
  play: async context => {
    const panel = await openPicker(context);
    await expect(
      panel.getByText('The provider’s environment or arguments set the level')
    ).toBeVisible();
    await expect(panel.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Default'
    );
    await expect(
      panel.getByRole('button', { name: 'high' })
    ).not.toHaveAttribute('aria-description');
  },
};

/** @type {StoryObj<typeof ModelPicker>} */
export const AliasEffortDefault = {
  beforeEach: () => providerDaemon(),
  render: () => html`<${DraftedDefaults} model="sonnet" />`,
  play: async context => {
    const trigger = await context.canvas.findByRole('button', {
      name: /Model and effort Claude Sonnet/,
    });
    await userEvent.click(trigger);
    const panel = within(context.canvas.getByRole('dialog'));
    await panel.findByText('Claude Code default (medium)');
    await expect(panel.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Default, medium'
    );
    await expect(
      panel.getByRole('button', { name: 'medium' })
    ).toHaveAccessibleDescription('Default');
  },
};

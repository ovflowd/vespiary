import { useState } from 'preact/hooks';
import { expect, spyOn, waitFor, within, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { EffortScale } from '../effort-scale.mjs';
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
import { catalogue } from './model-fixtures.mjs';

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
        job=${{ state: 'queued', title: 'Fix checkout', provider: 'codex', model: 'gpt-5.5', effort: 'medium' }}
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
    const model = canvas.getByRole('button', {
      name: /^Model of Fix checkout/,
    });
    await expect(model).not.toHaveTextContent('medium');
    await userEvent.hover(model);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      'Effort: medium'
    );
    await userEvent.click(model);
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

/** @type {StoryObj<typeof ModelPicker>} */
export const ReadOnlyJobEffort = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      models: [{ name: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' }],
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<div class="stack">
      <${JobModelButton}
        job=${{ state: 'succeeded', title: 'Fix checkout', provider: 'claude', model: 'claude-sonnet-5-6', effort: 'medium' }}
      />
      <${JobModelButton}
        job=${{ state: 'succeeded', title: 'Refresh docs', provider: 'ollama', model: 'qwen3:8b' }}
      />
    </div>`,
  play: async ({ canvas }) => {
    const name = await canvas.findByText('Sonnet 5.6');
    const model = name.closest('.agent-label');
    await expect(model).toHaveTextContent(/^Model Sonnet 5\.6$/u);
    await userEvent.tab();
    await expect(model).toHaveFocus();
    const tooltip = canvas.getByRole('tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveTextContent('Effort: medium');
    await expect(tooltip.querySelector('br')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await userEvent.click(canvas.getByText('qwen3:8b'));
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      /^Read-only · ollama · qwen3:8b$/u
    );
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
      name: 'ac_home Claude Code default (Claude Sonnet 5.6)',
    });
    const trigger = canvas.getByRole('button', {
      name: 'any account Claude Code default (Claude Opus 5.6)',
    });
    await expect(trigger).toHaveAccessibleDescription('As in its last run');
    await userEvent.click(trigger);
    const panel = within(canvas.getByRole('dialog'));
    await expect(
      panel.getByRole('button', {
        name: 'Claude Code default (Claude Opus 5.6)',
      })
    ).toBeVisible();
    await expect(panel.getByText('As in its last run')).toBeVisible();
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

/** @type {StoryObj<typeof ModelPicker>} */
export const QueuedAlias = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => ({
      provider: 'claude',
      efforts: [],
      models: path.endsWith('/models?account=acc_work')
        ? [
            {
              name: 'sonnet',
              resolvedModel: 'claude-sonnet-5',
              context: 1000000,
            },
            {
              name: 'claude-sonnet-5',
              label: 'Claude Sonnet 5',
              context: 1000000,
            },
          ]
        : [],
    }));
    return () => get.mockRestore();
  },
  render: () =>
    html`<${JobModelButton}
      job=${{ state: 'queued', title: 'Review', provider: 'claude', accountId: 'acc_work', model: 'sonnet', effort: 'high' }}
    />`,
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Model of Review · Claude Sonnet 5',
    });
    await expect(button).toHaveAccessibleDescription(
      'claude · sonnet · acc_work Effort: high'
    );
    await userEvent.click(button);
    const panel = within(canvas.getByRole('dialog'));
    const control = await panel.findByRole('button', {
      name: 'Claude Sonnet 5',
    });
    await userEvent.click(control);
    await expect(panel.getAllByRole('option')).toHaveLength(2);
    await expect(
      panel.getByRole('option', { selected: true })
    ).toHaveAccessibleName('Claude Sonnet 5 1M');
  },
};

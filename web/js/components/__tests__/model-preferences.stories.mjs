import { useState } from 'preact/hooks';
import { expect, spyOn, waitFor, within, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { queueDefaults } from '../../lib/default-model.mjs';
import { html } from '../../lib/html.mjs';
import { forgetProviderModels } from '../../lib/provider-models.mjs';
import { loadSection } from '../../lib/settings.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { SwitchForm } from '../../pages/orchestrator/switch-form.mjs';
import { EditProject } from '../../pages/projects/edit-project.mjs';
import { useProjectGit } from '../../pages/projects/project-git.mjs';
import { ReviewSettings } from '../../pages/projects/review-settings.mjs';
import { SectionEditor } from '../../pages/settings/section-editor.mjs';
import { AgentsStep } from '../../pages/setup/agents-step.mjs';
import { AccountForm } from '../forms/account-form.mjs';
import {
  ModelPicker,
  JobModelButton,
  ModelPreferences,
  NodeModels,
} from '../model-picker.mjs';
import { SchemaForm } from '../schema-form.mjs';
import { catalogue } from './model-fixtures.mjs';
import { policySettings } from './policy-settings.mjs';

/** @import { VNode } from 'preact' */
/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof ModelPreferences>} */
export default {
  title: 'Forms/ModelPreferences',
  component: ModelPreferences,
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
          ? {
              models: [
                { name: 'opus', resolvedModel: 'claude-opus-5' },
                { name: 'sonnet', resolvedModel: 'claude-sonnet-5' },
              ],
            }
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
      await click('Claude Opus 5');
      await userEvent.click(
        canvas.getByRole('option', { name: 'Claude Sonnet 5' })
      );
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
      await click('Claude Opus 5');
      await userEvent.click(
        canvas.getByRole('option', { name: 'Claude Sonnet 5' })
      );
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

/**
 * @param {boolean} pinned - Existing account policy
 * @returns {VNode} Markup for the switch form.
 */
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

const claudeLevels = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * A daemon that keeps one provider's defaults, for pickers that save them.
 *
 * @param {Record<string, any>} [saved] - What is saved at first
 * @param {string} [own] - The level the CLI runs the model at by itself
 * @param {Record<string, unknown>} [more] - Other defaults it reports
 * @returns {() => void} Cleanup callback that restores the original test state.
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

/**
 * A job's picker, as a form holds it.
 * @returns {VNode} Markup for the model picker.
 */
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
 * Returns the open popover.
 * @param {Parameters<NonNullable<StoryObj['play']>>[0]} context - Story
 * @returns {Promise<ReturnType<typeof within>>} Scoped queries for the rendered story controls.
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

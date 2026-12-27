import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { MergeContext } from '../../lib/queue-resource.mjs';
import { setQuery } from '../../lib/router.mjs';
import { PendingView } from '../../pages/approvals/pending.mjs';
import { GitPanel } from '../../pages/git.mjs';
import { CatalogPanel } from '../../pages/integrations/catalog.mjs';
import { starters } from '../../pages/integrations/listings.mjs';
import { ModelAction } from '../../pages/integrations/model-action.mjs';
import { LogsPage } from '../../pages/logs.mjs';
import { MemoryPage } from '../../pages/memory.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { WritesPanel } from '../../pages/projects/writes-panel.mjs';
import { QueuePage } from '../../pages/queue.mjs';
import { MergeQueue } from '../../pages/queue/merge-panel.mjs';
import { MergeProjects } from '../../pages/settings/merge-project.mjs';
import { DoneStep } from '../../pages/setup/done-step.mjs';
import { AccountsStep, ProjectStep } from '../../pages/setup/simple-steps.mjs';
import { AccountChoice } from '../account-status.mjs';
import { ProviderAccounts } from '../forms/account-cards.mjs';
import { AccountForm } from '../forms/account-form.mjs';
import { JobPalette } from '../job-palette.mjs';
import { modelSetting } from '../model-settings.mjs';
import { Inbox } from '../notifications.mjs';
import { policySettings } from './policy-settings.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const project = {
  id: 'p_web',
  name: 'website',
  sourceKind: 'git',
  source: 'https://github.com/example/website.git',
  defaultBranch: 'main',
  labels: [],
  providerOverrides: {},
  version: 'a'.repeat(64),
  createdAt: Date.now(),
  ci: { settings: { observe: false } },
};
const account = {
  id: 'ac_work',
  provider: 'claude',
  label: 'Work',
  authKind: 'api_key',
  enabled: true,
  weight: 1,
  secret: { set: true, fingerprint: 'a1b2c3d4' },
  lastVerifiedAt: Date.now(),
};
const job = {
  id: 'j_docs',
  projectId: project.id,
  title: 'Update the docs',
  state: 'succeeded',
  createdAt: Date.now(),
  attempts: 1,
  maxAttempts: 1,
};
const lane = {
  key: 'target',
  project: project.id,
  name: 'target branch',
  base: 'main',
  checks: [],
  entries: [],
};

const MANUALS = { ...starters[0], name: 'manuals', global: true };
const BOT = {
  id: 'ga_bot',
  host: 'github.com',
  hostType: 'github',
  label: 'Bot',
  isDefault: true,
};

/** @type {any[]} */
let projects = [];
/** @type {any[]} */
let accounts = [];
/** @type {any[]} */
let gitAccounts = [];
/** @type {any[]} */
let remotes = [];
/** Whether each project has a Git account of its own. */
let chosen = false;
let events = new EventTarget();
/** Whether the lists can be read, and whether a read has failed. */
let reachable = true;
let failed = false;

/**
 * Sends the page a live event.
 *
 * @param {string} type - Its type
 * @param {Record<string, unknown>} [data] - What it says
 * @returns {boolean} Whether a listener took the event.
 */
const send = (type, data = {}) =>
  events.dispatchEvent(
    new MessageEvent(type, { data: JSON.stringify({ type, data }) })
  );

/**
 * Tells the page that something in an area changed.
 *
 * @param {string} area - What changed
 * @returns {boolean} Whether a listener took the event.
 */
const signal = area => send('data.changed', { area });

/**
 * What each project resolves to: the last Git account, or none.
 * @returns {{ projectId: any; project: any; repo: { host: string; path: string; } | null; accountId: any; accountFrom: string; }[]} The mappings of the projects.
 */
const mappings = () =>
  projects.map(({ id, name, sourceKind }) => ({
    projectId: id,
    project: name,
    repo:
      sourceKind === 'git'
        ? { host: 'github.com', path: `example/${name}` }
        : null,
    accountId: gitAccounts.at(-1)?.id ?? null,
    accountFrom: chosen ? 'mapping' : 'host-default',
  }));

/** @type {Record<string, () => unknown>} */
const ANSWERS = {
  '/projects': () => ({ projects }),
  '/accounts': () => ({ accounts }),
  '/orchestrators': () => ({ orchestrators: [{ id: 'o_1', name: 'Desk' }] }),
  '/git': () => ({
    accounts: gitAccounts,
    profiles: [],
    projects: mappings(),
  }),
  '/git/accounts': () => ({ accounts: gitAccounts }),
  '/git/mappings': () => ({ projects: mappings() }),
  '/sources/remotes': () => ({ remotes }),
  '/jobs': () => ({ jobs: [job], total: 1 }),
  '/approvals': () => ({
    approvals: [
      {
        id: 'ap_1',
        ref: 'A1',
        kind: 'deploy',
        detail: {},
        jobId: job.id,
        summary: 'Deploy the site',
        state: 'pending',
        requestedBy: 'token:orch',
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      },
    ],
  }),
  '/sources/writes': () => ({
    writes: [
      {
        id: 'w_1',
        projectId: project.id,
        state: 'pending',
        changes: [],
        skipped: [],
        conflicts: [],
        jobId: job.id,
        updatedAt: Date.now(),
      },
    ],
  }),
  '/mcp-servers': () => ({
    servers: {
      manuals: { server: MANUALS, revision: JSON.stringify(MANUALS) },
    },
  }),
};

/** @type {Meta<typeof ProjectsPage>} */
export default {
  title: 'Dashboard/LiveLists',
  component: ProjectsPage,
  beforeEach: () => {
    const { get, post, stream } = api;
    projects = [project];
    accounts = [account];
    gitAccounts = [];
    remotes = [];
    chosen = false;
    reachable = true;
    failed = false;
    events = Object.assign(new EventTarget(), { close: fn() });
    api.stream = () => /** @type {EventSource} */ (events);
    api.get = async url => {
      const path = String(url).split('?')[0];
      if (!reachable) {
        failed = true;
        throw new Error('Vespiary cannot be reached');
      }
      const settings = await policySettings(path)?.json();
      return (
        ANSWERS[path]?.() ??
        settings ?? {
          total: 0,
          jobs: [],
          nodes: [],
          kinds: [],
          tools: [],
          writes: [],
          entries: [],
          events: [],
          limits: [],
          providers: [],
          models: [],
          integrations: [],
          next: null,
        }
      );
    };
    api.post = async () => ({
      items: [],
      total: 0,
      admin: true,
      facets: { counts: [], tags: [] },
    });
    connectLive();
    return () => {
      disconnectLive();
      Object.assign(api, { get, post, stream });
    };
  },
};

/**
 * A place that names a project, which is renamed elsewhere: from the CLI, by
 * an agent, on another member of the cluster.
 *
 * @param {() => unknown} render - The place
 * @param {(canvas: ReturnType<typeof within>) => Promise<unknown>} [open] - Gets
 * to where the project is named
 * @returns {StoryObj} The story
 */
const renamed = (render, open) => ({
  render: () => html`${render()}`,
  play: async ({ canvas, canvasElement }) => {
    await open?.(/** @type {any} */ (canvas));
    await waitFor(() => expect(canvasElement).toHaveTextContent('website'));

    projects = [{ ...project, name: 'storefront' }];
    signal('project');

    await waitFor(() => expect(canvasElement).toHaveTextContent('storefront'), {
      timeout: 1000,
    });
  },
});

export const Projects = renamed(() => html`<${ProjectsPage} />`);
export const Queue = renamed(() => html`<${QueuePage} />`);
export const Logs = renamed(() => html`<${LogsPage} />`);
export const Approvals = renamed(() => html`<${PendingView} />`);
export const WriteBacks = renamed(() => html`<${WritesPanel} />`);
export const QueueSettings = renamed(() => html`<${MergeProjects} />`);
export const FirstProject = renamed(() => html`<${ProjectStep} />`);
export const Marketplace = renamed(
  () => html`<${CatalogPanel} id="servers__manuals_" />`
);
export const Merge = renamed(
  () => html`
    <${MergeContext.Provider} value=${{ data: [lane], loading: false }}>
      <${MergeQueue} />
    <//>
  `
);
export const ModelForProject = renamed(
  () =>
    html`<${ModelAction}
      action="Use for a project"
      row=${{ runtime: 'ollama', name: 'qwen3:8b', copies: [] }}
      nodes=${[]}
      close=${fn()}
    />`
);
/** @type {StoryObj} */
export const ModelForOrchestrator = {
  render: () =>
    html`<${ModelAction}
      action="Use for orchestrator"
      row=${{ runtime: 'ollama', name: 'qwen3:8b', copies: [] }}
      nodes=${[]}
      close=${fn()}
    />`,
  play: async ({ canvas }) => {
    const option = await canvas.findByRole('option', { name: 'Desk' });
    await expect(option).toBeInTheDocument();
  },
};
export const SuggestionModels = renamed(() =>
  modelSetting('swarm', 'memorySuggestionModels', {}, fn())
);
export const Notifications = renamed(
  () =>
    html`<${Inbox}
      items=${[{ key: '1', kind: 'job', title: 'Job failed', detail: 'It ran out of time.', at: Date.now(), read: false, severity: 'critical', actionable: true, path: '/', projectId: project.id }]}
      change=${fn()}
    />`
);
export const Palette = renamed(
  () => html`<${JobPalette} />`,
  canvas =>
    waitFor(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
      );
      return canvas.getByRole('dialog', { name: 'Run again' });
    })
);

/**
 * A project added elsewhere shows with its Git account or its server, and the
 * keyboard stays on the row it was on.
 *
 * @type {StoryObj}
 */
export const AddedProject = {
  beforeEach: () => {
    gitAccounts = [BOT];
  },
  render: () => html`<${ProjectsPage} />`,
  play: async ({ canvas }) => {
    const edit = await canvas.findByRole('button', { name: 'Edit website' });
    edit.focus();
    const live = { timeout: 1000 };

    const source = 'https://github.com/example/api.git';
    projects = [{ ...project, id: 'p_api', name: 'api', source }, project];
    signal('project');
    const added = await canvas.findByRole('row', { name: /^api/ }, live);
    await waitFor(
      () => expect(added).toHaveTextContent('BotDefault for github.com'),
      live
    );
    await expect(edit).toHaveFocus();
    await expect(edit).toHaveAccessibleName('Edit website');

    gitAccounts = [BOT, { ...BOT, id: 'ga_work', label: 'Work' }];
    chosen = true;
    send('git.updated');
    await waitFor(() => expect(added).toHaveTextContent('WorkChosen'), live);

    remotes = [{ id: 'r_nas', host: 'nas.lan', share: null }];
    send('source.updated');
    projects = [
      ...projects,
      {
        ...project,
        id: 'p_reports',
        name: 'reports',
        sourceKind: 'sftp',
        source: 'reports',
        remoteId: 'r_nas',
        defaultBranch: null,
        ci: undefined,
      },
    ];
    signal('project');
    const server = await canvas.findByText('nas.lan:reports', {}, live);
    await expect(server).toBeVisible();
  },
};

/** @type {StoryObj} */
export const CiState = {
  render: () => html`<${ProjectsPage} />`,
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Edit website' });

    const ci = {
      settings: { observe: true },
      current: { state: 'failing', sha: 'c'.repeat(40) },
    };
    projects = [{ ...project, ci }];
    send('ci.updated');
    const chip = await canvas.findByRole(
      'button',
      { name: 'CI failing, show the runs of website' },
      { timeout: 1000 }
    );
    await expect(chip).toBeVisible();
  },
};

/**
 * The repositories under Integrations follow the projects too, and the
 * keyboard stays on the row it was on.
 *
 * @type {StoryObj}
 */
export const Repositories = {
  beforeEach: () => {
    setQuery({ tab: 'projects' });
    return () => setQuery({ tab: null });
  },
  render: () => html`<${GitPanel} />`,
  play: async ({ canvas }) => {
    const row = await canvas.findByRole('row', { name: /^website/ });
    const edit = within(row).getByRole('button', { name: 'Edit' });
    edit.focus();

    projects = [{ ...project, id: 'p_api', name: 'api' }, project];
    signal('project');
    await canvas.findByRole('row', { name: /^api/ }, { timeout: 1000 });
    await expect(edit).toHaveFocus();
    await expect(edit.closest('tr')).toHaveTextContent('website');
  },
};

/**
 * A place that lists provider accounts, one of which is added elsewhere.
 *
 * @param {() => unknown} render - The place
 * @returns {StoryObj} The story
 */
const added = render => ({
  render: () => html`${render()}`,
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(canvasElement).toHaveTextContent('Work'));

    accounts = [account, { ...account, id: 'ac_spare', label: 'Spare' }];
    signal('account');

    await waitFor(() => expect(canvasElement).toHaveTextContent('Spare'), {
      timeout: 1000,
    });
  },
});

export const AccountPicker = added(
  () =>
    html`<${AccountChoice} target=${{ provider: 'claude' }} onChange=${fn()} />`
);
export const AgentAccounts = added(
  () => html`<${ProviderAccounts} onSignIn=${fn()} onDone=${fn()} />`
);
export const FirstAccount = added(() => html`<${AccountsStep} />`);

/**
 * The label it suggests stays free, also while the form is open.
 *
 * @type {StoryObj}
 */
export const AccountLabel = {
  beforeEach: () => {
    accounts = [{ ...account, label: 'Claude Code API key' }];
  },
  render: () => html`<${AccountForm} onDone=${fn()} />`,
  play: async ({ canvas }) => {
    await canvas.findByPlaceholderText('Claude Code API key 2');

    accounts = [...accounts, { ...account, label: 'Claude Code API key 2' }];
    signal('account');

    await canvas.findByPlaceholderText(
      'Claude Code API key 3',
      {},
      { timeout: 1000 }
    );
  },
};

/**
 * A job being written keeps its project and its text when a project that
 * sorts before it is added elsewhere, and when the list cannot be read.
 *
 * @type {StoryObj}
 */
export const FirstJob = {
  render: () =>
    html`<${DoneStep} checks=${{ project: true }} skipped=${new Set()} />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: /Queue a first job/ })
    );
    const prompt = await canvas.findByLabelText(/^Prompt/);
    await userEvent.type(prompt, 'Fix the footer');

    projects = [{ ...project, id: 'p_api', name: 'api' }, project];
    signal('project');
    await canvas.findByRole('option', { name: 'api' }, { timeout: 1000 });
    await expect(canvas.getByLabelText(/^Project/)).toHaveValue('website');
    await expect(prompt).toHaveValue('Fix the footer');

    reachable = false;
    signal('project');
    await waitFor(() => expect(failed).toBe(true));
    await expect(prompt).toBeVisible();
    await expect(prompt).toHaveValue('Fix the footer');
  },
};

/**
 * A job that is not written yet keeps the project the form opened with, or
 * its agent would work in a project nobody chose.
 *
 * @type {StoryObj}
 */
export const UntouchedJob = {
  render: () => html`<${QueuePage} />`,
  play: async ({ canvas }) => {
    const open = await canvas.findByRole('button', { name: 'Queue job' });
    await waitFor(() => expect(open).toBeEnabled());
    await userEvent.click(open);
    const dialog = canvas.getByRole('dialog', { name: 'Queue a job' });
    const picker = await within(dialog).findByLabelText(/^Project/);
    await expect(picker).toHaveValue('website');

    projects = [{ ...project, id: 'p_api', name: 'api' }, project];
    signal('project');
    await within(picker).findByRole(
      'option',
      { name: 'api' },
      { timeout: 1000 }
    );
    await expect(picker).toHaveValue('website');
  },
};

/**
 * Overrides being edited meet a change of the same ones made elsewhere: the
 * draft stays, and the person chooses.
 *
 * @type {StoryObj}
 */
export const OverridesDraft = {
  render: () => html`<${MergeProjects} />`,
  play: async ({ canvas }) => {
    const picker = await canvas.findByLabelText('Git project');
    await userEvent.selectOptions(picker, project.id);
    const override = await canvas.findByRole('button', {
      name: 'Change Most retries',
    });
    await userEvent.click(override);
    const retries = canvas.getByRole('spinbutton', { name: 'Most retries' });
    await userEvent.clear(retries);
    await userEvent.type(retries, '4');

    projects = [
      {
        ...project,
        version: 'b'.repeat(64),
        providerOverrides: { mergeQueue: { maxRetries: 2 } },
      },
    ];
    signal('project');

    await canvas.findByText(/changed elsewhere/, {}, { timeout: 1000 });
    await expect(retries).toHaveValue(4);
  },
};

/**
 * A question to the memories stays with the project it was typed for.
 *
 * @type {StoryObj}
 */
export const MemoryQuestion = {
  render: () => html`<${MemoryPage} />`,
  play: async ({ canvas }) => {
    const open = await canvas.findByRole('button', {
      name: 'Test memory retrieval',
    });
    await userEvent.click(open);
    const picker = await canvas.findByLabelText(/^Job project/);
    await waitFor(() => expect(picker).toHaveValue(project.id));
    await userEvent.type(canvas.getByLabelText('Task description'), 'Deploy');

    projects = [{ ...project, id: 'p_api', name: 'api' }, project];
    signal('project');
    await within(picker).findByRole(
      'option',
      { name: 'api' },
      { timeout: 1000 }
    );
    await expect(picker).toHaveValue(project.id);
  },
};

/**
 * The form for the first project or account stays open, with what was typed,
 * when one is added elsewhere.
 *
 * @param {() => unknown} render - The place
 * @param {{ field: RegExp, area: string, name: string }} form - A field of its
 * form, what is added elsewhere and its name
 * @returns {StoryObj} The story
 */
const firstOne = (render, { field, area, name }) => ({
  beforeEach: () => {
    projects = [];
    accounts = [];
  },
  render: () => html`${render()}`,
  play: async ({ canvas, canvasElement }) => {
    const input = await canvas.findByLabelText(field);
    await userEvent.type(input, 'typed');

    projects = [project];
    accounts = [account];
    signal(area);

    await waitFor(() => expect(canvasElement).toHaveTextContent(name), {
      timeout: 1000,
    });
    await expect(input).toBeVisible();
    await expect(input).toHaveFocus();
    await expect(input).toHaveValue('typed');
  },
});

export const TypingFirstProject = firstOne(() => html`<${ProjectStep} />`, {
  field: /^Name/,
  area: 'project',
  name: project.name,
});
export const TypingFirstAccount = firstOne(
  () => html`<${ProviderAccounts} onSignIn=${fn()} onDone=${fn()} />`,
  { field: /^Label/, area: 'account', name: account.label }
);

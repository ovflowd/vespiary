import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { mergeEntries, pending } from '../../lib/merge-queue.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { MergeList } from '../../pages/merge-queue.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { MergeBadge } from '../merge-badge.mjs';
import { Tabs, TabPanel } from '../tabs.mjs';
import { Badge, StateBadge } from '../ui.mjs';

export default {
  title: 'Pages/MergeQueue',
  component: MergeBadge,
  subcomponents: { MergeList, StateBadge },
};

const entries = [
  'rebasing',
  'checking',
  'needs decision',
  'landing',
  'waiting',
  'waiting',
  'landed',
  'failed',
].map((state, i) => ({
  id: `j_work_${i}`,
  review: `j_review_${i}`,
  state,
  head: 'e17ca239',
  base: 'bd72091a',
  candidate: i > 1 ? '26dab488' : undefined,
  priority: 0,
  depends: [],
  integration: `j_integration_${i}`,
  reason: state === 'failed' ? 'New failure in npm test' : undefined,
}));
const lane = {
  project: 'project',
  name: 'Dashboard',
  base: 'main',
  checks: [['npm', 'test']],
  entries,
  requireSignature: true,
};

/** @param {typeof lane & {paused?:boolean}} queue - Sample project */
function panel(queue) {
  return html`<${Tabs}
      label="Queue views"
      tabs=${[
        { id: 'jobs', label: 'Jobs' },
        {
          id: 'merge',
          label: html`Merge queue
            <${Badge} plain=${true}
              >${queue.entries.filter(pending).length}<//
            >`,
        },
      ]}
      value="merge"
      onChange=${() => {}}
    />
    <${TabPanel} id="merge"
      ><${MergeList} resource=${{ data: [queue] }}
    /><//> `;
}
export const Empty = { render: () => panel({ ...lane, entries: [] }) };
export const Several = { render: () => panel(lane) };
export const Paused = { render: () => panel({ ...lane, paused: true }) };
export const Badges = {
  render: () =>
    html`<div class="stack">
      ${mergeEntries([lane]).map(merge => html`<div><${StateBadge} state="succeeded" /> <${MergeBadge} job=${{ state: 'succeeded', merge }} /></div>`)}
    </div>`,
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof MergeList>} */
export const NotSetUp = {
  beforeEach: () => {
    const route = location.value;
    location.value = {
      path: '/queue',
      query: new URLSearchParams('project=Worker'),
    };
    return () => {
      location.value = route;
    };
  },
  render: () =>
    html`<${MergeList}
      resource=${{ data: [] }}
      projects=${[
        { id: 'p1', name: 'Dashboard', sourceKind: 'git' },
        { id: 'p2', name: 'Worker', sourceKind: 'git' },
        { id: 'p3', name: 'Files', sourceKind: 'path' },
      ]}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Merge queue is not set up')).toBeVisible();
    await expect(canvas.queryByRole('option', { name: 'Files' })).toBeNull();
    const picker = canvas.getByRole('combobox', { name: 'Project' });
    await expect(picker).toHaveValue('p2');
    await userEvent.selectOptions(picker, 'p1');
    await expect(
      canvas.getByRole('link', { name: 'Open Git settings' })
    ).toHaveAttribute('href', '#/projects?edit=p1');
    await userEvent.selectOptions(picker, 'p2');
    await expect(
      canvas.getByRole('link', { name: 'Open Git settings' })
    ).toHaveAttribute('href', '#/projects?edit=p2');
  },
};

const project = {
  id: 'p2',
  name: 'Worker',
  sourceKind: 'git',
  source: 'https://github.com/team/worker.git',
  defaultBranch: 'main',
  pushBranches: false,
  labels: [],
  createdAt: Date.now(),
};
const account = { id: 'work', label: 'Work account', host: 'github.com' };
const write = fn();
let mappings = Promise.withResolvers();

/** Follow the setup link through the dashboard router. */
const SetupRoute = () =>
  location.value.path === '/projects'
    ? html`<${ProjectsPage} />`
    : html`<${MergeList} resource=${{ data: [] }} projects=${[project]} />`;

/**
 * Serve the project immediately and let the story release its Git mapping.
 * @param {string} routePath - Initial dashboard route
 * @param {string | null} [initial] - Initially mapped account
 */
const setupProject = (routePath, initial = account.id) => {
  let accountId = initial;
  const saved = { ...project };
  const previous = window.location.href;
  const route = location.value;
  const real = globalThis.fetch;
  navigate(routePath, { replace: true });
  mappings = Promise.withResolvers();
  write.mockClear();
  /** @type {Record<string, unknown>} */
  const responses = {
    '/projects': { projects: [saved] },
    '/git/accounts': { accounts: [account] },
    '/settings/schema': { sections: { mergeQueue: { properties: {} } } },
  };
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('/api/v1/')) {
      return real(input, init);
    }
    const path = String(input).slice('/api/v1'.length);
    if (init?.method !== 'GET') {
      const body = JSON.parse(String(init?.body));
      write(init?.method, path, body);
      if (path === '/projects/p2' && 'gitAccount' in body) {
        saved.source = body.source;
        accountId = body.gitAccount;
      }
      return Response.json({});
    }
    if (path === '/git/mappings') {
      await mappings.promise;
      return Response.json({
        projects: [
          {
            projectId: project.id,
            repo: saved.source,
            accountFrom: accountId ? 'mapping' : null,
            accountId,
          },
        ],
      });
    }
    return Response.json(responses[path] ?? {});
  };
  return () => {
    globalThis.fetch = real;
    window.history.replaceState(null, '', previous);
    location.value = route;
  };
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof MergeList>} */
export const DelayedMappings = {
  render: () => html`<${SetupRoute} />`,
  beforeEach: () => setupProject('/queue?view=merge'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const link = canvas.getByRole('link', { name: 'Open Git settings' });
    await expect(link).toHaveAttribute('href', '#/projects?edit=p2');
    navigate(link.getAttribute('href')?.slice(1) ?? '', { replace: true });
    const dialog = await canvas.findByRole('dialog', { name: 'Edit Worker' });
    const form = within(dialog);
    const earlySave = form.queryByRole('button', { name: 'Save' });
    mappings.resolve(undefined);
    await canvas.findByText('chosen');
    const selection = form.getByRole('combobox', { name: 'Git account' });
    await userEvent.click(
      form.getByRole('checkbox', { name: /Push job branches/ })
    );
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    await expect(write.mock.calls).toEqual([
      [
        'PATCH',
        '/projects/p2',
        expect.objectContaining({ pushBranches: true }),
      ],
    ]);
    await expect(write.mock.calls[0][2]).not.toHaveProperty('gitAccount');
    await expect(earlySave).toBeNull();
    await expect(selection).toHaveValue(account.id);
  },
};

/**
 * The host default is intentional when selected or moving to a new host.
 * @param {boolean} move - Change the URL instead of the account
 * @returns {import('@storybook/preact-vite').StoryObj<typeof ProjectsPage>} The edit
 */
const useDefault = move => ({
  render: () => html`<${ProjectsPage} />`,
  beforeEach: () => {
    const cleanup = setupProject('/projects?edit=p2');
    mappings.resolve(undefined);
    return cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const selection = await canvas.findByRole('combobox', {
      name: 'Git account',
    });
    await expect(selection).toHaveValue(account.id);
    if (move) {
      const url = canvas.getByRole('textbox', { name: 'Repository URL' });
      await userEvent.clear(url);
      await userEvent.type(url, 'https://gitlab.com/team/worker.git');
    } else {
      await userEvent.selectOptions(selection, '');
    }
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    await expect(write.mock.calls).toEqual([
      [
        'PATCH',
        '/projects/p2',
        expect.objectContaining({
          source: move ? 'https://gitlab.com/team/worker.git' : project.source,
          gitAccount: null,
        }),
      ],
    ]);
  },
});

export const UseHostDefault = useDefault(false);
export const MoveRepository = useDefault(true);

/** @type {import('@storybook/preact-vite').StoryObj<typeof ProjectsPage>} */
export const AssignThenMove = {
  render: () => html`<${ProjectsPage} />`,
  beforeEach: () => {
    const cleanup = setupProject('/projects?edit=p2', null);
    mappings.resolve(undefined);
    return cleanup;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = { name: 'Git account' };
    const selection = await canvas.findByRole('combobox', field);
    await expect(selection).toHaveValue('');
    await userEvent.selectOptions(selection, account.id);
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    await canvas.findByText('chosen');
    await userEvent.click(canvas.getByRole('button', { name: 'Edit Worker' }));
    const reopened = await canvas.findByRole('combobox', field);
    await expect(reopened).toHaveValue(account.id);
    const url = canvas.getByRole('textbox', { name: 'Repository URL' });
    await userEvent.clear(url);
    await userEvent.type(url, 'https://gitlab.com/team/worker.git');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    await expect(write).toHaveBeenLastCalledWith(
      'PATCH',
      '/projects/p2',
      expect.objectContaining({
        source: 'https://gitlab.com/team/worker.git',
        gitAccount: null,
      })
    );
    await canvas.findByText('none');
    await expect(canvas.queryByText('chosen')).toBeNull();
  },
};

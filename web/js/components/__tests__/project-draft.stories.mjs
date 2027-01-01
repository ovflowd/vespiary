import { useState } from 'preact/hooks';
import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { FOLDER_QUEUE } from '../../lib/folder-queue.mjs';
import { html } from '../../lib/html.mjs';
import { EditProject } from '../../pages/projects/edit-project.mjs';
import { MergeProjects } from '../../pages/settings/merge-project.mjs';
import { Modal } from '../dialog.mjs';
import { DraftProvider } from '../draft-status.mjs';
import { saveWithoutEnter } from './pending-chip.mjs';
import { policySettings } from './policy-settings.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const project = {
  id: 'p1',
  name: 'demo',
  sourceKind: 'git',
  source: 'https://github.com/acme/demo.git',
  defaultBranch: 'main',
  labels: [],
  providerOverrides: {},
  revision: 1,
  pushBranches: false,
  setupCommand: '',
  createdAt: 1,
};
const folder = {
  ...project,
  id: 'p2',
  name: 'notes',
  sourceKind: 'path',
  source: '/srv/notes',
};
const git = {
  accountReady: true,
  accounts: [{ id: 'a1', host: 'github.com', label: 'Work account' }],
  rows: new Map(),
  remotes: new Map(),
};
const patch = fn();
const mapping = fn();

/**
 * Switch between the full editor and the queue panel within a session.
 * @returns {VNode} Markup for the draft provider.
 */
function ProjectAndQueue() {
  const [editing, edit] = useState(true);
  return html`<${DraftProvider} scope="project-queue-story">
    <button type="button" onClick=${() => edit(!editing)}>
      ${editing ? 'Show project overrides' : 'Edit project'}
    </button>
    ${
      editing
        ? html`<${EditProject}
            project=${project}
            icon="github"
            git=${git}
            onDone=${() => {}}
            onCancel=${() => {}}
          />`
        : html`<${MergeProjects} />`
    }
  <//>`;
}

/**
 * Whether a story shows the queue settings, and what else is listed there.
 * @param {string} id - Story
 * @returns {{ queueStory: boolean; others: { id: string; name: string; sourceKind: string; source: string; defaultBranch: string; labels: never[]; providerOverrides: {}; revision: number; pushBranches: boolean; setupCommand: string; createdAt: number }[] }} Whether a story shows the queue settings, and what else is listed there.
 */
function listing(id) {
  const folders = id.endsWith('--folder-project');
  return {
    queueStory: folders || id.endsWith('--queue-only'),
    others: folders ? [folder] : [],
  };
}

/** @type {Meta<typeof EditProject>} */
export default {
  title: 'Forms/ProjectDraft',
  component: EditProject,
  beforeEach: ({ id }) => {
    const fetch = globalThis.fetch;
    const { queueStory, others } = listing(id);
    let remote = project;
    patch.mockClear();
    mapping.mockClear();
    globalThis.fetch = async (input, config) => {
      const url = new URL(String(input), window.location.href);
      if (url.pathname.endsWith('/projects') && queueStory) {
        return Response.json({ projects: [remote, ...others] });
      }
      const policy = policySettings(url.pathname);
      if (policy) {
        return policy;
      }
      if (url.pathname.endsWith('/projects/p1') && config?.method !== 'PATCH') {
        return Response.json({ ...remote, installCommand: ['npm', 'ci'] });
      }
      if (url.pathname.endsWith('/projects/p1')) {
        const data = JSON.parse(String(config?.body));
        patch(data);
        remote = { ...project, ...data, revision: 2 };
        return Response.json(remote);
      }
      if (
        url.pathname.endsWith('/git/mappings/p1') &&
        config?.method === 'PUT'
      ) {
        mapping(JSON.parse(String(config.body)));
        return mapping.mock.calls.length === 1
          ? Response.json(
              {
                error: {
                  code: 'E_NETWORK',
                  message: 'Git service unavailable',
                },
              },
              { status: 503 }
            )
          : Response.json({ accountId: 'a1' });
      }
      return fetch(input, config);
    };
    return () => {
      globalThis.fetch = fetch;
    };
  },
  render: () =>
    html`<${DraftProvider} scope="project-draft-story"
      ><${EditProject}
        project=${project}
        icon="github"
        git=${git}
        onDone=${() => {}}
        onCancel=${() => {}}
    /><//>`,
};

/** @type {StoryObj<typeof EditProject>} */
export const CleanupFilterKeepsDraft = {
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValueOnce({
      remove: [],
      keep: [
        { name: 'jobs/alpha', reason: 'retention period' },
        { name: 'jobs/beta', reason: 'retention period' },
      ],
    });
    return () => {
      post.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const branch = await canvas.findByLabelText('Default branch');
    await userEvent.clear(branch);
    await userEvent.type(branch, 'trunk');
    const save = canvas.getByRole('button', { name: /^Save$/ });
    await expect(save).toBeEnabled();

    const preview = await canvas.findByRole('button', {
      name: 'Preview cleanup',
    });
    await userEvent.click(preview);
    const modal = await canvas.findByRole('dialog', {
      name: 'Preview cleanup',
    });
    const dialog = within(modal);
    await userEvent.click(dialog.getByText('Kept (2)'));
    const filter = dialog.getByRole('searchbox', { name: 'Filter branches' });
    await userEvent.type(filter, 'alpha{Enter}');
    await waitFor(() => expect(dialog.queryByText('jobs/beta')).toBeNull());
    await expect(patch).not.toHaveBeenCalled();
    await expect(dialog.getByText('jobs/alpha')).toBeVisible();
    await expect(branch).toHaveValue('trunk');
    await expect(save).toBeEnabled();
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const PartialSaveRetry = {
  play: async ({ canvas }) => {
    const branch = await canvas.findByLabelText('Default branch');
    await userEvent.clear(branch);
    await userEvent.type(branch, 'trunk');
    await userEvent.selectOptions(canvas.getByLabelText('Git account'), 'a1');
    const save = canvas.getByRole('button', { name: /^Save$/ });
    await userEvent.click(save);
    const error = await canvas.findByRole('alert');
    await expect(error).toHaveTextContent(
      'Project settings saved. Git mapping failed.'
    );
    await expect(branch).toHaveValue('trunk');
    await expect(patch).toHaveBeenCalledExactlyOnceWith({
      defaultBranch: 'trunk',
    });
    await userEvent.click(save);
    await waitFor(() => expect(mapping).toHaveBeenCalledTimes(2));
    await expect(patch).toHaveBeenCalledTimes(1);
    await expect(save).toBeDisabled();
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const QueueOnly = {
  render: () => html`<${ProjectAndQueue} />`,
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByLabelText('Default branch'), '-draft');
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'Labels' }),
      'unfinished label'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Show project overrides' })
    );
    const projects = await canvas.findByLabelText('Git project');
    await waitFor(() =>
      expect(canvas.getByRole('option', { name: 'demo' })).toBeVisible()
    );
    await userEvent.selectOptions(projects, 'p1');
    const save = await canvas.findByRole('button', {
      name: 'Save',
    });
    await expect.soft(save).toBeDisabled();
    const enabled = await canvas.findByRole('switch', { name: 'Enabled' });
    await userEvent.click(enabled);
    await userEvent.click(save);
    await waitFor(() =>
      expect(patch).toHaveBeenCalledExactlyOnceWith({
        providerOverrides: { gitPolicy: {}, mergeQueue: { enabled: true } },
      })
    );
    await waitFor(() => expect(save).toBeDisabled());
    await userEvent.click(canvas.getByRole('button', { name: 'Edit project' }));
    await expect(canvas.getByLabelText('Default branch')).toHaveValue(
      'main-draft'
    );
    await expect(canvas.getByRole('textbox', { name: 'Labels' })).toHaveValue(
      'unfinished label'
    );
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const FolderProject = {
  render: () =>
    html`<${DraftProvider} scope="folder-project-story"
      ><${MergeProjects} /><${EditProject}
        project=${folder}
        icon="folder"
        git=${git}
        onDone=${() => {}}
        onCancel=${() => {}}
    /><//>`,
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(canvas.getAllByText(`${FOLDER_QUEUE}.`)).toHaveLength(2)
    );
    await expect(
      canvas.queryByRole('option', { name: 'notes' })
    ).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const MemoryOnlyPending = {
  play: async ({ canvas }) => {
    const queue = await canvas.findByRole('region', { name: 'Merge queue' });
    const override = within(queue).getByRole('button', {
      name: 'Change Check commands',
    });
    await userEvent.click(override);
    await userEvent.click(canvas.getByRole('button', { name: 'npm test' }));
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'check 1' }),
      ' "draft-command-marker'
    );
    const stored = Object.keys(sessionStorage)
      .filter(key => key.includes('project-draft-story'))
      .map(key => sessionStorage.getItem(key));
    expect(stored.join('')).not.toContain('draft-command-marker');
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const InstallStep = {
  play: async ({ canvas }) => {
    const queue = await canvas.findByRole('region', { name: 'Merge queue' });
    const checks = within(queue).getByRole('group', { name: 'Check commands' });
    const row = within(checks);
    await userEvent.click(
      row.getByRole('button', { name: 'Change Check commands' })
    );
    await userEvent.click(row.getByRole('button', { name: 'npm test' }));
    const offer = await row.findByRole('button', { name: 'Add npm ci' });
    await userEvent.click(offer);
    await expect(row.getByRole('textbox', { name: 'check 1' })).toHaveValue(
      'npm ci'
    );
    await expect(row.getByRole('textbox', { name: 'check 2' })).toHaveValue(
      'npm test'
    );
    await expect(row.queryByRole('button', { name: 'Add npm ci' })).toBeNull();
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const PendingWorkflow = {
  render: () =>
    html`<${EditProject}
      project=${{ ...project, ci: { settings: { workflows: [], observe: true, notify: false } } }}
      icon="github"
      git=${git}
      onDone=${fn()}
      onCancel=${fn()}
    />`,
  play: async ({ canvasElement }) => {
    await saveWithoutEnter(canvasElement, 'Workflows to watch', 'Build');
    await expect(patch).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const FolderProjectTrust = {
  render: () =>
    html`<${DraftProvider} scope="folder-project-story"
      ><${EditProject}
        project=${{ ...project, sourceKind: 'path', source: '/srv/projects/demo' }}
        icon="local"
        git=${git}
        onDone=${fn()}
        onCancel=${fn()}
    /><//>`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('textbox', { name: 'Path' })
    ).toHaveAccessibleDescription(/only for jobs you trust/);
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const JobBranchPatterns = {
  render: () =>
    html`<${DraftProvider} scope="job-branches-story"
      ><${EditProject}
        project=${{ ...project, pushBranches: true, providerOverrides: { jobBranchPatterns: ['feat/ui-*', 'fix/api-*'] } }}
        icon="github"
        git=${git}
        onDone=${fn()}
        onCancel=${fn()}
    /><//>`,
  play: async ({ canvas }) => {
    await expect(canvas.getByLabelText('Job branch patterns')).toHaveValue(
      'feat/ui-*, fix/api-*'
    );
  },
};

/** @type {StoryObj<typeof EditProject>} */
export const SaveCpuDefaults = {
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByLabelText('CPU cores per job'), '1.5');
    await userEvent.type(
      canvas.getByLabelText('CPU cores for check jobs'),
      '3'
    );
    await userEvent.type(canvas.getByLabelText('CPU affinity'), '0-3');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOverrides: expect.objectContaining({
            cpu: { cores: 1.5, checkCores: 3, affinity: '0-3' },
          }),
        })
      )
    );
  },
};

/** The switch says what it does, and why nothing starts in this cluster.
 *
 * @type {StoryObj<typeof EditProject>}
 */
export const RepairCi = {
  render: () =>
    html`<${DraftProvider} scope="repair-ci-story">
      <${EditProject}
        project=${{
          ...project,
          providerOverrides: { ciRepair: { enabled: true } },
          ci: {
            settings: { observe: true, notify: true, workflows: [] },
            repairsWait:
              'CI repairs wait: build-2 runs Vespiary 0.2.0. Update it, or remove it if it is gone for good',
          },
        }}
        icon="github"
        git=${git}
        onDone=${() => {}}
        onCancel=${() => {}}
      />
    <//>`,
  play: async ({ canvas }) => {
    const box = await canvas.findByRole('checkbox', {
      name: /Repair CI without being asked/,
    });
    await expect(box).toBeChecked();
    await expect(canvas.getByText(/build-2 runs Vespiary/)).toBeVisible();
    box.scrollIntoView({ block: 'center' });
  },
};

/** An admin of the project says who has to approve its landings, and may
 * loosen that. What is an owner's stays greyed.
 *
 * @type {StoryObj<typeof EditProject>}
 */
export const ProjectAdmin = {
  parameters: {
    rights: {
      admin: false,
      actions: ['manage', 'land'],
      projects: ['p1'],
      groups: [{ permissions: ['manage', 'land'], projects: ['p1'] }],
    },
  },
  beforeEach: () => {
    const put = spyOn(api, 'put').mockResolvedValue({
      ...project,
      providerOverrides: {
        rules: { minApprovals: 2, countOwnApprovals: true },
      },
      revision: 2,
      orchestratorApproval: { own: true, allowed: true },
    });
    return () => put.mockRestore();
  },
  play: async ({ canvas }) => {
    const needed = await canvas.findByLabelText('Approvals needed');
    await expect(needed).toBeEnabled();
    await expect(
      canvas.getByText(/whoever\s+manages this project can change it here/)
    ).toBeVisible();
    await expect(canvas.getByLabelText('Setup command')).toBeDisabled();
    await userEvent.selectOptions(needed, '2');
    await userEvent.selectOptions(
      canvas.getByLabelText('Approvals of people who had a part count'),
      'true'
    );
    await userEvent.selectOptions(
      canvas.getByLabelText('Allow orchestrator to approve'),
      'true'
    );
    await userEvent.click(canvas.getByRole('button', { name: /^Save$/ }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        '/projects/p1/orchestrator-approval',
        { on: true }
      )
    );
    await expect(patch).toHaveBeenCalledExactlyOnceWith({
      providerOverrides: {
        rules: { minApprovals: 2, countOwnApprovals: true },
      },
    });
  },
};

/** What scrolls behind the footer of a long dialog shows nowhere beside it,
 * also where a letter or a hover background reaches past the fields.
 * @type {StoryObj<typeof EditProject>} */
export const FooterOfALongDialog = {
  render: () =>
    html`<${DraftProvider} scope="project-footer-story"
      ><${Modal} open wide title="Edit web" onClose=${() => {}}
        ><${EditProject}
          project=${project}
          icon="github"
          git=${git}
          onDone=${() => {}}
          onCancel=${() => {}} /><//
    ><//>`,
  play: async ({ canvas }) => {
    const save = await canvas.findByRole('button', { name: 'Save' });
    const footer = /** @type {Element} */ (save.closest('.actions'));
    await waitFor(() =>
      expect(getComputedStyle(footer).position).toBe('sticky')
    );
    await expect(getComputedStyle(footer).boxShadow).toMatch(
      /-8px 0px 0px.*, .* 8px 0px 0px/
    );
  },
};

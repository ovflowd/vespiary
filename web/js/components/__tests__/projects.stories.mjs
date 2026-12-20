import { useState } from 'preact/hooks';
import { expect, fireEvent, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { policySettings } from './policy-settings.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof ProjectsPage>} */
export default {
  title: 'Pages/Projects',
  component: ProjectsPage,
};

/**
 * Exercise the editor after a project PATCH succeeds and the account PUT fails.
 * @param {'retry' | 'reopen'} recovery - How to recover from the mapping error
 * @returns {StoryObj<typeof ProjectsPage>} Partial save scenario
 */
const partialSave = recovery => ({
  render: () => {
    const [opened, open] = useState(false);
    return opened
      ? html`<${ProjectsPage} />`
      : html`<button onClick=${() => open(true)}>Open projects</button>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const originalOverrides = { claude: 'opus' };
    let project = {
      id: 'demo',
      name: 'Demo',
      version: 'a'.repeat(64),
      sourceKind: 'git',
      source: 'https://github.com/org/demo.git',
      labels: [],
      createdAt: 1,
      setupCommand: null,
      pushBranches: false,
      providerOverrides: originalOverrides,
    };
    let patchCount = 0;
    let mappingFailed = false;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      const policy = policySettings(path);
      if (policy) {
        return policy;
      }
      if (path.endsWith('/projects')) {
        return Response.json({ projects: [project] });
      }
      if (path.endsWith('/projects/demo') && init?.method === 'PATCH') {
        const { expectedVersion, ...changes } = JSON.parse(String(init.body));
        if (expectedVersion !== project.version) {
          return Response.json(
            { error: { message: 'Project changed' } },
            { status: 409 }
          );
        }
        patchCount += 1;
        project = {
          ...project,
          ...changes,
          version: String(patchCount).repeat(64),
        };
        return Response.json(project);
      }
      if (path.endsWith('/git/accounts')) {
        return Response.json({
          accounts: [{ id: 'ga_work', host: 'github.com', label: 'Work' }],
        });
      }
      if (path.endsWith('/git/mappings/demo') && !mappingFailed) {
        mappingFailed = true;
        return Response.json(
          { error: { message: 'Git mapping temporarily unavailable' } },
          { status: 503 }
        );
      }
      return Response.json({});
    };

    /** @param {string} name - Button label */
    const click = async name => {
      const button = await canvas.findByRole('button', { name });
      await userEvent.click(button);
    };
    try {
      await click('Open projects');
      await click('Edit Demo');
      const policy = await canvas.findByLabelText('Git policy overrides');
      await userEvent.type(canvas.getByLabelText('Setup command'), 'npm ci');
      await userEvent.selectOptions(
        canvas.getByLabelText('Git account'),
        'ga_work'
      );
      if (recovery === 'retry') {
        fireEvent.input(policy, { target: { value: '{"retentionDays":30}' } });
      }
      await click('Save');
      const error = await canvas.findByText(
        'Git mapping temporarily unavailable'
      );
      await expect(error).toBeVisible();
      if (recovery === 'retry') {
        await expect(project.providerOverrides).toEqual({
          ...originalOverrides,
          gitPolicy: { retentionDays: 30 },
        });
        fireEvent.input(policy, { target: { value: '{}' } });
      } else {
        await click('Cancel');
        await click('Edit Demo');
        const setup = canvas.getByLabelText('Setup command');
        await expect(setup).toHaveValue('npm ci');
        await userEvent.type(setup, ' --ignore-scripts');
      }
      await click('Save');
      const edit = await canvas.findByRole('button', { name: 'Edit Demo' });
      await expect(edit).toBeVisible();
      await expect(patchCount).toBe(2);
      await expect(project.providerOverrides).toEqual(originalOverrides);
      await expect(project.setupCommand).toBe(
        recovery === 'retry' ? 'npm ci' : 'npm ci --ignore-scripts'
      );
    } finally {
      globalThis.fetch = real;
    }
  },
});

export const RetryRestoresGitPolicy = partialSave('retry');
export const ReopenUsesSavedProject = partialSave('reopen');

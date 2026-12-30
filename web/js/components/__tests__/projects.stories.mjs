import { useState } from 'preact/hooks';
import { expect, fireEvent, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { WritesPanel } from '../../pages/projects/writes-panel.mjs';
import { policySettings } from './policy-settings.mjs';
import layout from './story-layout.module.css';
import { expectTableFits } from './table-fits.mjs';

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
        fireEvent.input(canvas.getByLabelText('Job branch patterns'), {
          target: { value: 'feat/ui-*, fix/api-*' },
        });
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
          jobBranchPatterns: ['feat/ui-*', 'fix/api-*'],
          gitPolicy: { retentionDays: 30 },
        });
        fireEvent.input(canvas.getByLabelText('Job branch patterns'), {
          target: { value: '' },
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

/** The badge of the known problems opens their list, and the state the runs.
 *
 * @type {StoryObj<typeof ProjectsPage>}
 */
export const BranchState = {
  beforeEach: () => {
    const real = globalThis.fetch;
    const settings = { observe: true, notify: true, workflows: [] };
    const project = {
      id: 'demo',
      name: 'Demo',
      sourceKind: 'git',
      source: 'https://github.com/org/demo.git',
      defaultBranch: 'main',
      labels: [],
      createdAt: 1,
      knownChecks: 1,
      ci: { settings, branch: 'main', problem: 'Could not read CI.' },
    };
    const location = { file: 'src/save.test.mjs', symbol: 'saves', line: 1 };
    const item = { id: 'f1', reports: 2, seenAt: 1, finding: { location } };
    globalThis.fetch = async input => {
      const path = String(input);
      if (path.includes('/followups')) {
        return Response.json({ items: [item] });
      }
      return Response.json(
        path.endsWith('/projects') ? { projects: [project] } : {}
      );
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvas }) => {
    const problems = await canvas.findByRole('button', {
      name: '1 known problem, show the list of Demo',
    });
    await userEvent.click(problems);
    const found = await canvas.findByText('src/save.test.mjs#saves');
    await expect(found).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Close' }));
    await userEvent.click(canvas.getByRole('button', { name: /^CI unknown/ }));
    const runs = await canvas.findByRole('heading', { name: 'CI · Demo' });
    await expect(runs).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Close' }));
  },
};

const DAY = 86_400_000;
const LISTED = [
  {
    id: 'p_1',
    name: 'billing-api',
    source: 'https://github.com/example-org/billing-api.git',
    sourceKind: 'git',
    defaultBranch: 'main',
    pushBranches: true,
    setupCommand: 'npm ci',
    labels: ['backend', 'payments'],
    createdAt: Date.now() - 46 * DAY,
  },
  {
    id: 'p_2',
    name: 'marketing-site-with-a-long-name',
    source: 'https://gitlab.example.org/web/marketing-site.git',
    sourceKind: 'git',
    defaultBranch: 'release/2027-first-quarter',
    labels: [],
    createdAt: Date.now() - 3 * DAY,
  },
  {
    id: 'p_3',
    name: 'brand-assets',
    source: 'smb://nas/design',
    sourceKind: 'smb',
    labels: [],
    createdAt: Date.now() - 9 * DAY,
  },
];
const JOB = 'j_01ma2q7c8kx4t9v3m5n6p7';
const WRITES = [
  {
    id: 'w_1',
    projectId: 'p_1',
    jobId: JOB,
    state: 'applied',
    changes: [],
    conflicts: [],
    skipped: [],
    updatedAt: Date.now() - DAY,
  },
];

/**
 * Serves both tables of the page.
 * @returns {() => void} Callback that runs the deferred operation.
 */
const serveTables = () => {
  const real = globalThis.fetch;
  globalThis.fetch = async input => {
    const path = String(input);
    if (path.includes('/sources/writes')) {
      return Response.json({ writes: WRITES });
    }
    if (path.includes('/jobs?')) {
      return Response.json({
        jobs: [{ id: JOB, title: 'Correct the prices of 2027' }],
      });
    }
    return Response.json(
      path.endsWith('/projects') ? { projects: LISTED } : {}
    );
  };
  return () => {
    globalThis.fetch = real;
  };
};

/** Every column and button is in view, on a phone and beside the sidebar of a
 * small laptop.
 * @type {StoryObj<typeof ProjectsPage>} */
export const Table = {
  beforeEach: serveTables,
  render: () =>
    html`<div class=${layout.overviewFrame}><${ProjectsPage} /></div>`,
  play: async ({ canvas, canvasElement }) => {
    const edit = await canvas.findByRole('button', {
      name: 'Edit billing-api',
    });
    await expect(edit).toBeVisible();
    await expect(canvas.getByText('No push')).toBeVisible();
    // On a phone, a label without a value would lie on the next one.
    for (const cell of canvasElement.querySelectorAll('tbody [data-label]')) {
      if (cell.getClientRects().length) {
        await expect(cell).not.toBeEmptyDOMElement();
        await expect(cell.getBoundingClientRect().height).toBeGreaterThan(12);
      }
    }
    await expectTableFits(canvasElement);
  },
};

/** @type {StoryObj<typeof ProjectsPage>} */
export const WriteBacks = {
  beforeEach: serveTables,
  render: () => html`<${WritesPanel} />`,
  play: async ({ canvas, canvasElement }) => {
    const job = await canvas.findByRole('link', {
      name: 'Correct the prices of 2027',
    });
    await expect(job).toHaveAttribute('href', `#/jobs/${JOB}`);
    await expect(canvas.queryByText(JOB)).toBeNull();
    await expectTableFits(canvasElement);
  },
};

/** @type {StoryObj<typeof ProjectsPage>} */
export const ShadowRules = {
  beforeEach: () => {
    const real = globalThis.fetch;
    const project = {
      id: 'demo',
      name: 'Demo',
      sourceKind: 'git',
      source: 'https://example.test/a/b',
      labels: [],
      createdAt: 1,
      providerOverrides: { checkSelection: { checks: [] } },
    };
    globalThis.fetch = async input => {
      const path = String(input);
      if (path.endsWith('/check-rules')) {
        return Response.json({
          canDecide: true,
          rules: [
            {
              kind: 'docs',
              digest: 'a',
              status: 'draft',
              why: 'Only documentation readers need these pages.',
              by: 'person:Ana',
              match: ['docs/**/*.md'],
              selects: ['unit'],
              required: { probes: 0 },
              missing: { probes: 0, jobs: 2, failures: 1 },
              probes: 0,
              count: 38,
              omitted: 1,
              misses: [{ check: 'upgrade', job: 'example' }],
            },
            {
              kind: 'services',
              digest: 'b',
              status: 'draft',
              why: 'The tests import what they read.',
              by: 'person:Ana',
              match: ['src/services/**/*.mjs'],
              except: ['src/services/types.d.ts'],
              selects: ['unit'],
              narrow: { adapter: 'node-es-modules' },
              guards: ['one-directory'],
              required: { probes: 26 },
              missing: { probes: 17, jobs: 24, failures: 4 },
              probes: 9,
              count: 210,
              omitted: 1,
              omittedTests: 300,
              misses: [],
              unclear: 5,
              lastProof: { job: 'proof', state: 'paused', caught: 9 },
            },
            {
              kind: 'pages',
              digest: 'c',
              status: 'draft',
              why: 'Only the link test reads these.',
              by: 'person:Ana',
              match: ['guide/**/*.md'],
              selects: ['unit'],
              required: { probes: 0 },
              missing: { probes: 0, jobs: 24, failures: 3 },
              probes: 0,
              count: 12,
              omitted: 0,
              misses: [],
            },
          ],
        });
      }
      return Response.json(
        path.endsWith('/projects') ? { projects: [project] } : {}
      );
    };
    return () => {
      globalThis.fetch = real;
      setQuery({ checks: null });
    };
  },
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', {
      name: 'Check rules for Demo',
    });
    await expect(link).toHaveAttribute('href', '#/projects?checks=demo');
    // Following it would load another page in place of the story.
    setQuery({ checks: 'demo' });
    const miss = await canvas.findByText('Missed a failure in upgrade');
    await expect(miss).toBeVisible();
    const trust = canvas.getAllByRole('button', { name: 'Trust' });
    for (const item of trust) {
      await expect(item).toBeDisabled();
    }
    const [missed, services, pages] = canvas.getAllByRole('button', {
      name: 'Probe',
    });
    await expect(missed).toBeDisabled();
    await expect(services).toBeEnabled();
    await expect(pages).toBeDisabled();
    await expect(
      canvas.getByText(/9 of 26 probes done.*goes on from there/)
    ).toBeVisible();
    await expect(canvas.getByText('17 more probes')).toBeVisible();
  },
};

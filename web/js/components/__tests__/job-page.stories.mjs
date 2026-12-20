import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { JobFileTabs, ResultBody } from '../../pages/job.mjs';
import { JobDetailsCard, JobTimeline } from '../../pages/job/job-details.mjs';
import { JobHeader, PromptCard } from '../../pages/job/job-header.mjs';
import { LogPanel } from '../../pages/job/log-view.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { JobActions } from '../job-actions.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/** A finished job as GET /jobs/:id returns it. */
const JOB = {
  id: 'j_01ma29xsncq7zacrbqwq90',
  title: 'Fix the flaky checkout total test',
  state: 'succeeded',
  kind: 'task',
  projectId: 'p_01ma1x',
  provider: 'codex',
  model: 'gpt-5.5',
  accountId: 'acc_me',
  mode: 'rw',
  branch: 'vespiary/j_01ma29xsncq7zacrbqwq90',
  baseRef: 'main',
  metadata: {
    worktree: '/var/lib/vespiary/worktrees/acme-web/j_01ma29xsncq7zacrbqwq90',
  },
  leaseNode: 'n_01ma29xsncq7zacrbqwq90',
  nodeAffinity: null,
  pid: 8762,
  priority: 0,
  position: null,
  attempts: 1,
  maxAttempts: 3,
  labels: [],
  prompt:
    'Fix the flaky checkout total test.\n\nIt fails about one run in ten on CI: find why, fix the cause and not the test, and say what you changed.',
  createdAt: Date.now() - 30 * MINUTE,
  createdBy: 'main',
};

const PROJECT = {
  id: JOB.projectId,
  name: 'acme-web',
  sourceKind: 'git',
  source: 'git@github.com:acme/web.git',
};

const SETUP = `[vespiary] setup: pnpm install --frozen-lockfile
Lockfile is up to date, resolution step is skipped
Packages: +412
Progress: resolved 412, reused 412, downloaded 0, added 412, done
Done in 3.1s
[vespiary] setup exited with code 0 after 3.4 s`;

const RESULT = `## Fixed

The total rounded each line before summing. It now sums in cents and rounds once.

- \`src/checkout/total.ts\`: sum in integer cents
- \`test/checkout.test.ts\`: a case with three items at 0.10`;

/** @type {Meta<typeof JobHeader>} */
export default {
  decorators: [story => html`${story()}<${ConfirmHost} />`],
  title: 'Pages/Job',
  component: JobHeader,
};

/** @type {StoryObj<typeof JobHeader>} */
export const RequestedBy = {
  render: () =>
    html`<${JobTimeline}
      job=${{ ...JOB, createdBy: 'passkey:Laptop', requesterPersonId: 'person_story' }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Claudio' })).toHaveAttribute(
      'href',
      '#/people?person=person_story'
    );
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const Header = {
  render: () =>
    html`<${JobHeader} job=${JOB}>
      <${JobActions} labelled job=${JOB} reload=${() => {}} />
    <//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('navigation', { name: 'Breadcrumb' })
    ).toHaveTextContent(JOB.id);
    await expect(
      canvas.getByRole('button', { name: 'Copy job id' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderRunning = {
  render: () => {
    const job = { ...JOB, state: 'running' };

    return html`<${JobHeader} job=${job}>
      <${JobActions} labelled job=${job} reload=${() => {}} />
    <//>`;
  },
};

/**
 * The node by name, linking to the Nodes page, its id in a tooltip; the
 * branch and worktree on one line each, cut in the middle.
 *
 * @type {StoryObj<typeof JobHeader>}
 */
export const Details = {
  render: () =>
    html`<div style="max-width: 32rem">
      <${JobDetailsCard} job=${JOB} project=${PROJECT} nodeName="hive-east" />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('link', { name: PROJECT.name })
    ).toHaveAttribute('href', `#/projects?project=${PROJECT.id}`);
    await expect(canvas.getByRole('link', { name: 'hive-east' })).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy worktree path' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const LocalBranch = {
  render: () => {
    const job = {
      ...JOB,
      pushSkipped: 'project-disabled',
      metadata: {
        ...JOB.metadata,
        pushed: false,
        commit: 'a'.repeat(40),
        commits: 1,
      },
    };
    return html`<${JobHeader} job=${job}>
        <${JobActions} labelled job=${job} reload=${() => {}} />
      <//>
      <${JobDetailsCard} job=${job} project=${PROJECT} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const menu = canvas.queryByRole('button', { name: /^Actions for / });
    if (menu) {
      menu.focus();
      await userEvent.keyboard('{Enter}');
    }
    await expect(
      canvas.getByRole('button', { name: 'Push branch' })
    ).toBeVisible();
    await expect(
      canvas.getByText(/this project keeps branches local/)
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: /Turn on pushing/ })
    ).toHaveAttribute('href', `#/projects?edit=${JOB.projectId}`);
  },
};

/**
 * Before the node's name loaded, or for a node that was removed.
 *
 * @type {StoryObj<typeof JobHeader>}
 */
export const DetailsNodeUnknown = {
  render: () =>
    html`<div style="max-width: 32rem">
      <${JobDetailsCard} job=${JOB} project=${PROJECT} />
    </div>`,
};

/**
 * Closed: the first line of the prompt, muted, after the title.
 *
 * @type {StoryObj<typeof JobHeader>}
 */
export const Prompt = {
  render: () => html`<${PromptCard} prompt=${JOB.prompt} />`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText('Prompt').closest('summary')
    ).toHaveTextContent('Fix the flaky checkout total');
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const PromptOpened = {
  render: () => html`<${PromptCard} prompt=${JOB.prompt} />`,
  play: async ({ canvasElement }) => {
    const summary = /** @type {HTMLElement} */ (
      within(canvasElement).getByText('Prompt').closest('summary')
    );
    await userEvent.click(summary);
    await expect(summary.closest('details')).toHaveAttribute('open');
  },
};

/**
 * The tabs with a story's own state, as the page keeps it.
 *
 * @param {{ initial: string }} props - The tab open first
 * @returns {import('../../types.d.ts').Markup} The tabs
 */
const Files = ({ initial }) => {
  const [tab, setTab] = useState(initial);
  const panels = {
    output: html`<${LogPanel}
      kind="output"
      text=${'{"type":"thread.started"}\n{"type":"turn.completed"}'}
      status="Last 1000 lines"
    />`,
    log: html`<${LogPanel}
      kind="log"
      text=""
      status="Last 1000 lines"
      empty=${true}
    />`,
    setup: html`<${LogPanel}
      kind="setup"
      text=${SETUP}
      status="Last 1000 lines"
    />`,
    result: html`<${ResultBody} text=${RESULT} />`,
  };

  return html`<${JobFileTabs} tab=${tab} setTab=${setTab}>
    ${panels[/** @type {keyof typeof panels} */ (tab)]}
  <//>`;
};

/** @type {StoryObj<typeof JobHeader>} */
export const TabsResult = {
  render: () => html`<${Files} initial="result" />`,
};

/**
 * A finished job whose agent wrote nothing to stderr.
 *
 * @type {StoryObj<typeof JobHeader>}
 */
export const TabsStderrEmpty = {
  render: () => html`<${Files} initial="log" />`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText('The agent wrote nothing to stderr.')
    ).toBeVisible();
  },
};

/**
 * The setup command's own log, apart from the agent's stderr.
 *
 * @type {StoryObj<typeof JobHeader>}
 */
export const TabsSetup = {
  render: () => html`<${Files} initial="setup" />`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('region', { name: 'Setup log' })
    ).toHaveTextContent('setup exited with code 0');
  },
};

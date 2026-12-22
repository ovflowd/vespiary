import { render } from 'preact';
import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { jobPath, location, navigate } from '../../lib/router.mjs';
import { JobFileTabs, JobPage, ResultBody } from '../../pages/job.mjs';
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

const HEADER_RELATIONS = [
  { type: 'reviewOf', id: 'j_reviewed', label: 'Review of' },
  { type: 'followUpOf', id: 'j_source', label: 'Follow-up of' },
  { type: 'fixOf', id: 'j_broken', label: 'Fixes' },
  { type: 'fixOf', id: 'j_fix', label: 'Fixed by' },
].map(relation => ({
  ...relation,
  title: `${relation.label}: ${'Verify the checkout total on narrow screens '.repeat(8).trim()}`,
  state: 'queued',
  actor: 'operator',
  reason: 'Check the checkout total',
  createdAt: JOB.createdAt,
}));

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderRelations = {
  render: () =>
    html`<${JobHeader}
      job=${{
        ...JOB,
        relations: HEADER_RELATIONS.slice(0, 3),
        relatedJobs: [
          HEADER_RELATIONS[3],
          { type: 'followUpOf', id: 'j_untitled', state: 'queued' },
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    let previous = canvas.getByRole('heading', { name: JOB.title });
    const gap = previous.parentElement
      ? Number.parseFloat(getComputedStyle(previous.parentElement).rowGap)
      : 0;
    await expect(gap).toBeGreaterThan(0);
    for (const relation of HEADER_RELATIONS) {
      const link = canvas.getByRole('link', { name: relation.title });
      const row = /** @type {HTMLElement} */ (link.parentElement);
      const label = within(row).getByText(relation.label);
      const badge = within(row).getByText('Queued');
      const bounds = link.getBoundingClientRect();
      await expect(link).toHaveAttribute('href', `#${jobPath(relation.id)}`);
      await expect(link.scrollWidth).toBeGreaterThan(link.clientWidth);
      await expect(getComputedStyle(link).textOverflow).toBe('ellipsis');
      await expect(bounds.left).toBeGreaterThan(
        label.getBoundingClientRect().right
      );
      await expect(badge.getBoundingClientRect().left).toBeGreaterThan(
        bounds.right
      );
      await expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(
        row.getBoundingClientRect().right
      );
      await expect(
        row.getBoundingClientRect().top -
          previous.getBoundingClientRect().bottom
      ).toBeCloseTo(gap, 0);
      previous = row;
    }

    const fallback = canvas.getByRole('link', { name: 'j_untitled' });
    await expect(fallback).toHaveAttribute('href', '#/jobs/j_untitled');
    const breadcrumb = canvas.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(
      breadcrumb.getBoundingClientRect().top -
        (fallback.parentElement?.getBoundingClientRect().bottom ?? 0)
    ).toBeCloseTo(gap, 0);

    const fixedBy = HEADER_RELATIONS[3];
    canvas.getByRole('link', { name: fixedBy.title }).focus();
    const tooltip = await canvas.findByRole('tooltip');
    await expect(tooltip).toHaveTextContent(fixedBy.title);
    await userEvent.keyboard('{Escape}');
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderRunning = {
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole('button', {
      name: /Cannot change: job already running/,
    });
    await expect(trigger).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(trigger);
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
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

/** @type {StoryObj<typeof JobHeader>} */
export const ResultHeadingNavigation = {
  render: () => html`<div data-job></div>`,
  play: async ({ canvasElement }) => {
    const root = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[data-job]')
    );
    const canvas = within(root);
    const original = window.location.href;
    const originalRoute = location.value;
    const path = jobPath(JOB.id);
    const get = spyOn(api, 'get').mockImplementation(async endpoint => {
      switch (endpoint.split('?')[0]) {
        case path:
          return JOB;
        case `${path}/result`:
          return RESULT;
        case `${path}/output`:
          return { text: 'Finished', next: 8 };
        case '/approvals':
          return { approvals: [] };
        case `/projects/${PROJECT.id}`:
          return PROJECT;
        case `${path}/usage`:
          return { totals: { records: 0 } };
        case `${path}/samples`:
          return { samples: [] };
        default:
          return [];
      }
    });
    const post = spyOn(api, 'post').mockResolvedValue({ items: [] });
    try {
      navigate(path, { replace: true });
      render(html`<${JobPage} id=${JOB.id} />`, root);
      for (const search of [
        'md=md-result-fixed',
        'md-v2=md-result-heading-0',
      ]) {
        const output = await canvas.findByRole('tab', { name: 'Output' });
        await expect(output).toHaveAttribute('aria-selected', 'true');

        navigate(`${path}?${search}`);
        const heading = await canvas.findByRole('heading', { name: 'Fixed' });
        await expect(heading).toBeVisible();
        await expect(
          canvas.getByRole('tab', { name: 'Result' })
        ).toHaveAttribute('aria-selected', 'true');
        await userEvent.click(output);
      }
    } finally {
      render(null, root);
      window.history.replaceState(null, '', original);
      location.value = originalRoute;
      post.mockRestore();
      get.mockRestore();
    }
  },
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

/** @type {StoryObj<typeof JobHeader>} */
export const QueuedHeader = {
  render: () =>
    html`<${JobHeader}
      job=${{ ...JOB, state: 'queued', accountId: null, effort: 'high' }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: /Model of .*5\.5 high/ })
    );
    await expect(canvas.getByRole('button', { name: 'Apply' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const QueuedDetails = {
  render: () => html`<${JobDetailsCard} job=${{ ...JOB, state: 'queued' }} />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /Model of/ }));
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await expect(canvas.queryByRole('group', { name: 'Provider' })).toBeNull();
  },
};

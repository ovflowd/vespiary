import { render } from 'preact';
import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { jobPath, location, navigate } from '../../lib/router.mjs';
import { JobFileTabs, JobPage, ResultBody } from '../../pages/job.mjs';
import { JobComments } from '../../pages/job/comments.mjs';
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
  decorators: [
    story =>
      html`<article>${story()}</article>
        <${ConfirmHost} />`,
  ],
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

const REVIEWS = Array.from({ length: 10 }, (_, i) => ({
  ...JOB,
  id: `j_review_${i + 1}`,
  type: 'reviewOf',
  relatedId: JOB.id,
  round: i + 1,
  state: i === 9 ? 'cancelled' : 'succeeded',
}));

const REVIEW_REFERENCES = REVIEWS.map(review => ({
  ...review,
  kind: 'review',
  type: 'references',
  reviewTarget: 'j_review_root',
}));

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderOneReview = {
  render: () =>
    html`<${JobHeader} job=${{ ...JOB, relatedJobs: REVIEWS.slice(0, 1) }} />`,
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderTenReviews = {
  render: () =>
    html`<div inert>
        <${JobHeader}
          titleId="comparison-title"
          job=${{ ...JOB, relatedJobs: REVIEWS.slice(0, 1) }}
        />
      </div>
      <${JobHeader} job=${{ ...JOB, relations: REVIEW_REFERENCES }} />`,
  play: async ({ canvas, canvasElement }) => {
    const [one, ten] = canvasElement.querySelectorAll('.job-header');
    await expect(ten.getBoundingClientRect().height).toBe(
      one.getBoundingClientRect().height
    );
    const trigger = canvas.getByRole('button', {
      name: '10 reviews · 9 succeeded, 1 cancelled',
    });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const sheet = await canvas.findByRole('dialog', { name: 'Job relations' });
    await expect(within(sheet).getAllByRole('listitem')).toHaveLength(10);
    await expect(
      within(sheet).getByRole('link', { name: 'Round 10' })
    ).toHaveAttribute('href', '#/jobs/j_review_10');
    within(sheet).getByRole('button', { name: 'Close' }).focus();
    await userEvent.keyboard('{Enter}');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderRelations = {
  render: () =>
    html`<${JobHeader}
      job=${{
        ...JOB,
        relatedJobs: [
          ...REVIEWS,
          { type: 'followUpOf', id: 'j_untitled', state: 'queued' },
        ],
        relations: [
          {
            ...JOB,
            id: 'j_source',
            title: 'Investigate checkout',
            type: 'followUpOf',
          },
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: '12 relations' }));
    const sheet = await canvas.findByRole('dialog', { name: 'Job relations' });
    const dialog = within(sheet);
    await expect(
      dialog.getByRole('link', { name: 'Untitled job' })
    ).toHaveAttribute('href', '#/jobs/j_untitled');
    await expect(sheet).not.toHaveTextContent('j_');
    // The job this one follows, and the one that follows it.
    await expect(
      dialog.getByRole('heading', { name: 'Follow-up to' })
    ).toBeVisible();
    await expect(
      dialog.getByRole('heading', { name: 'Follow-up' })
    ).toBeVisible();
    await expect(
      dialog.getByRole('link', { name: 'Investigate checkout' })
    ).toHaveAttribute('href', '#/jobs/j_source');
  },
};

const PARENTS = Array.from({ length: 4 }, (_, i) => ({
  ...JOB,
  id: `j_parent_${i}`,
  relatedId: i ? `j_parent_${i - 1}` : undefined,
  type: 'fixOf',
  title: i ? `Fix Fix: Ancestor ${i}` : 'Original job',
}));

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderParentChain = {
  render: () =>
    html`<${JobHeader}
      job=${{
        ...JOB,
        title: 'Fix: Fix: Checkout',
        stack: [
          ...PARENTS,
          { ...JOB, type: 'fixOf', relatedId: PARENTS.at(-1)?.id },
        ],
        relations: [PARENTS.at(-1)],
      }}
    />`,
  play: async ({ canvas }) => {
    canvas.getByRole('heading', { name: 'Checkout' }).focus();
    const tooltip = await canvas.findByRole('tooltip');
    await expect(tooltip).toHaveTextContent('Fix: Fix: Checkout');
    await userEvent.keyboard('{Escape}');
    await expect(
      canvas.getByRole('link', { name: 'Original job' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Ancestor 3' })
    ).toBeVisible();
    await expect(canvas.queryByRole('link', { name: 'Ancestor 2' })).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: '2 more ancestors' })
    );
    const sheet = await canvas.findByRole('dialog', { name: 'Parent chain' });
    await expect(within(sheet).getAllByRole('link')).toHaveLength(2);
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderLongParents = {
  render: () => {
    const parents = PARENTS.map((row, i) => ({
      ...row,
      title: `Keep the unsaved checkout address when the session expires, part ${i}`,
    }));
    return html`<${JobHeader}
      job=${{
        ...JOB,
        stack: [
          ...parents,
          { ...JOB, type: 'fixOf', relatedId: parents.at(-1)?.id },
        ],
        relations: [parents.at(-1)],
        relatedJobs: REVIEWS.slice(0, 1),
      }}
    />`;
  },
  play: async ({ canvas }) => {
    for (const name of ['Parent', 'Root']) {
      const label = canvas.getByText(name);
      const line = Number.parseFloat(getComputedStyle(label).lineHeight);
      await expect(label.offsetHeight).toBeLessThan(line * 1.5);
    }
    for (const link of canvas.getAllByRole('link', { name: /, part/ })) {
      await expect(link.clientWidth).toBeGreaterThan(150);
    }
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderOfReview = {
  render: () =>
    html`<${JobHeader}
      job=${{
        ...JOB,
        id: 'j_review_1',
        kind: 'review',
        state: 'running',
        metadata: { reviewRound: 1 },
        relations: [{ ...JOB, type: 'reviewOf' }],
      }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reviews this work, round 1' })
    );
    const sheet = await canvas.findByRole('dialog', { name: 'Job relations' });
    const dialog = within(sheet);
    await expect(dialog.getByRole('link', { name: JOB.title })).toHaveAttribute(
      'href',
      `#${jobPath(JOB.id)}`
    );
    await expect(dialog.getByRole('img', { name: 'Succeeded' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const CommentErrors = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.includes('before=')) {
        throw new Error('Older comments are unavailable');
      }
      return {
        comments: [
          { id: 'jc_1', author: 'Alice', text: 'Done', createdAt: Date.now() },
        ],
        next: 'jc_1',
      };
    });
    const post = spyOn(api, 'post').mockRejectedValue(
      new Error('The comment is too long')
    );
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  render: () => html`<${JobComments} job=${JOB} />`,
  play: async ({ canvas }) => {
    const older = await canvas.findByRole('button', { name: 'Older comments' });
    await userEvent.click(older);
    await canvas.findByText('Older comments are unavailable');
    const box = canvas.getByRole('textbox', { name: 'Comment' });
    await userEvent.type(box, 'A long report');
    await userEvent.click(canvas.getByRole('button', { name: 'Post comment' }));
    await canvas.findByText('The comment is too long');
    await expect(box).toHaveValue('A long report');
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const HeaderRunning = {
  play: async ({ canvas }) => {
    // Nothing to change and nothing to run again while it runs.
    await expect(canvas.queryByRole('button', { name: /5\.5/ })).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: /^Run again/ })
    ).toBeNull();
    await userEvent.hover(canvas.getByText('5.5'));
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent('Cannot change: job already running');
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
      <${JobDetailsCard}
        job=${{ ...JOB, metadata: { ...JOB.metadata, usedAccountId: 'acc_gone' } }}
        project=${PROJECT}
        nodeName="hive-east"
        accounts=${[{ id: 'acc_me', label: 'team', provider: 'claude' }]}
      />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('link', { name: PROJECT.name })
    ).toHaveAttribute('href', `#/projects?project=${PROJECT.id}`);
    await expect(canvas.getByRole('link', { name: 'hive-east' })).toBeVisible();
    await expect(canvas.getByText('team · Claude Code')).toBeVisible();
    await expect(canvas.queryByText('acc_me')).toBeNull();
    // Only an account that is gone has nothing but its id.
    await expect(canvas.getByText('acc_gone')).toBeVisible();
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
 * The target moved while the job ran, and the branch conflicts with it.
 *
 * @type {StoryObj<typeof JobHeader>}
 */
export const TargetMoved = {
  render: () =>
    html`<div style="max-width: 32rem">
      <${JobDetailsCard}
        job=${{
          ...JOB,
          metadata: {
            ...JOB.metadata,
            baseCommit: 'a'.repeat(40),
            targetCommit: 'b'.repeat(40),
            targetConflicts: ['src/checkout/total.ts', 'package.json'],
          },
        }}
        project=${PROJECT}
      />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/^Checked on/)).toBeVisible();
    for (const commit of ['aaaaaaa', 'bbbbbbb']) {
      await expect(canvas.getByText(commit)).toBeVisible();
    }
    await expect(
      canvas.getByText(/^Conflicts with the target in src/)
    ).toBeVisible();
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
export const WaitingForAccount = {
  render: () =>
    html`<${JobDetailsCard}
      job=${{
        ...JOB,
        state: 'queued',
        accountId: null,
        accountHold: 'account Work is usage limited',
        accountHoldUntil: Date.UTC(2026, 11, 19, 15),
      }}
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(/account Work is usage limited until \S+/)
    ).toBeVisible();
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

/** Output in a format that the agent's parser does not know shows as it is, and
 * a finished job has nothing to follow.
 * @type {StoryObj<typeof JobHeader>} */
export const OutputOfAnotherFormat = {
  render: () =>
    html`<${LogPanel}
      kind="output"
      text="plain words from the agent"
      rows=${[]}
      status="Finished"
      live=${false}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('plain words from the agent')).toBeVisible();
    await expect(canvas.queryByRole('checkbox')).toBeNull();
  },
};

/** An empty box would not say that the agent has only started.
 * @type {StoryObj<typeof JobHeader>} */
export const NoOutputYet = {
  render: () =>
    html`<${LogPanel}
      kind="output"
      text=""
      rows=${[]}
      status="Following live…"
      live
    />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByRole('status')).toHaveTextContent(
      'Following live… No output yet.'
    );
    await expect(canvasElement.querySelector('.transcript, .log')).toBeNull();
  },
};

/** Readings nobody took are left out.
 * @type {StoryObj<typeof JobHeader>} */
export const PartlyMeasured = {
  render: () =>
    html`<${JobDetailsCard}
      job=${{ ...JOB, resources: { memoryPeak: 1024 ** 3, tasks: 12, limitState: 'unknown' } }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Peak memory')).toBeVisible();
    await expect(
      canvas.getByText('Tasks').nextElementSibling
    ).toHaveTextContent(/^12$/);
    for (const term of ['Memory', 'Memory estimate', 'Limits']) {
      await expect(canvas.queryByText(term)).toBeNull();
    }
  },
};

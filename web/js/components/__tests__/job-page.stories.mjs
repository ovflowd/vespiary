import { render } from 'preact';
import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { OPEN_KEY, toggleChat } from '../../lib/chat/preferences.mjs';
import { RESULT_SUMMARY_CHARS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { MergeContext } from '../../lib/queue-resource.mjs';
import { jobPath, location, navigate } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { JobFileTabs, JobPage, ResultBody } from '../../pages/job.mjs';
import { JobComments } from '../../pages/job/comments.mjs';
import {
  JobDetails,
  JobDetailsCard,
  JobTimeline,
} from '../../pages/job/job-details.mjs';
import { JobError } from '../../pages/job/job-error.mjs';
import { JobHeader, PromptCard } from '../../pages/job/job-header.mjs';
import { LogPanel } from '../../pages/job/log-view.mjs';
import { ReviewHistory } from '../autopilot.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { JobActions } from '../job-actions.mjs';
import { Shell } from '../layout.mjs';
import { flaky } from './check-fixtures.mjs';
import { GATE_ERROR, GATE_OUTPUT } from './gate-failure-output.mjs';
import { lane, refused } from './merge-fixtures.mjs';
import { restoreSpies } from './restore-spies.mjs';
import storyLayout from './story-layout.module.css';

/** @import { VNode } from 'preact' */
/** @import { Markup } from '../../types.d.ts' */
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
    await expect(canvas.queryByRole('separator')).toBeNull();
  },
};

const FINISHED_JOB = {
  ...JOB,
  startedAt: JOB.createdAt + MINUTE,
  finishedAt: JOB.createdAt + 3 * MINUTE,
};

const SHORT_REPORT = RESULT.replace(/^## /, '# ');
const REPORT_INTRO = `${SHORT_REPORT}

# What changed

The test now covers the same checkout path customers use. It verifies the displayed total after applying a discount and confirms that the order saves the same amount. The cart and receipt agree even when items have fractional prices.

The final check uses JavaScript syntax-tree analysis to find rounding in the checkout code.`;
const LONG_REPORT = `${REPORT_INTRO}

# Verification

${'The checkout total matched the amount saved on the order. The receipt showed the correct items, taxes, and discounts.\n\n'.repeat(480)}# Final checks

The checkout tests passed.`;

/** @type {StoryObj<typeof JobHeader>} */
export const ShortReport = {
  render: () =>
    html`<${JobTimeline}
      job=${{ ...FINISHED_JOB, resultSummary: SHORT_REPORT }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('heading', { name: 'Fixed' })).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Read full report' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const LongReport = {
  beforeEach: () => {
    const get = spyOn(api, 'get')
      .mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 400));
        return LONG_REPORT;
      })
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue(LONG_REPORT);
    return () => get.mockRestore();
  },
  render: () =>
    html`<${JobTimeline}
      job=${{
        ...FINISHED_JOB,
        resultSummary: LONG_REPORT.slice(0, RESULT_SUMMARY_CHARS + 1),
      }}
    />`,
  play: async ({ canvas }) => {
    const open = canvas.getByRole('button', { name: 'Read full report' });
    await expect(
      canvas.getByText('The final check uses JavaScript syntax-tree…')
    ).toBeVisible();
    await expect(api.get).not.toHaveBeenCalled();
    await userEvent.click(open);

    const sheet = await canvas.findByRole('dialog', { name: 'Job report' });
    const dialog = within(sheet);
    const loading = await dialog.findByRole('status');
    await expect(loading).toHaveTextContent('Loading report');
    await dialog.findByRole('heading', { name: 'Final checks' });
    const box = getComputedStyle(sheet);
    await expect(box.marginBottom).not.toBe('0px');
    await expect(api.get).toHaveBeenCalledWith(`${jobPath(JOB.id)}/result`, {
      signal: expect.any(AbortSignal),
    });
    const report = dialog.getByRole('region', { name: 'Report text' });
    await expect(report.scrollHeight).toBeGreaterThan(report.clientHeight);

    await userEvent.click(dialog.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(open).toHaveFocus());
    await userEvent.click(open);
    const nextSheet = await canvas.findByRole('dialog', { name: 'Job report' });
    const reopened = within(nextSheet);
    const alert = await reopened.findByRole('alert');
    await expect(alert).toHaveTextContent('Could not load the report.');
    await userEvent.click(reopened.getByRole('button', { name: 'Close' }));
  },
};

const HUGE_LIST = `${'- ok\n'.repeat(3200)}\nFinal verdict: changes requested.`;

/** @type {StoryObj<typeof JobHeader>} */
export const ReportBeyondTheFormattingLimit = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue(HUGE_LIST);
    return () => get.mockRestore();
  },
  render: () =>
    html`<${JobTimeline}
      job=${{
        ...FINISHED_JOB,
        resultSummary: HUGE_LIST.slice(0, RESULT_SUMMARY_CHARS + 1),
      }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Read full report' })
    );
    const sheet = await canvas.findByRole('dialog', { name: 'Job report' });
    const dialog = within(sheet);
    const verdict = await dialog.findByText(
      /Final verdict: changes requested\./,
      undefined,
      { timeout: 5000 }
    );
    await expect(verdict).toBeInTheDocument();
    await expect(dialog.getByText('Too large to format.')).toBeVisible();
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
export const HeaderWithMergeFailure = {
  tags: ['touch'],
  render: () => {
    const job = {
      ...JOB,
      merge: {
        id: JOB.id,
        target: 'main',
        state: 'failed',
        reason: 'Checks failed',
      },
      ci: { state: 'none' },
      autopilot: { root: JOB.id, round: 1, limit: 7, status: 'approved' },
    };
    return html`<${JobHeader} job=${job}>
        <${JobActions} labelled job=${job} reload=${() => {}} />
      <//>
      <${ReviewHistory} job=${job} reload=${() => {}} />`;
  },
  play: async ({ canvas }) => {
    const state = canvas.getByText('Succeeded');
    const merge = canvas.getByRole('link', { name: 'Merge failed' });
    const ci = canvas.getByText('No CI checks');
    const review = canvas.getByRole('button', {
      name: 'Review loop: round 1/7',
    });
    const refresh = canvas.getByRole('button', { name: 'Refresh CI' });
    const linkedBadge = within(merge).getByText('Merge failed');
    const badges = [state, linkedBadge, ci, review];
    const metrics = getComputedStyle(state);
    const rect = state.getBoundingClientRect();
    const label = document.createRange();
    label.selectNode(/** @type {Text} */ (state.lastChild));
    const labelOffset = label.getBoundingClientRect().top - rect.top;
    for (const badge of badges.slice(1)) {
      const box = badge.getBoundingClientRect();
      const style = getComputedStyle(badge);
      label.selectNode(/** @type {Text} */ (badge.lastChild));
      await expect(box.height).toBe(rect.height);
      await expect(label.getBoundingClientRect().top - box.top).toBe(
        labelOffset
      );
      await expect(style.padding).toBe(metrics.padding);
      await expect(style.borderRadius).toBe(metrics.borderRadius);
    }
    // The link and its badge must occupy the same vertical space on any line.
    await expect(linkedBadge.getBoundingClientRect().top).toBe(
      merge.getBoundingClientRect().top
    );
    await expect(linkedBadge.getBoundingClientRect().bottom).toBe(
      merge.getBoundingClientRect().bottom
    );
    const boxes = [...badges, refresh].map(item =>
      item.getBoundingClientRect()
    );
    const wide = matchMedia('(min-width: 900px)').matches;
    for (let i = 1; i < boxes.length; i++) {
      const previous = boxes[i - 1];
      const box = boxes[i];
      // On a phone the row wraps. Items on each line still share a centre.
      if (wide || box.left >= previous.right) {
        await expect(box.top + box.height / 2).toBe(
          previous.top + previous.height / 2
        );
      }
    }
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

/** @type {StoryObj<typeof JobHeader>} */
export const TimelineWithReviewRounds = {
  render: () =>
    html`<${JobTimeline}
      job=${{
        ...JOB,
        startedAt: JOB.createdAt + MINUTE,
        finishedAt: JOB.createdAt + 5 * MINUTE,
        relatedJobs: [
          {
            ...REVIEWS[0],
            title: 'Review the checkout fix',
            actor: 'review-autopilot',
            verdict: 'CHANGES REQUESTED',
          },
          {
            ...REVIEWS[1],
            title: 'Address checkout feedback',
            type: 'fixOf',
            actor: 'review-autopilot',
          },
        ],
      }}
    />`,
  play: async ({ canvas }) => {
    const divider = canvas.getByRole('separator');
    const events = canvas.getByRole('list', {
      name: 'What happened to the job',
    });
    await expect(divider.nextElementSibling).toBe(events);
    await expect(within(events).getByText('Created')).toBeVisible();
    await expect(within(events).getByText('Started')).toBeVisible();

    const rounds = within(
      /** @type {HTMLElement} */ (divider.previousElementSibling)
    );
    await expect(
      rounds.getByRole('link', { name: 'Review the checkout fix' })
    ).toBeVisible();
    await expect(
      rounds.getByRole('link', { name: 'Address checkout feedback' })
    ).toBeVisible();
    const first = rounds.getByText('Round 1');
    const second = rounds.getByText('Round 2');
    await expect(first).toHaveClass('badge');
    await expect(second).toHaveClass('badge');
    const badges = /** @type {HTMLElement} */ (first.parentElement);
    await expect([...badges.children].map(badge => badge.textContent)).toEqual([
      'Succeeded',
      'Changes requested',
      'Round 1',
    ]);
    const layout = getComputedStyle(badges);
    await expect(layout.flexWrap).toBe('wrap');
    await expect(layout.rowGap).toBe(layout.columnGap);
    await expect(Number.parseFloat(layout.rowGap)).toBeGreaterThan(0);
    for (const badge of badges.children) {
      const style = getComputedStyle(badge);
      await expect(style.marginInlineStart).toBe('0px');
      await expect(style.marginInlineEnd).toBe('0px');
      await expect(badge.getBoundingClientRect().height).toBeLessThan(28);
    }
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
    return restoreSpies(get, post);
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
    html`<div class=${storyLayout.jobFrame}>
      <${JobDetailsCard}
        job=${{ ...JOB, metadata: { ...JOB.metadata, usedAccountId: 'acc_gone' } }}
        project=${PROJECT}
        nodeName="hive-east"
        accounts=${[
          { id: 'acc_me', label: 'team', provider: 'claude' },
          { id: 'acc_gone', removed: true },
        ]}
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
    await expect(canvas.getByText('Account no longer exists')).toBeVisible();
    await expect(canvas.queryByText('acc_gone')).toBeNull();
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
    html`<div class=${storyLayout.jobFrame}>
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
    html`<div class=${storyLayout.jobFrame}>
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
 * @returns {Markup} The tabs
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

/** @param {string} endpoint - Request of the page
 * @returns {Promise<any>} What the API answers for the finished job */
const readJob = async endpoint => {
  const path = jobPath(JOB.id);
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
};

/** @type {StoryObj<typeof JobHeader>} */
export const NotQueued = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async endpoint => {
      const answer = await readJob(endpoint);
      return answer === JOB
        ? { ...JOB, kind: 'agent', metadata: { ...JOB.metadata, pushed: true } }
        : answer;
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${MergeContext.Provider}
      value=${{
        data: [
          lane([], {
            project: PROJECT.id,
            refused: [{ ...refused[0], id: JOB.id }],
          }),
        ],
        loading: false,
        error: null,
        reload: async () => {},
        replace: () => {},
      }}
    >
      <${JobPage} id=${JOB.id} />
    <//>`,
  play: async ({ canvas }) => {
    const notice = await canvas.findByText(
      'Approved, but not queued: automatic queuing was off.'
    );
    await expect(notice).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Add to merge queue' })
    ).toBeVisible();
  },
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
    const get = spyOn(api, 'get').mockImplementation(readJob);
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

/** @param {string} address - Queue address for the branch the job was built for
 * @returns {StoryObj<typeof JobHeader>} The owner adds reviewed work */
const addOnBuiltBranch = address => ({
  render: () =>
    html`<${MergeContext.Provider}
      value=${{
        data: ['main', address].map(base =>
          lane([], { project: PROJECT.id, base })
        ),
        loading: false,
        error: null,
        reload: async () => {},
        replace: () => {},
      }}
    >
      <${JobPage} id=${JOB.id} />
    <//>`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async endpoint => {
      switch (endpoint.split('?')[0]) {
        case jobPath(JOB.id):
          return {
            ...JOB,
            kind: 'agent',
            metadata: { ...JOB.metadata, pushed: true },
            queueTarget: { base: 'next' },
          };
        case `${jobPath(JOB.id)}/output`:
          return { text: 'Finished', next: 8 };
        case `/projects/${PROJECT.id}`:
          return PROJECT;
        case '/approvals':
          return { approvals: [] };
        default:
          return [];
      }
    });
    const post = spyOn(api, 'post').mockResolvedValue({ items: [] });
    return restoreSpies(get, post);
  },
  play: async ({ canvas, canvasElement }) => {
    const picker = await canvas.findByRole('combobox', {
      name: 'Base branch',
    });
    await expect(picker).toHaveValue(address);
    const button = canvas.getByRole('button', { name: 'Add to merge queue' });
    await expect(button.querySelectorAll('svg path')).toHaveLength(2);
    const original = window.location.href;
    const originalRoute = location.value;
    try {
      await userEvent.selectOptions(picker, 'main');
      await userEvent.click(button);
      const dialog = await within(canvasElement).findByRole('dialog', {
        name: 'Add to the queue for main?',
      });
      await expect(within(dialog).getByText(/Built for next/)).toBeVisible();
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Cancel' })
      );
      await expect(api.post).not.toHaveBeenCalledWith(
        '/merge-queue',
        expect.anything()
      );
      await userEvent.selectOptions(picker, address);
      await userEvent.click(button);
      await waitFor(() => {
        expect(api.post).toHaveBeenCalledWith('/merge-queue', {
          action: 'add',
          id: JOB.id,
          base: address,
        });
      });
    } finally {
      window.history.replaceState(null, '', original);
      location.value = originalRoute;
    }
  },
});

export const AddOnHeadsLane = addOnBuiltBranch('refs/heads/next');
export const AddOnTrackingLane = addOnBuiltBranch('refs/remotes/origin/next');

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
    const model = canvas.getByRole('button', { name: /Model of .*5\.5$/u });
    await expect(model).toHaveAccessibleDescription(/Effort: high/u);
    await userEvent.click(model);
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
export const WaitingForLanding = {
  render: () =>
    html`<${JobDetailsCard}
      job=${{
        ...JOB,
        state: 'queued',
        accountId: null,
        leaseNode: null,
        pid: null,
        attempts: 0,
        metadata: {},
        waitsForLanding: '“Add the discount field to the order API” to land',
      }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Waits for')).toBeVisible();
    await expect(
      canvas.getByText('“Add the discount field to the order API” to land')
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

const TIMELINE_JOB = {
  ...JOB,
  accountId: null,
  pid: null,
  branch: null,
  leaseNode: null,
  metadata: {},
  startedAt: JOB.createdAt + MINUTE,
  finishedAt: JOB.createdAt + 2 * MINUTE,
};

const LONG_TIMELINE_JOB = {
  ...TIMELINE_JOB,
  relations: Array.from({ length: 60 }, (_, i) => ({
    id: `j_related_${i}`,
    type: 'reviewOf',
    title: `Review checkout totals, round ${i + 1}`,
    actor: 'main',
    state: 'succeeded',
    at: JOB.createdAt + i * MINUTE,
    verdict: i % 2 ? 'APPROVED' : 'CHANGES REQUESTED',
  })),
  resultSummary:
    `${'Checkout totals now use cents throughout the calculation. '.repeat(9)}`.slice(
      0,
      RESULT_SUMMARY_CHARS + 1
    ),
};

/**
 * @param {{job:any}} props - The job to show alongside its timeline
 * @returns {VNode} Markup for the job details card.
 */
const DetailsAndTimeline = ({ job }) =>
  html`<div class="job-details-layout">
    <div class="grid pair">
      <${JobDetailsCard} job=${job} project=${PROJECT} />
      <${JobTimeline} job=${job} />
    </div>
  </div>`;

/** @type {StoryObj<typeof JobHeader>} */
export const LongTimeline = {
  render: () => html`<${DetailsAndTimeline} job=${LONG_TIMELINE_JOB} />`,
  play: async ({ canvas, canvasElement }) => {
    const [details, timeline] = canvasElement.querySelectorAll('.pair > .card');
    const region = canvas.getByRole('region', { name: 'Timeline entries' });
    const row = details.getBoundingClientRect();
    const card = timeline.getBoundingClientRect();
    if (window.innerWidth >= 900) {
      await expect(card.top).toBe(row.top);
      await expect(card.height).toBe(row.height);
    } else {
      await expect(region.clientHeight).toBeLessThanOrEqual(480);
    }
    await expect(region.scrollHeight).toBeGreaterThan(region.clientHeight);
    await expect(region.scrollWidth).toBe(region.clientWidth);
    const entry = canvas.getByText('Review checkout totals, round 1');
    const badge = entry.closest('.stack-step')?.querySelector('.badge');
    await expect(badge?.getBoundingClientRect().height).toBeLessThan(26);
    await expect(getComputedStyle(entry).fontSize).toBe('13.6px');
    region.focus();
    await expect(region).toHaveFocus();
    await expect(region).toHaveAttribute('tabindex', '0');
    const more = canvas.getByRole('button', { name: 'Show more' });
    more.scrollIntoView({ block: 'center' });
    const before = region.scrollTop;
    await userEvent.click(more);
    await expect(
      canvas.getByText('Review checkout totals, round 60')
    ).toBeInTheDocument();
    await expect(region.scrollTop).toBe(before);
    // Related jobs, a divider, the job's own events, then its cut-off report.
    const events = canvas.getByRole('list', {
      name: 'What happened to the job',
    });
    const [divider] = canvas.getAllByRole('separator');
    await expect(divider.nextElementSibling).toBe(events);
    await expect(
      canvas.getByRole('button', { name: 'Read full report' })
    ).toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const ShortTimeline = {
  render: () => html`<${DetailsAndTimeline} job=${TIMELINE_JOB} />`,
  play: async ({ canvas }) => {
    const region = canvas.getByRole('region', { name: 'Timeline entries' });
    await expect(region.scrollHeight).toBe(region.clientHeight);
    await expect(region.clientHeight).toBeLessThan(250);
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const FailedCheck = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      text: GATE_OUTPUT,
      next: 0,
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${JobError} job=${{ ...JOB, state: 'failed', error: GATE_ERROR }} />`,
  play: async ({ canvas }) => {
    const notice = canvas.getByRole('status');
    await expect(notice).toHaveTextContent(
      'npm run test:changed (exit 1). 2 tests failed'
    );
    await expect(notice).toHaveTextContent('closes the menu with Escape');
    await expect(notice).not.toHaveTextContent('j_01demo');
    await expect(
      canvas.queryByRole('region', { name: 'Agent output' })
    ).toBeNull();
    await userEvent.click(canvas.getByText('Show output'));
    const output = await canvas.findByRole('region', { name: 'Agent output' });
    await expect(output.textContent).toContain(GATE_OUTPUT);
    await expect(output.querySelector('img')).toBeNull();
  },
};

/** The label of the check is beside its failure, and changes nothing about it.
 * @type {StoryObj<typeof JobHeader>} */
export const FailedFlakyCheck = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      checks: [flaky],
      failures: [],
    });
    return () => get.mockRestore();
  },
  render: () => {
    const run = { index: 0, durationMs: 4000, code: 1, reason: 'exit' };
    const checkRuns = [{ ...run, command: 'npm test', commandId: flaky.id }];
    return html`<${JobError}
      job=${{ ...JOB, state: 'failed', error: GATE_ERROR, metadata: { checkRuns } }}
    />`;
  },
  play: async ({ canvas }) => {
    const badge = await canvas.findByText('Known flaky');
    await expect(badge).toBeVisible();
    const notice = canvas.getByRole('status');
    await expect(notice).toHaveTextContent('2 tests failed');
    await expect(notice).toHaveTextContent(
      'This check also failed by chance on 2 commits.'
    );
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const AutomaticAccountOnSatellite = {
  beforeEach: () => {
    const previous = status.value;
    status.value = /** @type {any} */ ({ node: { id: 'primary' } });
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.startsWith('/accounts/')) {
        throw new ApiError(404, 'E_NOT_FOUND', 'Account not found');
      }
      return path.startsWith('/nodes/') ? { name: 'hive-east' } : PROJECT;
    });
    return () => {
      status.value = previous;
      get.mockRestore();
    };
  },
  render: () =>
    html`<${JobDetails}
      job=${{
        ...TIMELINE_JOB,
        state: 'running',
        leaseNode: 'satellite',
        metadata: {
          usedAccountId: 'acc_personal',
          usedAccountLabel: 'Personal',
        },
      }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Automatic')).toBeVisible();
    await expect(canvas.getByText('Personal · OpenAI Codex')).toBeVisible();
    await expect(canvas.queryByText('acc_personal')).toBeNull();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const CheckRuns = {
  render: () =>
    html`<${JobDetailsCard}
      job=${{
        ...JOB,
        metadata: {
          checkRuns: [
            { command: 'npm test', durationMs: 345, code: 1, reason: 'exit' },
            {
              command: 'npm test',
              durationMs: 201,
              code: 0,
              reason: 'exit',
              state: 'flaky',
            },
          ],
        },
      }}
      project=${PROJECT}
    />`,
  async play({ canvasElement }) {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('flaky')).toBeVisible();
    await expect(canvas.getByText(/345 ms.*exit.*1/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const DiffReport = {
  render: () =>
    html`<${ResultBody}
      text=${'diff --git a/total.js b/total.js\n--- a/total.js\n+++ b/total.js\n@@ -1 +1 @@\n-round(lines)\n+round(total)'}
    />`,
  play: async ({ canvasElement }) => {
    await waitFor(() => {
      expect(canvasElement.querySelector('.hljs-addition')).toHaveTextContent(
        '+round(total)'
      );
      expect(canvasElement.querySelector('.hljs-deletion')).toHaveTextContent(
        '-round(lines)'
      );
    });
  },
};

/** @type {StoryObj<typeof JobHeader>} */
export const DifferentCpuLimits = {
  render: () =>
    html`<${JobDetailsCard}
      job=${{ ...JOB, resources: { cpu: { cores: 3.5, actualCores: 2, affinity: '0-3', actualAffinity: null } } }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('3.5 requested · 2 measured')).toBeVisible();
    await expect(canvas.getByText('0-3 requested · Unverified')).toBeVisible();
  },
};

/**
 * Opens Chat beside a finished job and clicks its worktree copy button.
 * @param {number} width - Viewport width in pixels
 * @returns {StoryObj<typeof JobHeader>} The dashboard story
 */
const copyWorktreeWithChat = width => ({
  parameters: {
    layout: 'fullscreen',
    viewport: {
      options: {
        job: {
          name: `${width} px`,
          styles: { width: `${width}px`, height: '768px' },
        },
      },
    },
  },
  globals: { viewport: { value: 'job' } },
  beforeEach: () => {
    const previous = status.value;
    status.value = /** @type {any} */ ({
      node: { leader: true, name: 'Hive', version: '0.3.0' },
      jobs: {},
      requests: {},
      approvals: {},
      chat: { enabled: true },
    });
    const key = `${OPEN_KEY}.person_story`;
    const saved = localStorage.getItem(key);
    toggleChat(false);
    const path = jobPath(JOB.id);
    const get = spyOn(api, 'get').mockImplementation(async endpoint => {
      switch (endpoint.split('?')[0]) {
        case path:
          return { ...JOB, relations: LONG_TIMELINE_JOB.relations.slice(0, 5) };
        case `${path}/output`:
          return { text: 'Finished', next: 8 };
        case `${path}/usage`:
          return { totals: { records: 0 } };
        case `${path}/samples`:
          return { samples: [] };
        case `${path}/comments`:
          return { comments: [] };
        case `/projects/${PROJECT.id}`:
          return PROJECT;
        case `/nodes/${JOB.leaseNode}`:
          return { name: 'hive-east' };
        case '/approvals':
          return { approvals: [] };
        case '/messaging/web/messages':
          return { messages: [] };
        case '/messaging/web/commands':
          return { commands: [] };
        default:
          return [];
      }
    });
    const post = spyOn(api, 'post').mockResolvedValue({ items: [] });
    return () => {
      status.value = previous;
      toggleChat(false);
      if (saved === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, saved);
      }
      get.mockRestore();
      post.mockRestore();
    };
  },
  render: () =>
    html`<div data-motion="reduce">
      <${Shell}><${JobPage} id=${JOB.id} /><//>
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    const write = spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    try {
      const copy = await canvas.findByRole('button', {
        name: 'Copy worktree path',
      });
      const [details, relations] = canvasElement.querySelectorAll(
        '.relations-layout > *'
      );
      const card = canvas.getByRole('region', { name: 'Relations' });
      await expect(within(card).getAllByRole('link')).toHaveLength(5);
      await expect(relations.getBoundingClientRect().top).toBe(
        details.getBoundingClientRect().top
      );
      await userEvent.click(canvas.getByRole('button', { name: 'Chat' }));
      const panel = await canvas.findByRole('complementary', { name: 'Chat' });
      const main = canvas.getByRole('main');
      await waitFor(() =>
        expect(panel.getBoundingClientRect().right).toBe(
          main.getBoundingClientRect().left
        )
      );
      await expect(
        relations.getBoundingClientRect().top
      ).toBeGreaterThanOrEqual(details.getBoundingClientRect().bottom);
      copy.scrollIntoView({ block: 'center' });
      const bounds = copy.getBoundingClientRect();
      await expect(
        copy.contains(
          document.elementFromPoint(
            bounds.x + bounds.width / 2,
            bounds.y + bounds.height / 2
          )
        )
      ).toBe(true);
      await userEvent.click(copy);
      await expect(write).toHaveBeenCalledWith(JOB.metadata.worktree);
    } finally {
      write.mockRestore();
    }
  },
});

/** @type {StoryObj<typeof JobHeader>} */
export const CopyWorktreeWithChat1100 = copyWorktreeWithChat(1100);

/** @type {StoryObj<typeof JobHeader>} */
export const CopyWorktreeWithChat1280 = copyWorktreeWithChat(1280);

/** @type {StoryObj<typeof JobHeader>} */
export const ParkedRetry = {
  render: () =>
    html`<${JobHeader}
      job=${{ ...JOB, state: 'parked', retryPlan: { note: 'Vespiary tried again but the same problem kept this job parked (network failure).' } }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Vespiary tried again/)).toBeVisible();
  },
};

import { useState } from 'preact/hooks';
import { expect, spyOn, within, userEvent, waitFor } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { status as daemon } from '../../lib/status.mjs';
import { JobHeader } from '../../pages/job/job-header.mjs';
import {
  ReviewLoopsPage,
  ReviewOverview,
} from '../../pages/overview/reviews.mjs';
import { ReviewSettings } from '../../pages/projects/review-settings.mjs';
import {
  AutopilotBadge,
  ReviewActions,
  ReviewChip,
  ReviewHistory,
} from '../autopilot.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { JobActions } from '../job-actions.mjs';
import { FreshReview, OwnerActions } from '../review-decisions.mjs';
import { ReviewProblem } from '../review-problem.mjs';
import { ReviewProgress } from '../review-progress.mjs';
import {
  ReviewCommit,
  ReviewRoundControl,
  ReviewRounds,
} from '../review-rounds.mjs';

export default {
  title: 'Jobs/ReviewAutopilot',
  component: AutopilotBadge,
  subcomponents: {
    FreshReview,
    OwnerActions,
    ReviewActions,
    ReviewChip,
    ReviewHistory,
    ReviewCommit,
    ReviewRoundControl,
    ReviewRounds,
    ReviewProblem,
    ReviewProgress,
  },
};

const head = 'b'.repeat(40);
const round = {
  head,
  reviewId: 'j_review',
  reviewedSha: head,
  provider: 'codex',
  model: 'gpt-5',
  finishedAt: Date.now() - 60000,
  verdict: 'CHANGES REQUESTED',
  blockers: ['src/store.mjs:90 loses a saved edit'],
  minors: [
    '1. **MINOR — `src/store.mjs:98–101` — Clarify `save()`.**\n- Reopen settings\nRelease blocker: no',
  ],
};
/** @import { VNode } from 'preact' */
/** @import {StoryObj} from '@storybook/preact-vite' */
/** @type {StoryObj} */
export const NeedsOwner = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Needs owner')).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Show \d+ more/ })
    ).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Run another round' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Accept findings' })
    ).toBeNull();
    await expect(
      canvas.getByText('save()', { selector: 'code' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'src/store.mjs:98–101' })
    ).toHaveAttribute(
      'href',
      `https://example.org/blob/${head}/src/store.mjs#L98-L101`
    );
    await userEvent.click(canvas.getByText('Minor'));
    await expect(
      canvas.getByText('Reopen settings', { selector: 'li' })
    ).toBeVisible();
    await expect(canvas.queryByText(/Release blocker:/)).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Copy for issue' })
    ).toBeVisible();
  },
  render: () =>
    html`<${ReviewHistory}
      approval=${{ detail: { choices: ['another', 'cancel'] } }}
      job=${{ id: 'j_work', commitRoot: 'https://example.org/commit/', autopilot: { root: 'j_work', round: 9, limit: 12, automatic: true, status: 'needs owner', history: [round] } }}
      reload=${() => {}}
    />`,
};

/** Who may only close the request sees no choice of its own.
 * @type {StoryObj} */
export const DismissOnly = {
  parameters: {
    rights: { admin: false, actions: ['steer'], projects: null },
  },
  render: () =>
    html`<${ReviewHistory}
      approval=${{ detail: { choices: ['another', 'land', 'cancel'] }, may: { approve: false, dismiss: true } }}
      job=${{ id: 'j_work', autopilot: { root: 'j_work', round: 3, limit: 3, status: 'needs owner', history: [round] } }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('button', { name: 'Dismiss' })).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /another round|Accept findings/ })
    ).toBeNull();
  },
};
export const Automatic = {
  render: () =>
    html`<div class="stack">
      ${[null, 'approved', 'review failed', 'stopped', 'fixing'].map(status => html`<div><${AutopilotBadge} job=${{ autopilot: { status } }} /></div>`)}
    </div>`,
};

/**
 * A project inheriting the instance defaults.
 * @returns {VNode} Markup for the review settings.
 */
const Editor = () => {
  const [values, set] = useState({});
  return html`<${ReviewSettings} values=${values} onChange=${set} />`;
};

/** @type {StoryObj} */
export const Settings = {
  render: () => html`<${Editor} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText('Review'));
    const control = canvas.getByLabelText('Review autopilot');
    await userEvent.selectOptions(control, 'false');
    await expect(control).toHaveValue('false');
    await expect(
      canvas.getByLabelText('Automatically fix release blockers')
    ).toBeChecked();
  },
};

/** @type {StoryObj} */
export const Done = {
  render: () =>
    html`<${ReviewHistory}
      job=${{
        id: 'j_work',
        autopilot: {
          root: 'j_work',
          round: 3,
          limit: 7,
          status: 'approved',
          policy: 'converge',
          trend: 'converging',
          counts: [2, 1, 0],
          history: [
            {
              ...round,
              blockers: [],
              findings: [
                {
                  blocking: true,
                  blocks: false,
                  rule: 'concurrent-actors',
                  location: { file: 'src/store.mjs', line: 12 },
                },
              ],
              followUpIds: ['a'.repeat(64)],
            },
          ],
        },
      }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const line = canvas.getByRole('button', {
      name: 'Blockers found in each review round: 2, 1, 0',
    });
    await expect(canvas.getByText('Fewer blockers')).toBeVisible();
    await expect(getComputedStyle(line).borderTopWidth).toBe('1px');
    await userEvent.hover(line);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/each review round: 2, 1, 0$/);
    await userEvent.unhover(line);
    await userEvent.click(canvas.getByText('Minor'));
    await expect(canvas.getByText(/Downgraded by policy/)).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: /Filed follow-up/ })
    ).toHaveAttribute('href', `#/followups/${'a'.repeat(64)}`);
  },
};

/** @param {string} status - Loop phase
 * @param {object} [extra] - Progress overrides
 * @returns {VNode} Markup for the review history.
 */
const loop = (status, extra = {}) =>
  html`<${ReviewHistory}
    job=${{ id: 'j_work', commitRoot: 'https://example.org/commit/', metadata: { commit: head }, autopilot: { policy: 'converge', root: 'j_work', workId: 'j_work', round: 3, limit: 3, status, counts: [4, 2], trend: 'converging', history: [round], ...extra } }}
    reload=${() => {}}
  />`;

/** @type {StoryObj} */
export const Running = {
  render: () => html`${loop('reviewing')}<${ConfirmHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Pause loop' })
    ).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel loop' }));
    const panel = await canvas.findByRole('alertdialog', {
      name: /^Cancel the review loop/,
    });
    await expect(panel.matches(':popover-open')).toBe(true);
    await userEvent.click(
      within(panel).getByRole('button', { name: 'Cancel' })
    );
    await expect(canvas.queryByRole('alertdialog')).toBeNull();
  },
};
export const Paused = {
  render: () => loop('paused', { counts: [2, 2], trend: 'flat' }),
};
/** @type {StoryObj} */
export const Cancelled = {
  render: () => loop('review cancelled', { counts: [2] }),
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Resume that job to continue/)).toBeVisible();
  },
};
const landed = 'The work is on its target branch.';
/** @type {StoryObj} */
export const Landed = {
  render: () => loop('stopped', { counts: [2], reason: landed }),
  play: async ({ canvas }) => {
    await expect(canvas.getAllByText(landed)).toHaveLength(1);
    await expect(canvas.queryByText('Review note')).toBeNull();
  },
};
/** @type {StoryObj} */
export const TieBreak = {
  render: () => loop('tie-break'),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(/An independent tie-break review is running/)
    ).toBeVisible();
  },
};
export const ExtendedRounds = {
  render: () =>
    loop('reviewing', {
      limit: 6,
      round: 4,
      automatic: true,
      extensions: [{ round: 3, limit: 6, reason: 'Blockers decreased.' }],
      counts: [1, 2, 3],
      trend: 'diverging',
    }),
};

/** @type {StoryObj} */
export const ReviewJob = {
  render: () =>
    html`<${ReviewHistory}
      job=${{ id: 'j_review', state: 'running', metadata: { reviewCommit: head }, autopilot: { root: 'j_work', status: 'tie-break', round: 3, limit: 3, counts: [4, 2, 1], trend: 'converging' } }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('bbbbbbb')).toBeVisible();
    const rounds = canvas.getByRole('link', { name: 'View rounds' });
    await expect(rounds).toHaveClass('icon');
    await expect(rounds).toHaveAttribute('href', '#/jobs/j_work?rounds');
  },
};

const running = { id: 'j_work', kind: 'agent', mode: 'rw', state: 'running' };
/** @type {StoryObj} */
export const BeforeFirstRound = {
  parameters: { rights: { admin: true, actions: [], projects: null } },
  render: () =>
    html`<${ReviewActions} job=${running} reload=${() => {}} />
      <${ReviewHistory} job=${running} reload=${() => {}} /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      await expect(
        canvas.queryByRole('heading', { name: 'Review' })
      ).toBeNull();
      const trigger = canvas.getByRole('button', {
        name: 'Stop review',
      });
      await userEvent.click(trigger);
      const panel = await canvas.findByRole('alertdialog', {
        name: /let running jobs finish/,
      });
      await userEvent.click(
        within(panel).getByRole('button', { name: 'Cancel' })
      );
      await expect(post).not.toHaveBeenCalled();
      await userEvent.click(trigger);
      const again = await canvas.findByRole('alertdialog');
      await userEvent.click(
        within(again).getByRole('button', { name: 'Stop review' })
      );
      await expect(post).toHaveBeenCalledWith(
        '/jobs/j_work/stop-autopilot',
        {}
      );
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj} */
export const ReviewBanner = {
  render: () => {
    const job = {
      ...running,
      title: 'Update invoices',
      provider: 'codex',
      state: 'queued',
      autopilot: { root: running.id, round: 2, limit: 2, status: 'pending' },
    };
    return html`<${JobHeader} job=${job}>
        <${ReviewActions} job=${job} reload=${() => {}} />
        <${JobActions} labelled job=${job} reload=${() => {}} />
      <//>
      <${ReviewHistory} job=${job} reload=${() => {}} />`;
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Review loop: round 2/2')).toBeVisible();
    const stop = canvas.getByRole('button', { name: 'Stop review' });
    const more = canvas.getByRole('button', { name: 'More actions' });
    await expect(stop).toHaveTextContent('Stop review');
    await expect(stop.getBoundingClientRect().height).toBe(
      more.getBoundingClientRect().height
    );
    await userEvent.tab();
    stop.focus();
    await expect(stop).toHaveFocus();
    await expect(getComputedStyle(stop).outlineStyle).toBe('solid');
    // The button says it itself, so no tooltip repeats it.
    await expect(canvas.queryByRole('tooltip')).toBeNull();
  },
};

/** @type {StoryObj} */
export const ActiveLoop = {
  render: () => {
    const job = {
      ...running,
      title: 'Update invoices',
      provider: 'codex',
      state: 'succeeded',
      autopilot: {
        root: running.id,
        round: 2,
        limit: 7,
        status: 'fixing',
        history: [round],
      },
    };
    return html`<${JobHeader} job=${job}>
        <${ReviewActions} job=${job} reload=${() => {}} />
      <//>
      <${ReviewHistory} job=${job} reload=${() => {}} />`;
  },
  play: async ({ canvas }) => {
    const chip = canvas.getByRole('button', { name: 'Review loop: round 2/7' });
    await userEvent.click(chip);
    await expect(document.activeElement).toHaveTextContent(
      'Review loop: round 2/7, awaiting fix'
    );
    await expect(canvas.getByText('Changes requested')).toBeVisible();
  },
};

/** @type {StoryObj} */
export const ChildJob = {
  render: () =>
    html`<${ReviewChip}
      job=${{ id: 'j_child', autopilot: { root: running.id, round: 2, limit: 7, status: 'fixing' } }}
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('link', { name: 'Review loop: round 2/7' })
    ).toHaveAttribute('href', href(jobPath(running.id)));
  },
};

const finding = {
  id: 'f'.repeat(64),
  class: 'data-loss',
  severity: 'high',
  reachable: 'ordinary single-user flow',
  origin: 'introduced-by-fix',
  blocks: true,
  blocking: true,
  location: { file: 'src/store.mjs', line: 90, symbol: 'save' },
  reproduction: 'Save an edit and reopen the page.',
  suggestion: 'Wait for the transaction to complete.',
};
const first = {
  ...round,
  findings: [finding],
  responses: [
    { id: 'B1', status: 'fixed', detail: 'Added a persistence test.' },
  ],
};
const second = {
  ...round,
  head: 'c'.repeat(40),
  reviewId: 'j_second',
  blockers: [],
  verdict: 'APPROVED',
  minors: [],
  findings: [],
};

/** @type {StoryObj} */
export const ReviewedOutsideQueue = {
  render: () =>
    loop('approved', {
      history: [second],
      counts: [0],
      round: 1,
      approvedSha: second.head,
      reason:
        'Built for integration. The merge queue does not serve this branch.',
    }),
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Built for integration/)).toBeVisible();
  },
};
export const Approved = {
  render: () =>
    loop('approved', {
      history: [first, second],
      counts: [1, 0],
      round: 2,
      approvedSha: second.head,
    }),
};
/** Only the loop starts a triage, so it has no button of its own.
 * @type {StoryObj} */
export const Triaged = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => ({
      id: path.split('/').at(-1),
      title: path,
      state: 'succeeded',
    }));
    return () => get.mockRestore();
  },
  render: () =>
    html`<${ReviewRounds}
      pilot=${{ history: [{ ...first, triage: { jobId: 'j_triage' } }] }}
    />`,
  play: async ({ canvas }) => {
    const review = await canvas.findByRole('button', { name: /^Run again/ });
    await expect(review).toHaveAccessibleName('Run again: /jobs/j_review');
    await expect(
      canvas.getByRole('link', { name: 'Independent triage' })
    ).toBeVisible();
    await expect(
      canvas.getAllByRole('button', { name: /^Run again/ })
    ).toHaveLength(1);
  },
};
export const StrictPolicy = {
  render: () => loop('fixing', { policy: 'strict' }),
};
export const Loading = {
  render: () => html`<${ReviewHistory} job=${null} reload=${() => {}} />`,
};
const longHistory = Array.from({ length: 3 }, (_, i) => ({
  ...round,
  reviewId: `j_long_review_${i}`,
  blockers: [
    'src/store.mjs:90 Restore the saved edit',
    'src/queue.mjs:35 Preserve queue order',
    'src/session.mjs:42 Keep the session active',
  ],
  minors: [
    'src/store.mjs:98 Clarify the save action',
    'src/view.mjs:18 Explain the empty state\nShow which filters are active.',
    ...Array.from(
      { length: 5 },
      (_finding, j) =>
        `src/view.mjs:${30 + j} Clarify the label for filter ${j + 1}`
    ),
  ],
}));

/** @type {StoryObj} */
export const ManyFindings = {
  render: () => loop('fixing', { history: longHistory }),
  play: async ({ canvas }) => {
    const history = canvas.getByRole('region', {
      name: 'Review round history',
    });
    await expect(history.scrollHeight).toBeGreaterThan(history.clientHeight);
    await expect(history.scrollWidth).toBe(history.clientWidth);
    await expect(history.tabIndex).toBe(0);
    const firstRound = within(
      canvas.getByRole('region', { name: 'Review round 1' })
    );
    await expect(
      firstRound.getAllByText(/^(Blocker|Minor)$/).map(node => node.textContent)
    ).toEqual(['Blocker', 'Blocker', 'Blocker', 'Minor']);
    await expect(firstRound.getByText('Clarify the save action')).toBeVisible();
    await expect(firstRound.queryByText('Explain the empty state')).toBeNull();
    await expect(
      canvas.getAllByRole('button', { name: 'Show 6 more' })
    ).toHaveLength(3);

    const more = firstRound.getByRole('button', { name: 'Show 6 more' });
    more.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = canvas.getByRole('dialog', {
      name: 'More findings in round 1',
    });
    await expect(within(dialog).getByRole('heading')).toHaveFocus();
    await expect(within(dialog).getAllByText('Minor')).toHaveLength(6);
    await expect(within(dialog).getAllByText('Open')).toHaveLength(6);
    await expect(
      within(dialog).getByRole('link', { name: 'src/view.mjs:18' })
    ).toHaveAttribute(
      'href',
      `https://example.org/blob/${head}/src/view.mjs#L18`
    );
    await userEvent.tab();
    await expect(
      within(dialog).getByRole('button', { name: 'Close' })
    ).toHaveFocus();
    await userEvent.tab();
    await expect(
      within(dialog).getByText('Explain the empty state').closest('summary')
    ).toHaveFocus();
    await userEvent.click(within(dialog).getByText('Explain the empty state'));
    await expect(
      within(dialog).getByText('Show which filters are active.')
    ).toBeVisible();
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(dialog).not.toBeVisible());
    await waitFor(() => expect(more).toHaveFocus());
  },
};

/** @type {StoryObj} */
export const ManyFindingsDialog = {
  render: ManyFindings.render,
  play: async ({ canvas }) => {
    const firstRound = within(
      canvas.getByRole('region', { name: 'Review round 1' })
    );
    await userEvent.click(
      firstRound.getByRole('button', { name: 'Show 6 more' })
    );
    await expect(
      canvas.getByRole('dialog', { name: 'More findings in round 1' })
    ).toBeVisible();
  },
};

/** @type {StoryObj} */
export const FollowUpDraftsSurviveClosingBothDialogs = {
  render: ManyFindings.render,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ accounts: [] });
    return () => get.mockRestore();
  },
  play: async ({ canvas }) => {
    const firstRound = within(
      canvas.getByRole('region', { name: 'Review round 1' })
    );
    const more = firstRound.getByRole('button', { name: 'Show 6 more' });
    const action = 'Create follow-up job';
    for (const edit of [true, false]) {
      for (const heading of [
        'Explain the empty state',
        'Clarify the label for filter 1',
      ]) {
        await userEvent.click(more);
        const outer = canvas.getByRole('dialog', {
          name: 'More findings in round 1',
        });
        const summary = within(outer).getByText(heading);
        const details = summary.closest('details');
        if (!details) {
          throw new Error('Missing finding disclosure');
        }
        if (!details.open) {
          await userEvent.click(summary);
        }
        await userEvent.click(
          within(details).getByRole('button', { name: action })
        );
        const editor = canvas.getByRole('dialog', { name: action });
        for (const label of ['Title', 'Prompt']) {
          const field = within(editor).getByLabelText(label);
          const draft = `Edited ${label} for ${heading}`;
          if (edit) {
            await userEvent.clear(field);
            await userEvent.type(field, draft);
          } else {
            await expect(field).toHaveValue(draft);
          }
        }
        for (const dialog of [editor, outer]) {
          dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
          await waitFor(() => expect(dialog).not.toBeVisible());
        }
      }
    }
  },
};

/** @type {StoryObj} */
export const Converging = {
  render: () =>
    loop('reviewing', {
      history: [
        first,
        {
          ...round,
          reviewId: 'j_next',
          head: 'a'.repeat(40),
          blockers: ['src/view.mjs:4 missing label'],
        },
      ],
      counts: [2, 1],
    }),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('heading', { name: 'Round 2' })
    ).toBeVisible();
    await expect(canvas.getByText('Fixed in next round')).toBeVisible();
    await userEvent.click(canvas.getByText('Data loss in save'));
    await expect(canvas.getByText(/Save an edit/)).toBeVisible();
    await expect(canvas.getAllByText('View commit')[0]).toHaveAttribute(
      'href',
      `https://example.org/commit/${head}`
    );
  },
};

/** @type {StoryObj} */
export const FailedReview = {
  render: () =>
    html`<${ReviewProblem}
      owner
      job=${{ autopilot: { status: 'stuck', failureAt: Date.UTC(2026, 11, 15, 12), failureVersion: '0.1.2', reason: 'Review infrastructure failed after two retries. Setup could not write to the package store.' } }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/Failed .* Vespiary 0\.1\.2/)).toBeVisible();
  },
};

/** @type {StoryObj} */
export const StuckPublish = {
  beforeEach: () => {
    const mock = spyOn(api, 'get').mockResolvedValue({
      id: 'n_123456789012345',
      name: 'build-east',
    });
    return () => mock.mockRestore();
  },
  render: () =>
    html`<${ReviewHistory}
      job=${{ ...running, state: 'succeeded', branch: 'work', metadata: { commit: head, commits: 1, pushed: false }, autopilot: { status: 'stuck', policy: 'converge', round: 1, limit: 4, reason: `Could not publish vespiary/j_123456789012345 after two retries. Recovery requires the saved commit ${head} on node n_123456789012345. Push refused: protected branch.`, history: [round] } }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    const retry = await canvas.findByRole('button', {
      name: 'Retry publish on build-east',
    });
    await expect(retry).toBeVisible();
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      await userEvent.click(retry);
      await expect(post).toHaveBeenCalledWith('/jobs/j_work/push', {});
    } finally {
      post.mockRestore();
    }
    await expect(canvas.getByText(/Push refused/)).not.toBeVisible();
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.getByText(/Push refused/)).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy details' })
    ).toBeVisible();
  },
};

/** @type {StoryObj} */
export const StuckPublishElsewhere = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      id: 'n_123456789012345',
      name: 'build-east',
    });
    const previous = daemon.value;
    daemon.value = /** @type {any} */ ({ node: { id: 'n_here' } });
    return () => {
      get.mockRestore();
      daemon.value = previous;
    };
  },
  render: () =>
    html`<${ReviewHistory}
      job=${{ ...running, state: 'succeeded', branch: 'work', leaseNode: 'n_123456789012345', metadata: { commit: head, commits: 1, pushed: false }, autopilot: { status: 'stuck', policy: 'converge', round: 1, limit: 4, reason: 'Could not publish work after two retries on node n_123456789012345.', history: [round] } }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    await canvas.findByText(/commit on build-east/);
    const retry = await canvas.findByRole('button', {
      name: 'Retry publish on build-east',
    });
    await expect(retry).toBeEnabled();
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      await userEvent.click(retry);
      await expect(post).toHaveBeenCalledWith('/jobs/j_work/push', {});
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj} */
export const TrendLine = {
  render: () =>
    html`<div class="stack">
      ${[
        [[7, 4, 1], 'converging'],
        [[4, 3], 'converging'],
        [[1, 2, 5], 'diverging'],
        [[3, 3, 3], 'flat'],
        [[6, 8, 5, 5, 3, 4, 2, 2, 1, 0], 'converging'],
      ].map(
        ([counts, trend]) =>
          html`<div><${ReviewProgress} pilot=${{ counts, trend }} /></div>`
      )}
    </div>`,
  play: async ({ canvas }) => {
    const [line, short] = canvas.getAllByRole('button');
    await expect(getComputedStyle(line).borderTopWidth).toBe('1px');
    const chart = line.getBoundingClientRect();
    const badge = canvas
      .getAllByText('Fewer blockers')[0]
      .getBoundingClientRect();
    await expect(chart.height).toBeCloseTo(badge.height);
    await expect(chart.top).toBeCloseTo(badge.top);
    await userEvent.tab();
    await expect(line).toHaveFocus();
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/each review round: 7, 4, 1$/);
    await userEvent.keyboard('{Escape}');
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await expect(line.querySelectorAll('circle')).toHaveLength(1);
    // From four to three is a small step, not a fall to the bottom.
    const points = short.querySelector('polyline')?.getAttribute('points');
    await expect(points).toBe('4,4 52,7');
  },
};

/** One round has nothing to compare it with.
 * @type {StoryObj} */
export const FirstRound = {
  render: () => loop('fixing', { round: 1, counts: [3], trend: 'flat' }),
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText(/^Round 1 of 3/)).toBeVisible();
    await expect(canvasElement.querySelector('.review-trend')).toBeNull();
  },
};

/** @type {StoryObj} */
export const RetriedReview = {
  render: () =>
    loop('fixing', {
      round: 1,
      history: [
        {
          reviewId: 'j_failed',
          head,
          reviewedSha: null,
          verdict: 'review failed',
          reviewFailure: 'inspected.files covers 1 of 2 changed files.',
          blockers: [],
          minors: [],
        },
        round,
      ],
      counts: [1],
    }),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('heading', { name: 'Round 1, failed attempt' })
    ).toBeVisible();
    await expect(
      canvas.getByText('inspected.files covers 1 of 2 changed files.')
    ).toBeVisible();
    await expect(
      canvas.getByRole('heading', { name: 'Round 1' })
    ).toBeVisible();
    await expect(canvas.queryByText('Round 2')).toBeNull();
  },
};

/** @type {StoryObj} */
export const OwnerAccepted = {
  render: () =>
    loop('approved', {
      counts: [1],
      reviewId: 'j_review',
      ownerDecision: 'ap_example',
      ownerAcceptanceConfirmed: true,
    }),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(/The findings were accepted for this commit/)
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Request a fresh review' })
    ).toBeNull();
  },
};

/** @type {StoryObj} */
export const FindingsAccepted = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      id: 'j_review',
      state: 'succeeded',
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${AutopilotBadge}
        job=${{ autopilot: { status: 'approved', round: 1, limit: 3, counts: [1], trend: 'flat' } }}
      />${loop('approved', { counts: [2, 1], reviewId: 'j_review', ownerDecision: 'ap_legacy_socket', ownerAcceptanceConfirmed: false })}`,
  play: async ({ canvas }) => {
    await expect(canvas.queryByText(/ready to land/)).toBeNull();
    await expect(
      canvas.getByText(/still needs a fresh approved review/)
    ).toBeVisible();
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      const request = await canvas.findByRole('button', {
        name: 'Request a fresh review',
      });
      await userEvent.click(request);
      await expect(post).toHaveBeenCalledWith('/jobs/j_review/run-again', {});
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj} */
export const LandingAllowed = {
  render: () =>
    html`<${ReviewHistory}
      job=${{ ...running, autopilot: { status: 'needs owner', round: 1, limit: 1, policy: 'converge', history: [round] } }}
      approval=${{ ref: 'A123', kind: 'approval', detail: { head, choices: ['land', 'cancel'] } }}
      reload=${() => {}}
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Accept findings' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Run another round' })
    ).toBeNull();
    const hide = canvas.getByRole('button', { name: 'Hide rounds' });
    await userEvent.click(hide);
    await expect(hide).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard('{Enter}');
    await expect(hide).toHaveAttribute('aria-expanded', 'true');
  },
};

/**
 * @param {'refused'|'overview'|'table'} site - Dashboard entry point
 * @param {boolean} deleted - Whether the rerun source was deleted
 * @returns {StoryObj} Recovery for the selected state.
 */
function freshReviewCase(site, deleted) {
  const reviewId = 'j_refused';
  const work = { id: 'j_current_fix', title: 'Update invoices' };
  const history = [
    {
      ...round,
      workId: work.id,
      provider: 'ollama',
      model: 'alternate',
      ignoredReviewFiles: ['README.md', 'src/context'],
    },
  ];
  return {
    beforeEach: () => {
      const get = spyOn(api, 'get').mockImplementation(async path => {
        if (path === '/review/metrics') {
          return {
            items: [
              {
                id: 'j_work',
                title: work.title,
                status: 'stuck',
                needsAction: true,
                refusedReviewId: reviewId,
              },
            ],
            stuck: 1,
            approvalRate: null,
          };
        }
        if (path === `/jobs/${reviewId}` && deleted) {
          throw new ApiError(404, 'E_NOT_FOUND', 'Review was deleted');
        }
        return { id: reviewId, state: 'succeeded' };
      });
      return () => get.mockRestore();
    },
    render: () => {
      switch (site) {
        case 'overview':
          return html`<${ReviewOverview} />`;
        case 'table':
          return html`<${ReviewLoopsPage} />`;
        case 'refused':
          return loop('stuck', {
            reason:
              'Review report refused after two retries. inspected.files covers 1 of 2 changed files. Request a fresh review, preferably with another model.',
            reviewId,
            workId: work.id,
            history,
          });
      }
    },
    play: async ({ canvas }) => {
      if (site === 'refused') {
        await expect(canvas.getByText(/inspected.files covers/)).toBeVisible();
        await expect(
          canvas.getByText(/Ignored 2 extra file entries/)
        ).toBeVisible();
      }
      if (deleted) {
        await waitFor(() =>
          expect(api.get).toHaveBeenCalledWith(
            `/jobs/${reviewId}`,
            expect.anything()
          )
        );
        await expect(
          canvas.queryByRole('button', { name: 'Request a fresh review' })
        ).toBeNull();
        return;
      }
      const post = spyOn(api, 'post').mockResolvedValue({});
      try {
        const button = await canvas.findByRole('button', {
          name: 'Request a fresh review',
        });
        await userEvent.click(button);
        await expect(post).toHaveBeenCalledWith(
          `/jobs/${reviewId}/run-again`,
          {}
        );
      } finally {
        post.mockRestore();
      }
    },
  };
}

export const RefusedReport = freshReviewCase('refused', false);
export const RefusedReportReviewDeleted = freshReviewCase('refused', true);
export const OverviewRefusedReport = freshReviewCase('overview', false);
export const OverviewRefusedReportReviewDeleted = freshReviewCase(
  'overview',
  true
);
export const TableRefusedReport = freshReviewCase('table', false);
export const TableRefusedReportReviewDeleted = freshReviewCase('table', true);

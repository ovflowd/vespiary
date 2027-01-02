import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { MergeHead } from '../../pages/queue/merge-head.mjs';
import { MergeList } from '../../pages/queue/merge-panel.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { main } from './card-spacing.mjs';
import {
  entry,
  expectNoOverflow,
  lane,
  manyRetired,
  openQueue,
} from './merge-fixtures.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60000;
const now = Date.now();

/** @param {string} kind - Part of the queue's work
 * @param {string} state - Of its job
 * @param {string} text - As the server words it
 * @param {object} [extra] - Start and note
 * @returns {{ kind: string; job: string; state: string; text: string; failed: boolean }} The kind, kind, state and text.
 */
const work = (kind, state, text, extra) => ({
  kind,
  job: `j_${kind}`,
  state,
  text,
  failed: text.endsWith(' failed'),
  ...extra,
});
const conflict = {
  reason: 'Reviewed changes conflict with target in CHANGELOG.md',
  fix: 'j_fix',
};
const lost = 'build-1 lost its connection. Retrying.';
const died = 'The process of the job on build-1 ended without a result';

/** One row for each state of a failed entry and of the job on it. */
const fixes = [
  entry('j_1', 'failed', {
    ...conflict,
    title: 'Filter jobs by label',
    tries: { used: 2, limit: 4 },
    work: work('fix', 'running', 'Fix running', { since: now - 4.5 * MINUTE }),
  }),
  entry('j_2', 'failed', {
    ...conflict,
    title: 'Show build times',
    tries: { used: 1, limit: 4 },
    work: work('fix', 'queued', 'Fix waiting for a node', { note: lost }),
  }),
  entry('j_3', 'failed', {
    ...conflict,
    title: 'Remember the last tab',
    tries: { used: 1, limit: 4 },
    work: work('fix', 'failed', 'Fix failed', {
      note: 'Run it again, or retry this entry.',
    }),
  }),
  entry('j_4', 'failed', {
    ...conflict,
    title: 'Add a branch selector',
    tries: { used: 1, limit: 4 },
    work: work('fix', 'succeeded', 'Fix finished, needs an approved review'),
  }),
  entry('j_14', 'failed', {
    ...conflict,
    title: 'Copy the job link',
    tries: { used: 1, limit: 4 },
    work: work('fix', 'parked', 'Fix failed', {
      note: 'build-1 lost its connection. Open it and run it again.',
    }),
  }),
  entry('j_15', 'failed', {
    ...conflict,
    title: 'Wrap long branch names',
    tries: { used: 1, limit: 4 },
    work: work('fixReview', 'running', 'Fix review running', {
      since: now - 2.5 * MINUTE,
    }),
  }),
];
/** A new try cannot end these. */
const stuck = [
  entry('j_5', 'failed', {
    title: 'Format the generated files',
    needsPerson: true,
    reason:
      'Checks could not run. oxfmt is not installed in the check job. Add an install step before it',
    work: work('checks', 'succeeded', 'Checks failed'),
  }),
  entry('j_6', 'failed', {
    title: 'Polish the job filters',
    needsPerson: true,
    reason:
      'The target itself fails checks 1, which this queue does not allow. Fix the target first',
    work: work('checks', 'succeeded', 'Checks failed'),
  }),
  entry('j_7', 'failed', {
    title: 'Update the setup guide',
    needsPerson: true,
    reason:
      "The commit made on build-2 does not have the signature of the project's key. Update Vespiary on that node or install the key in its signer, then retry",
  }),
  entry('j_8', 'failed', {
    title: 'Sort the nodes by name',
    needsPerson: true,
    reason: 'build-1 lost its connection',
    tries: { used: 3, limit: 3 },
    work: work('integration', 'parked', 'Integration failed'),
  }),
  entry('j_17', 'failed', {
    title: 'Keep long titles short',
    needsPerson: true,
    reason: `${died}. The node may have restarted or run out of memory. Check it, then retry`,
    tries: { used: 3, limit: 3 },
    work: work('checks', 'parked', 'Checks failed'),
  }),
  entry('j_16', 'failed', {
    title: 'Load the board faster',
    needsPerson: true,
    reason: 'git fetch failed: fatal: the remote end hung up unexpectedly',
    tries: { used: 3, limit: 3 },
  }),
];
const moving = [
  entry('j_9', 'checking', {
    title: 'Group the settings',
    work: work('checks', 'running', 'Checks running', {
      since: now - 12.5 * MINUTE,
    }),
  }),
  entry('j_10', 'repairing', {
    title: 'Keep the scroll position',
    gate: {
      stage: 'repairing',
      attempts: 1,
      limit: 2,
      failure: 'New failures in checks 1',
      job: 'j_repair',
    },
    tries: { used: 1, limit: 2 },
    work: work('repair', 'queued', 'Repair waiting for a node'),
  }),
  entry('j_11', 'waiting', {
    title: 'Name the nodes in alerts',
    reason: lost,
    tries: { used: 2, limit: 3 },
    retryAt: now + 42000,
  }),
  entry('j_18', 'waiting', {
    title: 'Count the open requests',
    reason: `${died}. Retrying.`,
    tries: { used: 2, limit: 3 },
    retryAt: now + 42000,
  }),
  entry('j_12', 'waiting', { title: 'Translate the dates', queuedBehind: 2 }),
  entry('j_13', 'waiting', { title: 'Shorten the tooltips', queuedBehind: 3 }),
];
const all = [...moving, ...fixes, ...stuck];

/**
 * @param {{entries:any[],extra?:object,approvals?:boolean}} props - Queue that answers its switch
 * @returns {VNode} Markup for the merge list.
 */
function Queue({ entries, extra, approvals }) {
  const [automatic, setAutomatic] = useState(true);
  return html`<${MergeList}
    projects=${[{ id: 'project', name: 'Dashboard', sourceKind: 'git', source: 'https://github.com/example/dashboard' }]}
    resource=${{
      data: [lane(entries, { automatic, ...extra })],
      reload: async () => setAutomatic(value => !value),
    }}
    approvals=${approvals}
  />`;
}

/** @type {Meta<typeof MergeHead>} */
export default {
  title: 'Pages/MergeQueueWork',
  component: MergeHead,
  parameters: {
    viewport: {
      options: {
        phone: {
          name: '390 px',
          styles: { width: '390px', height: '844px' },
          type: 'mobile',
        },
      },
    },
  },
  beforeEach: ({ parameters, canvasElement }) =>
    openQueue(canvasElement, parameters.entries ?? all, parameters.query),
  render: (_, { parameters }) =>
    html`<${Queue}
      entries=${parameters.entries ?? all}
      extra=${parameters.extra}
      approvals=${parameters.approvals}
    />`,
};

/** @param {ReturnType<typeof within>} canvas - Story
 * @param {string} title - Row
 * @returns {ReturnType<typeof within>} That row, found by its header */
const row = (canvas, title) =>
  within(canvas.getByRole('row', { name: new RegExp(title) }));

/** @type {StoryObj} */
export const Fixes = {
  parameters: { entries: fixes, query: '&state=failed' },
  play: async ({ canvas, canvasElement }) => {
    const running = row(canvas, 'Filter jobs by label');
    await expect(
      running.getByRole('link', { name: 'Fix running, 4 min' })
    ).toHaveAttribute('href', expect.stringContaining('/jobs/j_fix'));
    await expect(running.getByText('Try 2 of 4')).toBeVisible();
    await expect(
      running.getByText('Conflicts with the target branch in CHANGELOG.md.', {
        selector: '.merge-reason',
      })
    ).toBeVisible();
    // The server refuses it while the fix may still land.
    await expect(running.queryByRole('button', { name: /^Retry/ })).toBeNull();
    const waiting = row(canvas, 'Show build times');
    await expect(
      waiting.getByRole('link', { name: 'Fix waiting for a node' })
    ).toBeVisible();
    await expect(
      waiting.getByText(lost, { selector: '.merge-reason' })
    ).toBeVisible();
    await expect(canvas.queryByText(/Queue a fix/)).toBeNull();
    const failed = row(canvas, 'Remember the last tab');
    await expect(
      failed.getByRole('link', { name: 'Fix failed' })
    ).toBeVisible();
    await expect(
      failed.getByRole('button', { name: 'Retry Remember the last tab' })
    ).toBeVisible();
    for (const title of ['Copy the job link', 'Wrap long branch names']) {
      await expect(
        row(canvas, title).queryByRole('button', { name: /^Retry/ })
      ).toBeNull();
    }
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const RepairingFailed = {
  parameters: {
    entries: [
      entry('j_30', 'repairing', {
        title: 'Sync the settings',
        reason: lost,
        tries: { used: 1, limit: 4 },
        work: work('fix', 'queued', 'Fix waiting for a node'),
      }),
    ],
  },
  play: async ({ canvas, canvasElement }) => {
    const repairing = row(canvas, 'Sync the settings');
    await expect(
      repairing.getByRole('link', { name: 'Fix waiting for a node' })
    ).toBeVisible();
    await expect(repairing.queryByText(/needs a person/)).toBeNull();
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const NeedsPerson = {
  parameters: { entries: stuck, query: '&state=failed' },
  play: async ({ canvas, canvasElement }) => {
    // What a person has to act on shows in full, with nothing to hover for.
    for (const full of [
      'oxfmt is not installed in the check job. Add an install step before it, then retry.',
      'Check 1 already fails on the target branch. Fix it there, then retry.',
      'build-1 lost its connection. Check the node, then retry.',
      `${died}. The node may have restarted or run out of memory. Check it, then retry.`,
      'git fetch failed: fatal: the remote end hung up unexpectedly. Retry when the Git host answers again.',
    ]) {
      const reason = canvas.getByText(full, { selector: '.merge-reason' });
      await expect(reason).toBeVisible();
      await expect(reason).not.toHaveClass('truncate');
      await expect(reason).toHaveAttribute('data-explained', 'false');
      await expect(reason.scrollWidth).toBeLessThanOrEqual(reason.clientWidth);
    }
    await expect(
      row(canvas, 'Sort the nodes by name').getByRole('link', {
        name: 'Check nodes',
      })
    ).toHaveAttribute('href', '#/nodes');
    await expect(canvas.queryByText(/Queue a fix|Open its log/)).toBeNull();
    await expect(
      canvas.getAllByRole('button', { name: /^Retry (?!all)/ })
    ).toHaveLength(stuck.length);
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const Moving = {
  parameters: { entries: moving },
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByRole('link', { name: 'Checks running, 12 min' })
    ).toBeVisible();
    await expect(canvas.queryByText('Running checks')).toBeNull();
    await expect(canvas.getByText('New failures in checks 1')).toBeVisible();
    await expect(
      canvas.getAllByText(/^Try 2 of 3 · next in \d+ s$/)
    ).toHaveLength(2);
    await expect(
      canvas.getByText('build-1 lost its connection', {
        selector: '.merge-reason',
      })
    ).toBeVisible();
    const reason = canvas.getByText(died, { selector: '.merge-reason' });
    await expect(reason).toBeVisible();
    reason.scrollIntoView({ block: 'center', behavior: 'instant' });
    await userEvent.hover(reason);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(`${died}. Retrying.`);
    await userEvent.keyboard('{Escape}');
    await expectNoOverflow(canvasElement);
  },
};

export const Everything = {};

const quiet = [...stuck, fixes[0], ...manyRetired(296)];

/** Nothing moves: the queue holds only failed work and history. The Failed
 * chip counts the failed work, so the Active tab says only that it is empty.
 * @type {StoryObj} */
export const OnlyFailed = {
  parameters: { entries: quiet },
  decorators: [main],
  globals: { viewport: { value: 'phone', isRotated: false } },
  play: async ({ canvas, canvasElement }) => {
    const title = canvas.getByText('Nothing in the queue');
    await expect(title).toBeVisible();
    const { left, right } = title.getBoundingClientRect();
    await expect((left + right) / 2).toBeCloseTo(window.innerWidth / 2, 0);
    const card = /** @type {Element} */ (
      canvasElement.querySelector('.merge-lane')
    );
    await expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(
      window.innerWidth
    );
    await expect(canvas.queryByText(/failed entr|failed work/i)).toBeNull();
    await expect(canvas.queryByRole('button', { name: /all/i })).toBeNull();
    await expect(canvas.queryByRole('table')).toBeNull();
    await expectNoOverflow(canvasElement);
  },
};

/** The same queue on its Failed tab: both actions sit inside the card, under
 * the chips and in line with them.
 * @type {StoryObj} */
export const FailedActions = {
  parameters: { entries: quiet, query: '&state=failed' },
  decorators: [main],
  globals: { viewport: { value: 'phone', isRotated: false } },
  play: async ({ canvas, canvasElement }) => {
    const chips = canvas
      .getByRole('group', { name: 'Queue status' })
      .getBoundingClientRect();
    const retry = canvas
      .getByRole('button', { name: 'Retry all' })
      .getBoundingClientRect();
    await expect(retry.left).toBeCloseTo(chips.left, 0);
    await expect(retry.top).toBeGreaterThanOrEqual(chips.bottom);
    await expect(
      canvas.getByRole('button', { name: 'Remove all failed' })
    ).toBeVisible();
    await expect(canvas.queryByText(/failed entr/)).toBeNull();
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const Switch = {
  parameters: { entries: moving },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockResolvedValue({ ok: true });
    try {
      const toggle = canvas.getByRole('button', {
        name: 'Queue reviewed work',
      });
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(toggle);
      await waitFor(() =>
        expect(toggle).toHaveAttribute('aria-pressed', 'false')
      );
      await expect(post).toHaveBeenCalledTimes(1);
      await expect(post.mock.calls[0][1]).toMatchObject({
        action: 'manual',
        id: 'project',
        base: 'main',
      });
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj} */
export const Empty = {
  parameters: { entries: [], extra: { automatic: false } },
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText(/^Turn on “Queue reviewed work”/)
    ).toBeVisible();
    await expect(canvasElement.querySelector('button.primary')).toBeNull();
  },
};

/** @type {StoryObj} */
export const Paused = {
  parameters: {
    entries: moving,
    extra: { paused: true, pauseReason: 'Base checks failed' },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('button', { name: 'Resume' })).toBeVisible();
  },
};

/** Arrow keys on the handle move its entry among the waiting ones.
 * @type {StoryObj} */
export const Reorder = {
  parameters: { entries: moving },
  play: async ({ canvas, canvasElement }) => {
    const name = 'Move Translate the dates, 3 of 4';
    const handle = canvas.queryByRole('button', { name });
    if (!handle) {
      // Phones move entries in the menu of the row.
      await expect(
        canvasElement.querySelector('.merge-lane')?.clientWidth
      ).toBeLessThan(740);
      return;
    }
    const post = spyOn(api, 'post').mockResolvedValue({ ok: true });
    try {
      handle.focus();
      await userEvent.keyboard('{ArrowDown}');
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      await expect(post.mock.calls[0][1]).toMatchObject({
        action: 'down',
        id: 'j_12',
      });
      await waitFor(() => expect(document.activeElement).toBe(handle));
    } finally {
      post.mockRestore();
    }
  },
};

/** What waits for its fix is left out, and without anything else the button
 * goes.
 * @type {StoryObj} */
export const RetryAllCounts = {
  parameters: { entries: fixes, query: '&state=failed' },
  decorators: [story => html`${story()}<${ConfirmHost} />`],
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValue({ entries: [fixes[2]] });
    return () => post.mockRestore();
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.queryByText(/failed entr/)).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Retry all' }));
    const screen = within(canvasElement.ownerDocument.body);
    const dialog = await screen.findByRole('dialog', {
      name: 'Retry failed entry?',
    });
    const review = within(dialog);
    await expect(review.getAllByRole('listitem')).toHaveLength(1);
    await expect(
      review.getByRole('button', { name: 'Retry failed entry' })
    ).toBeVisible();
    await userEvent.click(review.getByRole('button', { name: 'Cancel' }));
  },
};

/** @type {StoryObj} */
export const NothingToRetry = {
  parameters: { entries: [fixes[0], fixes[5]], query: '&state=failed' },
  play: async ({ canvas }) => {
    await expect(
      canvas.queryByRole('button', { name: 'Retry all' })
    ).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Remove all failed' })
    ).toBeVisible();
  },
};

/** Work then lands for hours without a question, so one click is not enough.
 * @type {StoryObj} */
export const StandingApproval = {
  parameters: {
    entries: [],
    extra: { approvalMode: 'standing', approvalHours: 8 },
    approvals: true,
  },
  decorators: [story => html`${story()}<${ConfirmHost} />`],
  play: async ({ canvas, canvasElement }) => {
    // The dialog shows the rules as saved, not as this page last read them.
    const get = spyOn(api, 'get').mockResolvedValue([
      lane([], {
        approvalMode: 'standing',
        approvalHours: 8,
        grantPreview: { github: 'passing', reviews: [] },
      }),
    ]);
    const post = spyOn(api, 'post').mockResolvedValue({ ok: true });
    const screen = within(canvasElement.ownerDocument.body);
    /** @param {string} answer - Button of the dialog */
    const ask = async answer => {
      await userEvent.click(
        canvas.getByRole('button', { name: 'Approve for 8 h' })
      );
      const dialog = await screen.findByRole('dialog', {
        name: 'Start standing approval for 8 hours',
      });
      await expect(
        within(dialog).getByText(
          'Eligible new reviews can land automatically for 8 hours.'
        )
      ).toBeVisible();
      await expect(dialog).toHaveTextContent('Dashboard→main');
      await expect(post).not.toHaveBeenCalled();
      await userEvent.click(
        within(dialog).getByRole('button', { name: answer })
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    try {
      await ask('Cancel');
      await expect(post).not.toHaveBeenCalled();
      await ask('Start approval');
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      await expect(post.mock.calls[0][1]).toMatchObject({
        action: 'grant',
        id: 'project',
        base: 'main',
        hours: 8,
      });
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  },
};

/** @type {StoryObj} */
export const QueuedCheck = {
  parameters: {
    entries: [entry('j_9', 'checking', { title: 'Group the settings' })],
    extra: {
      front: {
        id: 'j_9',
        text: 'Required check “build” queued for 17 minutes · 8 workflow runs queued in this repository',
      },
    },
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText(
        /Group the settings.*queued for 17 minutes.*8 workflow runs/
      )
    ).toBeVisible();
    await expectNoOverflow(canvasElement);
  },
};

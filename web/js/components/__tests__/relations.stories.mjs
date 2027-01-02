import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { ChildActions } from '../child-actions.mjs';
import { ChildList } from '../child-list.mjs';
import { ConfirmHost } from '../dialog.mjs';
import {
  RelationBadge,
  Stack,
  Relations,
  Lineage,
  RelationEvents,
  Progress,
  SpawnAction,
} from '../relations.mjs';

export default {
  title: 'Jobs/Relations',
  component: RelationBadge,
  subcomponents: {
    ChildActions,
    Stack,
    Relations,
    Lineage,
    RelationEvents,
    Progress,
    SpawnAction,
    ChildList,
  },
};
const root = {
  id: 'j_build',
  title: 'Save drafts',
  state: 'succeeded',
  provider: 'codex',
  createdBy: 'operator',
  createdAt: 1700000000000,
  actor: 'operator',
  reason: 'Test recovery',
  branch: 'main',
};
const types = [
  'parent',
  'followUpOf',
  'fixOf',
  'reviewOf',
  'retryOf',
  'rerunOf',
];
/** @import { VNode } from 'preact' */
/**
 * @param {number} count - Child count
 * @returns {{ id: string; title: string; state: string; type: string; relatedId: string; provider: string; createdBy: string; createdAt: number; actor: string; reason: string; branch: string }[]} The result for child count.
 */
const parts = count =>
  Array.from({ length: count }, (_, i) => ({
    ...root,
    id: `j_part${i}`,
    title: `Check draft ${i + 1}`,
    state: i % 2 ? 'running' : 'failed',
    type: 'parent',
    relatedId: root.id,
  }));
const children = parts(7);
const parent = {
  ...root,
  relatedJobs: children,
  stack: [root, ...children],
  aggregate: { total: 7, done: 4, succeeded: 0, failed: 4 },
};
export const Badges = {
  render: () =>
    html`<div class="row">
      ${types.map(type => html`<${RelationBadge} edge=${{ ...root, type }} />`)}
    </div>`,
};
const longReview = {
  ...children[1],
  type: 'reviewOf',
  title:
    'Review the recovery of unsaved drafts after a long interruption and verify that every action remains available on narrow screens '
      .repeat(2)
      .trim(),
};
export const Compact = {
  render: () =>
    html`<${Relations}
      job=${{ ...root, relatedJobs: [longReview], stack: [root, longReview] }}
    />`,
  /** @param {{canvasElement: HTMLElement}} context - Story canvas */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = canvas.getByRole('region', { name: 'Relations' });
    const link = canvas.getByRole('link', { name: longReview.title });
    const badge = within(
      /** @type {HTMLElement} */ (card.querySelector('.related-job'))
    ).getByText('Running');
    await expect(canvas.queryByText(/View all/)).toBeNull();
    await expect(link.scrollWidth).toBeGreaterThan(link.clientWidth);
    await expect(link.getBoundingClientRect().right).toBeLessThan(
      badge.getBoundingClientRect().left
    );
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    await userEvent.hover(link);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(longReview.title);
    await userEvent.unhover(link);
    const follow = canvas.getByRole('button', { name: 'Create follow-up job' });
    const split = canvas.getByRole('button', { name: 'Split into sub-jobs' });
    await expect(follow.getBoundingClientRect().top).toBe(
      split.getBoundingClientRect().top
    );
    // The same form as a follow-up job, so no second button for it.
    await expect(
      canvas.queryByRole('button', { name: /Add to stack/ })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Stack actions' })
    ).toBeNull();
  },
};
export const StackControls = {
  render: () =>
    html`<${Relations} job=${{ ...children[0], stack: [root, children[0]] }} />
      <${ConfirmHost} />`,
  /** @param {{canvasElement: HTMLElement}} context - Story canvas */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = within(canvas.getByRole('region', { name: 'Relations' }));
    const add = card.getByRole('button', { name: 'Create follow-up job' });
    const overflow = card.getByRole('button', { name: 'Stack actions' });
    await expect(add).toBeVisible();
    await expect(overflow).toBeVisible();
    const addBounds = add.getBoundingClientRect();
    const overflowBounds = overflow.getBoundingClientRect();
    await expect(overflowBounds.top).toBeCloseTo(addBounds.top, 0);
    await expect(overflowBounds.left).toBeGreaterThan(addBounds.right);
    await userEvent.click(card.getByText('Stack 2/2', { exact: true }));
    await expect(
      card.getAllByRole('button', { name: 'Stack actions' })
    ).toHaveLength(1);
    const first = card.getByRole('link', { name: /Save drafts/ });
    await expect(
      first.closest('.stack-step')?.getBoundingClientRect().left
    ).toBeCloseTo(addBounds.left, 0);
    await userEvent.click(overflow);
    await expect(
      card.getAllByText('Remove from stack', { exact: true })
    ).toHaveLength(1);
    const remove = card.getByRole('button', { name: 'Remove from stack' });
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      await userEvent.click(remove);
      await expect(post).toHaveBeenCalledExactlyOnceWith(
        '/jobs/j_part0/stack',
        { detached: true }
      );
      await expect(canvas.queryByRole('alertdialog')).toBeNull();
    } finally {
      post.mockRestore();
    }
    await expect(overflow).toHaveAttribute('aria-expanded', 'false');
  },
};
export const SevenParts = {
  render: () =>
    html`<${Relations} job=${parent} /><${RelationEvents} job=${parent} />`,
  /** @param {{canvasElement: HTMLElement}} context - Story canvas */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = canvas.getByRole('region', { name: 'Relations' });
    const all = within(card).getByRole('link', { name: 'View all 7' });
    await expect(all.closest('header')).toBeVisible();
    await expect(all).toHaveAttribute('href', '#/jobs/j_build?section=related');
    await expect(card.querySelectorAll('.related-job a')).toHaveLength(5);
  },
};
export const Many = {
  render: () =>
    html`<${ChildList}
      job=${{ ...parent, relatedJobs: parts(43) }}
      reload=${() => {}}
    />`,
};
/**
 * @param {number} index - Step
 * @returns {"Approved" | "Changes requested"} The visible decision label for this review step.
 */
function verdict(index) {
  return index === 8 ? 'Approved' : 'Changes requested';
}
const rounds = parts(9).map((part, i) => ({
  ...part,
  type: i % 2 ? 'fixOf' : 'reviewOf',
  state: 'succeeded',
  verdict: i % 2 ? '' : verdict(i),
  relatedId: i ? `j_part${i - 1}` : root.id,
}));
export const FiveRounds = {
  render: () => html`<${Stack} job=${{ ...root, stack: [root, ...rounds] }} />`,
};
export const FollowUp = {
  render: () =>
    html`<${Lineage}
      header
      job=${{ ...root, id: 'j_next', relations: [{ ...root, type: 'followUpOf' }] }}
    />`,
};
export const DeepChain = {
  render: () =>
    html`<${Lineage}
      header
      job=${{ ...rounds[8], stack: [root, ...rounds], relations: [rounds[7]] }}
    />`,
};
const review = {
  ...root,
  id: 'j_review',
  title: 'Verify that saved drafts survive a browser restart and a reconnect',
  state: 'queued',
  type: 'reviewOf',
  createdBy: 'review-autopilot',
};
export const QueuedReview = {
  render: () =>
    html`<${ChildList}
      job=${{ ...root, relatedJobs: [review] }}
      reload=${() => {}}
    />`,
  play: async (
    /** @type {{canvasElement: HTMLElement}} */ { canvasElement }
  ) => {
    const canvas = within(canvasElement);
    const filters = canvas.getByRole('group', { name: 'Sub-job filters' });
    const sort = canvas
      .getByRole('button', { name: 'Oldest first' })
      .getBoundingClientRect();
    for (const name of ['Type', 'State']) {
      const field = canvas
        .getByRole('combobox', { name })
        .getBoundingClientRect();
      await expect(field.height).toBe(sort.height);
      if (field.bottom > sort.top) {
        await expect(field.bottom).toBeCloseTo(sort.bottom, 0);
      }
    }
    await expect(canvas.queryByRole('heading')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Sub-job actions' })
    ).toBeNull();
    const table = canvas.getByRole('table');
    await expect(table.getBoundingClientRect().top).toBeGreaterThan(
      filters.getBoundingClientRect().bottom
    );
    await expect(table.clientWidth).toBeLessThanOrEqual(filters.clientWidth);
    const row = canvas.getByRole('row', { name: /review autopilot/ });
    await expect(row).toHaveTextContent('codex');
    await expect(row.querySelector('time')).toHaveTextContent(/ago/);
    await expect(
      within(row).getByRole('link', { name: 'Review' })
    ).toBeVisible();
    const title = within(row).getByRole('link', { name: review.title });
    const state = within(row).getByText('Queued');
    await expect(title.getBoundingClientRect().right).toBeLessThan(
      state.getBoundingClientRect().left
    );
  },
};

export const FilteredActions = {
  render: () =>
    html`<${ChildList}
      job=${{ ...root, relatedJobs: [review, ...parts(2), { ...review, id: 'j_waiting', type: 'parent', title: 'Save on exit' }] }}
      reload=${() => {}}
    />`,
  play: async (
    /** @type {{canvasElement: HTMLElement}} */ { canvasElement }
  ) => {
    const canvas = within(canvasElement);
    const state = canvas.getByRole('combobox', { name: 'State' });
    const menu = { name: 'Sub-job actions' };
    await userEvent.selectOptions(state, 'failed');
    await userEvent.click(canvas.getByRole('button', menu));
    await expect(
      canvas.getByRole('button', { name: 'Retry failed sub-jobs' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Cancel queued sub-jobs' })
    ).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.selectOptions(state, 'queued');
    await userEvent.click(canvas.getByRole('button', menu));
    await expect(
      canvas.getByRole('button', { name: 'Cancel queued sub-jobs' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Retry failed sub-jobs' })
    ).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Type' }),
      'reviewOf'
    );
    await expect(canvas.queryByRole('button', menu)).toBeNull();
  },
};

/**
 * Drop everything that is no longer failed, as a live update would.
 * @returns {VNode} Markup for the child list.
 */
function LiveChildren() {
  const [rows, setRows] = useState(parts(3));
  return html`<${ChildList}
      job=${{ ...parent, relatedJobs: rows }}
      reload=${() => setRows(rows.filter(row => row.state === 'running'))}
    /><${ConfirmHost} />`;
}

export const PartlyFailedRetry = {
  render: () => html`<${LiveChildren} />`,
  play: async (
    /** @type {{canvasElement: HTMLElement}} */ { canvasElement }
  ) => {
    const post = spyOn(api, 'post')
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('Retry failed'));
    try {
      const canvas = within(canvasElement);
      const body = within(canvasElement.ownerDocument.body);
      const state = canvas.getByRole('combobox', { name: 'State' });
      await userEvent.selectOptions(state, 'failed');
      await userEvent.click(
        canvas.getByRole('button', { name: 'Sub-job actions' })
      );
      await userEvent.click(
        canvas.getByRole('button', { name: 'Retry failed sub-jobs' })
      );
      const confirm = await body.findByRole('button', {
        name: /^Retry .*sub-jobs$/,
      });
      await userEvent.click(confirm);
      await canvas.findByText('No matching jobs');
      await expect(post).toHaveBeenCalledTimes(2);
      await expect(state).toHaveValue('failed');
    } finally {
      post.mockRestore();
    }
  },
};

/** Cancelling has two different buttons, and Escape keeps the jobs. */
export const CancelQueuedChild = {
  render: () =>
    html`<${ChildActions}
        rows=${[{ ...children[0], state: 'queued' }]}
        reload=${() => {}}
      /><${ConfirmHost} />`,
  play: async (
    /** @type {{canvasElement: HTMLElement}} */ { canvasElement }
  ) => {
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      const canvas = within(canvasElement);
      const open = async () => {
        await userEvent.click(
          canvas.getByRole('button', { name: 'Sub-job actions' })
        );
        await userEvent.click(
          canvas.getByRole('button', { name: 'Cancel queued sub-jobs' })
        );
        const dialog = await canvas.findByRole('alertdialog', {
          name: 'Cancel sub-job?',
        });
        return within(dialog);
      };
      const first = await open();
      await expect(
        first.getByRole('heading', { name: 'Cancel sub-job?' })
      ).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      await expect(post).not.toHaveBeenCalled();
      const again = await open();
      await userEvent.click(
        again.getByRole('button', { name: 'Cancel sub-job' })
      );
      await expect(post).toHaveBeenCalledWith('/jobs/j_part0/cancel', {});
    } finally {
      post.mockRestore();
    }
  },
};
